"""Publishing staged outputs into derived/, and guarding against source changes."""

from __future__ import annotations

import os
import shutil
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from datasetui.config import Settings
from datasetui.content_integrity import (
    ContentIntegrityError,
    copy_tree_with_manifest,
    dataset_tree_identity,
    fresh_tree_manifest,
)
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import (
    real_directory,
    write_json_atomic,
)
from datasetui.datasets import inspect_dataset, scan_storage_area
from datasetui.job_progress import ByteProgress, ProgressCallback, report_progress
from datasetui.staging_space import tree_bytes
from datasetui.transform_errors import CurationTransformError, OutputNameExistsError


def publish_output(
    *,
    database: Database,
    settings: Settings,
    job_id: str,
    worker_id: str,
    staging_path: Path,
    output_name: str,
    on_progress: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Publish one staged output into derived/ (see publish_outputs)."""
    return publish_outputs(
        database=database,
        settings=settings,
        job_id=job_id,
        worker_id=worker_id,
        outputs=[(staging_path, output_name)],
        on_progress=on_progress,
    )[0]


def publish_outputs(
    *,
    database: Database,
    settings: Settings,
    job_id: str,
    worker_id: str,
    outputs: list[tuple[Path, str]],
    on_progress: ProgressCallback | None = None,
) -> list[dict[str, Any]]:
    """Publish staged outputs (path, name) into derived/ together.

    Every output is hashed, copied next to its final name and checked first;
    only then does the job enter finalization and rename them into place, so
    a failed copy or check publishes none of them (a Train/Eval pair is never
    left half published). A name that already holds the same content is
    reused. Progress counts the bytes of every pass (hash, copy, check).
    With DATASETUI_PUBLISH_HASH_WHILE_COPY (default) a new output is hashed
    while it is copied instead of in a pass of its own; the NAS copy is
    still read back and compared either way.
    """
    derived = real_directory(settings.nas_root / "derived")
    finals = [derived / name for _, name in outputs]
    hash_while_copy = getattr(settings, "publish_hash_while_copy", True)
    progress = ByteProgress(
        on_progress,
        stage="publish",
        total=sum(
            tree_bytes(path) * (2 if final.exists() or hash_while_copy else 3)
            for (path, _), final in zip(outputs, finals)
        ),
    )
    many = len(outputs) > 1

    def label(name: str, step: str) -> str:
        return f"{name} · {step}" if many else step

    report_progress(
        on_progress,
        stage="publish",
        completed=0,
        total=progress.total,
        unit="bytes",
        current_item=label(
            outputs[0][1],
            "출력 복사"
            if hash_while_copy and not finals[0].exists()
            else "출력 해시 계산",
        )
        if outputs
        else None,
        force=True,
    )
    # (incoming copy, or None when the final name already holds it, final, manifest)
    staged: list[tuple[Path | None, Path, dict[str, Any]]] = []
    try:
        for (staging_path, name), final in zip(outputs, finals):
            if hash_while_copy and not final.exists():
                incoming = derived / f".incoming-{job_id}-{uuid.uuid4().hex}"
                staged.append((incoming, final, {}))
                manifest = _copy_with_manifest(
                    staging_path,
                    incoming,
                    on_bytes=lambda size, name=name: progress(
                        size, label(name, "출력 복사")
                    ),
                )
                staged[-1] = (incoming, final, manifest)
            else:
                manifest = tree_manifest(
                    staging_path,
                    on_bytes=lambda size, name=name: progress(
                        size, label(name, "출력 해시 계산")
                    ),
                )
                if final.exists():
                    if (
                        final.is_symlink()
                        or not final.is_dir()
                        or tree_manifest(
                            final,
                            on_bytes=lambda size, name=name: progress(
                                size, label(name, "기존 출력 확인")
                            ),
                        )
                        != manifest
                    ):
                        raise OutputNameExistsError(
                            "Derived output name already exists"
                        )
                    staged.append((None, final, manifest))
                    continue
                incoming = derived / f".incoming-{job_id}-{uuid.uuid4().hex}"
                staged.append((incoming, final, manifest))

                def copy(source: str, target: str, name: str = name) -> None:
                    shutil.copy2(source, target)
                    progress(os.path.getsize(target), label(name, "출력 복사"))

                shutil.copytree(staging_path, incoming, copy_function=copy)
            if (
                tree_manifest(
                    incoming,
                    on_bytes=lambda size, name=name: progress(
                        size, label(name, "복사 결과 확인")
                    ),
                )
                != manifest
            ):
                raise CurationTransformError("Derived output copy verification failed")
        # This atomic transition is the cancellation/publication boundary: a
        # cancel request that wins first prevents the final renames, while jobs
        # already finalizing are no longer advertised as cancellable.
        database.begin_job_finalization(job_id, worker_id=worker_id)
        published: list[str] = []
        for incoming, final, _ in staged:
            if incoming is not None:
                try:
                    incoming.rename(final)
                except OSError as exc:
                    if not published:
                        raise
                    raise CurationTransformError(
                        "Derived outputs were published only in part "
                        f"(published: {', '.join(published)}; not published: "
                        f"{final.name}); check derived/ before running again"
                    ) from exc
            published.append(final.name)
        report_progress(
            on_progress,
            stage="publish",
            completed=1,
            total=1,
            unit="items",
            current_item=(
                "기존 출력 재사용"
                if all(incoming is None for incoming, _, _ in staged)
                else "출력 게시 완료"
            ),
            force=True,
        )
        return [manifest for _, _, manifest in staged]
    finally:
        for incoming, _, _ in staged:
            if incoming is not None:
                shutil.rmtree(incoming, ignore_errors=True)


def write_run_manifest(
    settings: Settings, job_id: str, result: dict[str, Any]
) -> None:
    manifests = real_directory(settings.nas_root / "manifests")
    root = manifests / "curation"
    root.mkdir(exist_ok=True)
    root = real_directory(root)
    write_json_atomic(root / f"{job_id}.json", {"schema_version": 1, **result})


def register_published_outputs(
    database: Database, settings: Settings, relative_paths: list[str]
) -> list[dict[str, Any] | None]:
    """Register a job's published derived outputs: each folder is inspected
    and its row upserted, so other rows (and datasets that went missing) are
    left to 새로 확인 and a trash move in progress does not hold it up. With
    DATASETUI_OUTPUT_SINGLE_REGISTRATION=0 all of derived/ is rescanned first.
    Returns each row, or None while a trashed dataset holds the path."""
    if not settings.output_single_registration:
        generation = database.begin_dataset_scan("derived")
        database.synchronize_datasets(
            storage_area="derived",
            records=scan_storage_area(
                settings.nas_root,
                "derived",
                max_depth=settings.dataset_scan_max_depth,
                prune_dataset_folders=settings.scan_prune_dataset_folders,
                v30_episode_files=settings.scan_v30_episode_files,
                file_ends=settings.scan_file_ends,
            ),
            scan_generation=generation,
        )
    area_root = real_directory(settings.nas_root / "derived")
    return [
        database.register_dataset(
            inspect_dataset(
                area_root=area_root,
                storage_area="derived",
                relative_path=relative_path,
                v30_episode_files=settings.scan_v30_episode_files,
                file_ends=settings.scan_file_ends,
            ).as_record()
        )
        for relative_path in relative_paths
    ]


def _copy_with_manifest(
    source: Path, destination: Path, *, on_bytes: Callable[[int], None]
) -> dict[str, Any]:
    """Copy a staged output and return its manifest (``manifest_sha256``,
    walk order) from the same read."""
    try:
        return copy_tree_with_manifest(
            source, destination, order="walk", on_bytes=on_bytes
        )
    except ContentIntegrityError as exc:
        # Keep the cause: a file that changed or went missing while it was
        # read is not an unsafe file.
        raise CurationTransformError(f"Derived dataset could not be read: {exc}") from exc


def tree_manifest(
    root: Path, *, on_bytes: Callable[[int], None] | None = None
) -> dict[str, Any]:
    """The output manifest (``manifest_sha256``), every file read again: walk
    order. ``on_bytes(size)`` follows each file."""
    try:
        return fresh_tree_manifest(root, order="walk", on_bytes=on_bytes)
    except ContentIntegrityError as exc:
        raise CurationTransformError(f"Derived dataset could not be read: {exc}") from exc


def source_tree_identity(root: Path) -> str:
    """Stat-only snapshot of a source tree, taken before the job reads it."""
    try:
        return dataset_tree_identity(root)
    except ContentIntegrityError as exc:
        raise CurationTransformError("Dataset source contains an unsafe entry") from exc


def assert_source_unchanged(root: Path, baseline: str, dataset_id: str) -> None:
    """Refuse to publish an output built from a source modified mid-job.

    The registry fingerprint covers only ``meta/info.json``; this closes the gap
    for data and video files without hashing their contents.
    """
    try:
        current = dataset_tree_identity(root)
    except ContentIntegrityError:
        raise RecipeRevisionMismatchError(dataset_id) from None
    if current != baseline:
        raise RecipeRevisionMismatchError(dataset_id)
