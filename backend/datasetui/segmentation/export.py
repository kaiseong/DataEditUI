"""Export of approved previews to a new dataset, videos and statistics."""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import uuid
from contextlib import closing
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from PIL import Image

from datasetui.config import Settings
from datasetui.content_integrity import (
    ContentIntegrityError,
    copy_verified_files,
    dataset_content_fingerprint,
    dataset_content_manifest,
    digest_store_path,
    tree_fingerprints,
)
from datasetui.database import (
    Database,
    DatasetNotFoundError,
    RecipeRevisionMismatchError,
)
from datasetui.dataset_io.files import read_regular_bytes, write_json_atomic
from datasetui.dataset_io.source import DatasetSource
from datasetui.dataset_io.publish import register_published_outputs
from datasetui.job_progress import (
    JobProgressReporter,
    ProgressCallback,
    WeightedProgress,
    report_progress,
)
from datasetui.segmentation.errors import SegmentationError, SegmentationOutputExistsError
from datasetui.segmentation.media import iter_video_arrays
from datasetui.segmentation.paths import output_lock
from datasetui.segmentation.preview import (
    canonical_hash,
    MAX_MANIFEST_BYTES,
    read_manifest,
)
from datasetui.segmentation.selection import has_keep_objects, retained_mask
from datasetui.segmentation.source import load_source
from datasetui.validation.run import (
    gate_progress,
    keep_job_export_gate,
    validate_dataset_root,
)

# Whole-job progress of an export: a stage costs the video frames it
# passes over, against encoding one frame (1.0). Rough shares: hashing a source
# takes about 35 s where encoding 96 camera videos of it takes about 1 h 50 min,
# so hashing a frame is about 0.005 of encoding it. Copying reads, writes and
# hashes; a check that decodes frames is a guess.
_HASH_COST = 0.005
_COPY_COST = 0.01
_DECODE_COST = 0.015


def export_plan(
    *,
    encoded: int,
    output: int,
    source: int,
    recomputed: int,
    verify_first: bool,
    fast_copy: bool,
    processed: bool,
    direct_decode: bool = False,
) -> list[tuple[str, float]]:
    """An export's stages in the order it reports them, with their costs.

    ``encoded``: frames of the approved previews, encoded again; ``output`` and
    ``source``: video frames of the new dataset and of the source;
    ``recomputed``: frames decoded to recompute the image statistics (every
    episode of the rewritten cameras; 0 keeps them). A batch export checks its
    source and approvals first (``verify_first``); without fast copy the copy
    reports an unmeasured "publish" and then its check "verify". A
    processed-only export (``processed``) then rewrites the kept episodes with
    the subset writer, which encodes every camera again and computes every
    statistic; the export's "statistics" opens that step. With
    ``direct_decode`` it copies only the kept cameras that were not approved.
    """
    copied = (
        (max(0, output - encoded) if direct_decode else output)
        if processed and fast_copy
        else source
    )
    plan: list[tuple[str, float]] = (
        [("verify", source * _HASH_COST)] if verify_first else []
    )
    plan.append(("preparing", encoded * _HASH_COST))
    if fast_copy:
        plan.append(("copy", copied * _COPY_COST))
    else:
        plan += [("publish", copied * _COPY_COST), ("verify", copied * _HASH_COST)]
    plan.append(("video", float(encoded)))
    if processed:
        plan += [
            ("statistics", 0.0),
            ("read", output * _HASH_COST),
            ("write", output * _HASH_COST),
            ("video", float(output)),
            ("statistics", output * _HASH_COST),
            ("visual_statistics", output * _DECODE_COST),
            ("episode_statistics", output * _HASH_COST),
        ]
    else:
        plan.append(("statistics", recomputed * _DECODE_COST))
    return [
        *plan,
        ("validate", output * (_DECODE_COST + _HASH_COST)),
        ("publish", output * _HASH_COST),
        ("register", 1.0),
    ]


def export_progress(
    database: Database,
    settings: Settings,
    *,
    job_id: str,
    worker_id: str,
    output_name: str,
    preview_ids: list[str],
    processed_episodes_only: bool,
    recompute_statistics: bool,
    verify_first: bool = False,
) -> WeightedProgress:
    """The export job's progress with its whole-job plan (``export_plan``).

    Estimates only: the frame counts the previews recorded, and the source's
    frames and cameras from its meta/info.json. Nothing is hashed or checked
    here; the export does that and fails on a source it cannot read.
    """
    from datasetui.merge.request import source_infos

    views: dict[tuple[Any, Any], int] = {}
    dataset_id = None
    for row in database.list_segmentation_preview_views(preview_ids):
        dataset_id = dataset_id or row["dataset_id"]
        views[(row["episode"], row["camera"])] = int(row["frames"] or 0)
    try:
        info = source_infos(settings, [database.get_dataset(str(dataset_id))])[0] or {}
        cameras = sum(
            isinstance(value, dict) and value.get("dtype") == "video"
            for value in info.get("features", {}).values()
        )
        frames = int(info.get("total_frames") or 0)
    except (DatasetNotFoundError, AttributeError, TypeError, ValueError):
        cameras, frames = 0, 0
    rewritten = len({camera for _, camera in views}) or 1
    cameras = cameras or rewritten
    episodes: dict[Any, int] = {}
    for (episode, _), length in views.items():
        episodes[episode] = max(episodes.get(episode, 0), length)
    encoded = max(1, sum(views.values()))
    source = max(encoded, frames * cameras)
    output = (
        max(encoded, sum(episodes.values()) * cameras)
        if processed_episodes_only
        else source
    )
    return WeightedProgress(
        JobProgressReporter(
            database, job_id=job_id, worker_id=worker_id, output_name=output_name
        ),
        export_plan(
            encoded=encoded,
            output=output,
            source=source,
            recomputed=max(encoded, frames * rewritten) if recompute_statistics else 0,
            verify_first=verify_first,
            fast_copy=getattr(settings, "segmentation_export_fast_copy", False),
            processed=processed_episodes_only,
            direct_decode=getattr(settings, "segmentation_export_direct_decode", False),
        ),
        measured_only=True,
    )


def export_preview(
    database: Database,
    settings: Settings,
    *,
    job_id: str,
    worker_id: str,
    preview_id: str | None = None,
    output_name: str,
    preview_ids: list[str] | None = None,
    previews: list[dict[str, Any]] | None = None,
    recompute_statistics: bool = False,
    processed_episodes_only: bool = False,
    include_annotations: bool = False,
    profile_id: str | None = None,
    background: str = "preview",
    edge_margin_px: int | None = None,
    progress: ProgressCallback | None = None,
    artifacts_verified: bool = False,
) -> dict[str, Any]:
    """``progress``: the job's whole-job progress when the caller reported
    earlier stages to it (a batch export's checks, ``export_progress``).

    ``edge_margin_px``: the edge margin of every retained object instead of
    the one each preview was approved with (None keeps them); like a solid
    ``background`` it is applied to the saved masks while encoding.

    ``artifacts_verified``: the caller hashed every preview's files against
    its result in this job just before (verify_batch_export, verify_approval),
    so they are not read again before encoding; they are read once more after
    the export gate (one pass over 96 previews can take 11-12 min).
    """
    from datasetui.segmentation.preview import verified_preview

    if background not in BACKGROUND_COLORS and background != "preview":
        raise SegmentationError(f"Unsupported export background: {background}")
    if include_annotations and not processed_episodes_only:
        raise SegmentationError(
            "에피소드 주석은 처리한 에피소드만 내보낼 때 반영할 수 있습니다."
        )
    if include_annotations and not profile_id:
        raise SegmentationError("에피소드 주석을 반영하려면 프로필이 필요합니다.")

    selected_ids = (
        preview_ids
        or [str(item["preview_id"]) for item in previews or []]
        or ([str(preview_id)] if preview_id else [])
    )
    if not selected_ids or len(selected_ids) != len(set(selected_ids)):
        raise SegmentationError("Select distinct approved previews for export")
    if progress is None:
        progress = export_progress(
            database,
            settings,
            job_id=job_id,
            worker_id=worker_id,
            output_name=output_name,
            preview_ids=selected_ids,
            processed_episodes_only=processed_episodes_only,
            recompute_statistics=recompute_statistics,
        )
    report_progress(
        progress,
        stage="preparing",
        completed=0,
        total=1,
        unit="items",
        current_item="승인된 미리보기 확인",
        force=True,
    )
    selections = []
    for selected_id in selected_ids:
        try:
            # Compares the files with the result's artifact fingerprint,
            # unless the caller just did.
            _, expected_result = verified_preview(
                database,
                settings,
                selected_id,
                verify_source=False,
                verify_artifacts=not artifacts_verified,
            )
        except (ValueError, ContentIntegrityError) as exc:
            raise SegmentationError("Approved preview is stale") from exc
        preview_root = settings.jobs_root / "segmentation" / selected_id
        manifest = read_manifest(preview_root)
        for key in ("recipe_hash", "fingerprint"):
            if expected_result.get(key) != manifest.get(key):
                raise SegmentationError("Approved preview metadata is stale")
        artifact_fingerprint = expected_result.get("artifact_fingerprint")
        if not artifact_fingerprint:
            raise SegmentationError("Approved preview artifacts were modified")
        if manifest.get("selection_required"):
            raise SegmentationError("Select text candidates before exporting")
        if manifest.get("review_blocked"):
            raise SegmentationError(
                "The complete clip has an empty selected mask; correct the prompts"
            )
        selections.append((preview_root, manifest, artifact_fingerprint))
    preview_root, manifest, _ = selections[0]
    if (
        len(
            {
                (item[1]["source"]["dataset_id"], item[1]["fingerprint"])
                for item in selections
            }
        )
        != 1
    ):
        raise SegmentationError(
            "All previews must belong to the same source dataset revision"
        )
    view_keys = [
        (item[1]["spec"]["episode_index"], item[1]["spec"]["video_key"])
        for item in selections
    ]
    if len(view_keys) != len(set(view_keys)):
        raise SegmentationError(
            "Only one approved preview is allowed for each episode and camera"
        )
    preview_id = selected_ids[0]
    artifact_fingerprint = canonical_hash([item[2] for item in selections])
    exported_episodes = (
        sorted({int(item[1]["spec"]["episode_index"]) for item in selections})
        if processed_episodes_only
        else None
    )

    dataset_id = manifest["source"]["dataset_id"]
    source_root, _ = load_source(
        database, settings, dataset_id, manifest["fingerprint"]
    )
    annotations: dict[int, dict[str, Any]] = {}
    if include_annotations:
        annotations = {
            episode: annotation
            for episode, annotation in database.list_episode_annotations(
                dataset_id=dataset_id, profile_id=str(profile_id)
            ).items()
            if episode in set(exported_episodes or [])
        }
    task_overrides = {
        episode: annotation["task_override"]
        for episode, annotation in annotations.items()
        if annotation.get("task_override")
    }
    export_recipe_hash = canonical_hash(
        {
            "previews": [item[1]["recipe_hash"] for item in selections],
            "recompute_statistics": recompute_statistics,
            **({"episodes": "processed"} if processed_episodes_only else {}),
            **(
                {"annotations": {str(k): v for k, v in sorted(annotations.items())}}
                if annotations
                else {}
            ),
            **({"background": background} if background != "preview" else {}),
            **({"edge_margin_px": edge_margin_px} if edge_margin_px is not None else {}),
        }
    )
    # The export gate rejects empty task strings after hours of encoding;
    # refuse them up front, unless an annotation supplies the task.
    check_export_tasks(source_root, exported_episodes, task_overrides)
    report_progress(
        progress,
        stage="preparing",
        completed=1,
        total=1,
        unit="items",
        current_item="승인된 미리보기 확인",
    )
    derived = settings.nas_root / "derived"
    if derived.is_symlink() or not derived.is_dir():
        raise SegmentationError("Derived dataset storage is unavailable")
    final = derived / output_name
    provenance_path = settings.nas_root / "manifests/segmentation" / f"{job_id}.json"
    with output_lock(settings, output_name):
        database.assert_job_lease(job_id, worker_id=worker_id)
        if final.exists() or final.is_symlink():
            result = _reuse_export(
                database,
                settings,
                final=final,
                provenance_path=provenance_path,
                job_id=job_id,
                preview_id=str(preview_id),
                output_name=output_name,
                recipe_hash=export_recipe_hash,
                artifact_fingerprint=artifact_fingerprint,
            )
            report_progress(
                progress,
                stage="complete",
                completed=1,
                total=1,
                unit="items",
                current_item="기존 Segmentation 결과 재사용",
                force=True,
            )
            return result
        staging = Path(
            tempfile.mkdtemp(
                prefix=f".incoming-segmentation-{job_id}-{uuid.uuid4().hex}-",
                dir=derived,
            )
        )
        destination = staging / output_name
        try:
            database.assert_job_lease(job_id, worker_id=worker_id)

            def lease() -> None:
                database.assert_job_lease(job_id, worker_id=worker_id)

            def bytes_progress(stage: str, label: str):
                return lambda done, total: report_progress(
                    progress,
                    stage=stage,
                    completed=done,
                    total=total,
                    unit="bytes",
                    current_item=label,
                )

            # Approved cameras of a processed-only export are decoded from the
            # verified source, so their original videos are not copied
            # (DATASETUI_SEGMENTATION_EXPORT_DIRECT_DECODE). The source is
            # checked before the copy, just before the decode and after the
            # export gate, and the decoded videos must keep their identity
            # (device, inode, size, mtime, ctime) between the last two checks.
            decoded = (
                frozenset(
                    (int(item[1]["spec"]["episode_index"]), item[1]["spec"]["video_key"])
                    for item in selections
                )
                if exported_episodes is not None
                and _direct_decode(settings)
                else frozenset()
            )
            if getattr(settings, "segmentation_export_fast_copy", False):
                _copy_source(
                    source_root,
                    destination,
                    fingerprint=manifest["fingerprint"],
                    dataset_id=dataset_id,
                    episodes=exported_episodes,
                    on_bytes=bytes_progress("copy", "원본 데이터셋 복사 · 복사하며 해시 확인"),
                    check=lease,
                    decoded=decoded,
                )
            else:
                report_progress(
                    progress,
                    stage="publish",
                    completed=0,
                    total=0,
                    unit="bytes",
                    current_item="원본 데이터셋 복사",
                    force=True,
                )
                shutil.copytree(source_root, destination)
                copied_fingerprint = dataset_content_fingerprint(
                    destination, on_bytes=bytes_progress("verify", "복사본 내용 확인")
                )
                if copied_fingerprint != manifest["fingerprint"]:
                    raise SegmentationError("Source dataset copy verification failed")
            if (
                dataset_content_fingerprint(
                    source_root,
                    reuse_file_digests=True,
                    digest_store=digest_store_path(settings),
                )
                != manifest["fingerprint"]
            ):
                raise RecipeRevisionMismatchError(dataset_id)
            # The last source check hashes a changed file again, so it would
            # pass a video changed during a direct decode and changed back:
            # the decoded videos must keep the identity they have now.
            decoded_videos = _video_identities(source_root, selections) if decoded else None

            # Untouched episodes keep their exact source bytes; each approved
            # episode/camera gets a new source-codec file and repointed metadata.
            written_videos = write_segmented_videos(
                destination,
                [(item_root, item_manifest) for item_root, item_manifest, _ in selections],
                lease,
                on_progress=progress,
                background=background,
                edge_margin_px=edge_margin_px,
                source_root=source_root if decoded else None,
                seek=getattr(settings, "segmentation_export_seek", False),
            )
            report_progress(
                progress,
                stage="statistics",
                completed=0,
                total=0,
                unit="frames",
                current_item="영상 통계 재계산",
                force=True,
            )
            from datasetui.statistics.deferred import preserve_deferred_statistics, read_deferred_statistics

            # Relative artifacts embed normalization data and cannot be deferred.
            relative_required = (destination / "meta/relative_action.json").exists()
            if exported_episodes is not None:
                # Statistics of the kept episodes are written by the subset writer.
                keep_processed_episodes(
                    destination,
                    exported_episodes,
                    annotations=annotations,
                    on_progress=progress,
                )
                statistics = {"status": "subset", "episodes": exported_episodes}
            elif recompute_statistics or relative_required:
                if read_deferred_statistics(source_root):
                    from datasetui.statistics.output import write_output_statistics

                    write_output_statistics(destination)
                else:
                    _update_image_statistics(
                        destination,
                        [
                            (
                                item_manifest["spec"]["video_key"],
                                int(item_manifest["spec"]["episode_index"]),
                            )
                            for _, item_manifest, _ in selections
                        ],
                        on_progress=progress,
                    )
                statistics = {"status": "recomputed"}
            else:
                statistics = preserve_deferred_statistics(source_root, destination)
            report_progress(
                progress,
                stage="statistics",
                completed=1,
                total=1,
                unit="items",
                current_item="영상 통계 재계산"
                if statistics["status"] == "recomputed"
                else "분포 통계 미재계산 표시",
                force=True,
            )
            report_progress(
                progress,
                stage="validate",
                completed=0,
                total=0,
                unit="episodes",
                current_item="Export Gate 검사",
                force=True,
            )
            # The export gate runs every check of a full check as well (all
            # episodes, videos and statistics) plus the content hashes: one
            # pass instead of a full check and then the gate.
            export_gate = validate_dataset_root(
                destination,
                mode="export_gate",
                on_progress=gate_progress(progress, "Export Gate 검사"),
            )
            if not export_gate["passed"]:
                # The staging copy is removed below; keep the report so the
                # failure can be diagnosed without repeating the export.
                write_json_atomic(
                    provenance_path.with_name(f"{job_id}.gate.json"),
                    {"job_id": job_id, "export_gate": export_gate},
                )
                raise SegmentationError(gate_failure_message(export_gate))
            # Several previews at once (DATASETUI_HASH_PROCESSES); a changed
            # one stops the hashes still waiting.
            with closing(
                tree_fingerprints(
                    [item[0] for item in selections], reuse_file_digests=True
                )
            ) as found:
                for (_, _, item_fingerprint), files in zip(selections, found):
                    if files != item_fingerprint:
                        raise SegmentationError(
                            "Approved preview artifacts changed during export"
                        )
            # The stored digests: the previews just hashed push the source
            # out of the in-process cache, so all of it would be read again.
            if (
                dataset_content_fingerprint(
                    source_root,
                    reuse_file_digests=True,
                    digest_store=digest_store_path(settings),
                )
                != manifest["fingerprint"]
            ):
                raise RecipeRevisionMismatchError(dataset_id)
            if decoded and _video_identities(source_root, selections) != decoded_videos:
                raise RecipeRevisionMismatchError(dataset_id)
            # A verified copy left unchanged keeps the digest taken while it
            # was copied (fast copy); every rewritten file is hashed again.
            output_manifest = dataset_content_manifest(
                destination,
                reuse_file_digests=getattr(
                    settings, "segmentation_export_fast_copy", False
                ),
                on_bytes=bytes_progress("publish", "결과 파일 해시"),
            )
            provenance = {
                "schema_version": 1,
                **({"exported_episodes": exported_episodes} if exported_episodes is not None else {}),
                **(
                    {
                        "include_annotations": True,
                        "annotated_episodes": sorted(annotations),
                        "task_overrides": {str(k): v for k, v in sorted(task_overrides.items())},
                    }
                    if include_annotations
                    else {}
                ),
                "background": background,
                **({"edge_margin_px": edge_margin_px} if edge_margin_px is not None else {}),
                "job_id": job_id,
                "preview_id": str(preview_id),
                "preview_ids": selected_ids,
                "recipe_hash": export_recipe_hash,
                "source_dataset_id": dataset_id,
                "source_fingerprint": manifest["fingerprint"],
                "artifact_fingerprint": artifact_fingerprint,
                "output_name": output_name,
                "output_manifest": output_manifest,
                "model": manifest["model"],
                "statistics": statistics,
                "video_policy": POLICY,
                "segmented_videos": written_videos,
            }
            write_json_atomic(provenance_path, provenance)
            database.assert_job_lease(job_id, worker_id=worker_id)
            if final.exists() or final.is_symlink():
                raise SegmentationOutputExistsError("Segmentation output name already exists")
            report_progress(
                progress,
                stage="publish",
                completed=0,
                total=1,
                unit="items",
                current_item="Segmentation 데이터셋 게시",
                force=True,
            )
            database.begin_job_finalization(job_id, worker_id=worker_id)
            destination.rename(final)
            report_progress(
                progress,
                stage="publish",
                completed=1,
                total=1,
                unit="items",
                current_item="Segmentation 데이터셋 게시",
            )
        finally:
            shutil.rmtree(staging, ignore_errors=True)

    report_progress(
        progress,
        stage="register",
        completed=0,
        total=1,
        unit="items",
        current_item="라이브러리 갱신",
        force=True,
    )
    result = _register_export(database, settings, output_name, output_manifest)
    if getattr(settings, "record_job_export_gates", True):
        # Deliveries and the validation screen reuse the gate just passed.
        keep_job_export_gate(
            database,
            source_job_id=job_id,
            dataset_id=result["dataset_id"],
            result=export_gate,
        )
    report_progress(
        progress,
        stage="register",
        completed=1,
        total=1,
        unit="items",
        current_item="라이브러리 갱신",
    )
    report_progress(
        progress,
        stage="complete",
        completed=1,
        total=1,
        unit="items",
        current_item="Segmentation 데이터셋 완료",
        force=True,
    )
    return result


def processed_episode_files(
    source_root: Path,
    files: list[str],
    episodes: list[int],
    decoded: frozenset[tuple[int, str]] = frozenset(),
) -> list[str]:
    """The source files a processed-only export reads: everything outside
    data/ and videos/, and the data and video files of ``episodes`` (a v3
    shard is kept whole when one of them uses it). The video of an
    (episode, camera) pair in ``decoded`` is re-encoded from the source
    itself, so its file is left out unless another kept camera uses it."""
    info = json.loads(
        read_regular_bytes(source_root / "meta/info.json", max_bytes=2 * 1024 * 1024)
    )
    source = DatasetSource(source_root, info)
    needed = set()
    for episode in episodes:
        metadata = source.episode_metadata.get(episode, {})
        needed.add(source.data_path(episode, metadata).relative_to(source_root).as_posix())
        for key in source.video_keys:
            if (episode, key) in decoded:
                continue
            path, _ = source.video_source(episode, key, metadata)
            needed.add(path.relative_to(source_root).as_posix())
    return [
        name
        for name in files
        if not name.startswith(("data/", "videos/")) or name in needed
    ]


def _video_identities(root: Path, selections) -> dict[str, tuple[int, ...]]:
    """Device, inode, size, mtime and ctime of each approved preview's source
    video below ``root``; any write changes them. Reads no content."""
    from datasetui.segmentation.paths import safe_regular_path

    identities = {}
    for _, item_manifest, _ in selections:
        relative = item_manifest["source"]["video_path"]
        metadata = safe_regular_path(root, root / relative).lstat()
        identities[relative] = (
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_size,
            metadata.st_mtime_ns,
            metadata.st_ctime_ns,
        )
    return identities


def _direct_decode(settings: Settings) -> bool:
    """DATASETUI_SEGMENTATION_EXPORT_DIRECT_DECODE; it needs the fast copy and
    the DatasetUI subset writer (the official one copies the whole source)."""
    from datasetui.official.operations import enabled as official_writer

    return bool(
        getattr(settings, "segmentation_export_fast_copy", False)
        and getattr(settings, "segmentation_export_direct_decode", False)
        and not official_writer()
    )


def _copy_source(
    source_root: Path,
    destination: Path,
    *,
    fingerprint: str,
    dataset_id: str,
    episodes: list[int] | None,
    on_bytes,
    check,
    decoded: frozenset[tuple[int, str]] = frozenset(),
) -> None:
    """Copy the verified source into ``destination`` with one read per file
    (DATASETUI_SEGMENTATION_EXPORT_FAST_COPY).

    Each file is hashed while it is copied and must match the digest of the
    source revision the previews were approved for, so the copy needs no
    second read. A processed-only export (``episodes``) copies only what the
    subset writer reads (``decoded``: see processed_episode_files), unless
    the official LeRobot writer is in use: that one copies the whole source
    again itself.
    """
    from datasetui.official.operations import enabled as official_writer

    verified = dataset_content_manifest(
        source_root, reuse_file_digests=True, include_files=True
    )
    if verified["tree_sha256"] != fingerprint:
        raise RecipeRevisionMismatchError(dataset_id)
    files = verified["files"]
    if episodes is not None and not official_writer():
        files = {
            name: files[name]
            for name in processed_episode_files(
                source_root, list(files), episodes, decoded
            )
        }
    destination.mkdir()
    copy_verified_files(source_root, destination, files, on_bytes=on_bytes, check=check)


def episode_tasks(source: DatasetSource, episode_index: int) -> list[str]:
    """Task strings of one episode, from its metadata row or its task indices."""
    tasks = source.episode_metadata.get(episode_index, {}).get("tasks")
    if isinstance(tasks, (list, tuple, np.ndarray)):
        return [str(task) for task in tasks]
    data, _ = source.episode(episode_index)
    if "task_index" not in data.columns:
        return []
    return [
        source.tasks.get(int(index), "")
        for index in data["task_index"].dropna().unique()
    ]


def check_export_tasks(
    source_root: Path, episodes: list[int] | None, task_overrides: dict[int, str]
) -> None:
    """Refuse an export whose dataset would fail the gate's task check.

    The gate (`validate_metadata`) rejects empty task strings only after the
    videos are encoded; `episodes` (None: all) without a nonempty task or
    task override fail here instead.
    """
    info = json.loads((source_root / "meta/info.json").read_text(encoding="utf-8"))
    source = DatasetSource(source_root, info)
    indices = (
        list(episodes)
        if episodes is not None
        else sorted(source.episode_metadata) or list(range(int(info["total_episodes"])))
    )
    empty = []
    for episode in indices:
        if str(task_overrides.get(episode) or "").strip():
            continue
        tasks = episode_tasks(source, episode)
        if not tasks or any(not task.strip() for task in tasks):
            empty.append(episode)
    if empty:
        shown = ", ".join(str(episode) for episode in empty[:10])
        if len(empty) > 10:
            shown += " …"
        raise SegmentationError(
            f"task 문장이 비어 있는 에피소드가 있습니다 ({len(empty)}개: {shown}). "
            "데이터셋 주석에서 task를 지정하고 '에피소드 주석 반영'으로 내보내거나, "
            "원본의 task를 고친 뒤 다시 처리하세요."
        )


def gate_failure_message(*reports: dict[str, Any]) -> str:
    messages: list[str] = []
    for report in reports:
        for issue in report.get("issues", []):
            if issue.get("severity") != "FAIL":
                continue
            message = str(issue.get("message", ""))
            if issue.get("episode_index") is not None:
                message += f" (episode {issue['episode_index']})"
            if message not in messages:
                messages.append(message)
    detail = "; ".join(messages[:5])
    if len(messages) > 5:
        detail += f" … (+{len(messages) - 5})"
    return "Segmented dataset failed the export gate" + (f": {detail}" if detail else "")


def keep_processed_episodes(
    destination: Path,
    episodes: list[int],
    *,
    annotations: dict[int, dict[str, Any]] | None = None,
    on_progress=None,
) -> None:
    """Replace a segmented full copy by a dataset of only `episodes`.

    Uses the curation subset writer, which re-indexes the kept episodes from 0,
    rewrites metadata and computes their statistics. Segmented videos are read
    from `destination`, so episode numbers never need remapping. Statistics are
    always recomputed: the source's per-episode statistics describe the
    unsegmented videos, and the io worker has no pinned LeRobot runtime to
    aggregate them with. `annotations` (source episode index -> curation
    annotation record) apply task overrides and language atoms as a curation
    recipe with include_annotations does.
    """
    from datasetui.curation.writer import write_dataset
    from datasetui.dataset_io.source import DatasetSource
    from datasetui.relative.artifacts import read_relative_profile

    if read_relative_profile(destination) is not None:
        raise SegmentationError(
            "Relative 학습 프로필 데이터셋은 처리한 에피소드만 내보낼 수 없습니다. 전체 에피소드로 내보내세요."
        )
    info = json.loads((destination / "meta/info.json").read_text(encoding="utf-8"))
    subset = destination.with_name(f".{destination.name}.processed-{uuid.uuid4().hex}")
    try:
        write_dataset(
            source=DatasetSource(destination, info),
            destination=subset,
            source_indices=list(episodes),
            trim_config={"enabled": False},
            annotations=dict(annotations or {}),
            on_progress=on_progress,
            legacy_statistics=False,
        )
        shutil.rmtree(destination)
        subset.rename(destination)
    finally:
        if subset.exists():
            shutil.rmtree(subset)


def _update_image_statistics(
    root: Path, views: list[tuple[str, int]], *, on_progress=None
) -> None:
    """Recompute the image statistics of every camera in ``views``
    ((video_key, episode_index) pairs whose videos were rewritten).

    Each camera's videos are decoded once, one pass per video file for all
    the episodes it holds; the global statistics and those of the rewritten
    episodes come from that pass, with the arithmetic of _image_stats.
    """
    info = json.loads((root / "meta/info.json").read_text(encoding="utf-8"))
    source = DatasetSource(root, info)
    episodes_by_key: dict[str, list[int]] = {}
    for video_key, episode_index in views:
        episodes_by_key.setdefault(video_key, []).append(episode_index)
    plans: dict[str, dict[Path, list[tuple[int, int, int]]]] = {}
    for video_key in episodes_by_key:
        paths: dict[Path, list[tuple[int, int, int]]] = {}
        for index in range(int(info["total_episodes"])):
            data, metadata = source.episode(index)
            path, start = source.video_source(index, video_key, metadata)
            paths.setdefault(path, []).append((start, len(data), index))
        plans[video_key] = paths
    total = sum(
        length
        for paths in plans.values()
        for selections in paths.values()
        for _, length, _ in selections
    )
    done = 0
    for video_key, paths in plans.items():
        episode_image_stats = []
        by_episode: dict[int, dict[str, Any]] = {}
        for path, selections in paths.items():

            def counted() -> None:
                nonlocal done
                done += 1
                report_progress(
                    on_progress,
                    stage="statistics",
                    completed=done,
                    total=total,
                    unit="frames",
                    current_item=f"영상 통계 재계산 · {video_key}",
                )

            stats = _range_image_stats(
                path, [(start, length) for start, length, _ in selections], on_frame=counted
            )
            for (_, _, index), value in zip(selections, stats, strict=True):
                episode_image_stats.append(value)
                by_episode[index] = value
        _write_image_statistics(
            root,
            info,
            video_key,
            _aggregate_image_stats(episode_image_stats),
            {index: by_episode[index] for index in episodes_by_key[video_key]},
        )


def _write_image_statistics(
    root: Path,
    info: dict[str, Any],
    video_key: str,
    global_stats: dict[str, Any],
    episodes: dict[int, dict[str, Any]],
) -> None:
    """Write one camera's global statistics and those of its rewritten
    ``episodes`` (episode index -> statistics) to every statistics file."""
    stats_path = root / "meta/stats.json"
    stats = (
        json.loads(stats_path.read_text(encoding="utf-8"))
        if stats_path.is_file()
        else {}
    )
    if not isinstance(stats, dict):
        raise SegmentationError("Dataset statistics are invalid")
    stats[video_key] = global_stats
    write_json_atomic(stats_path, stats)

    for episode_index, selected_stats in episodes.items():
        episode_stats_path = root / "meta/episodes_stats.jsonl"
        if episode_stats_path.is_file():
            rows = [
                json.loads(line)
                for line in episode_stats_path.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            matched = False
            for row in rows:
                if int(row.get("episode_index", -1)) == episode_index:
                    row.setdefault("stats", {})[video_key] = selected_stats
                    matched = True
            if not matched:
                raise SegmentationError("Per-episode statistics are incomplete")
            text = "".join(json.dumps(row, sort_keys=True) + "\n" for row in rows)
            episode_stats_path.write_text(text, encoding="utf-8")
        if str(info.get("codebase_version")) == "v3.0":
            _update_v3_flattened_stats(root, episode_index, video_key, selected_stats)
        episode_stats_root = root / "meta/episodes_stats"
        if episode_stats_root.is_dir() and not episode_stats_root.is_symlink():
            matched = False
            for parquet_path in sorted(episode_stats_root.rglob("*.parquet")):
                if parquet_path.is_symlink():
                    raise SegmentationError("Per-episode statistics path is unsafe")
                frame = pd.read_parquet(parquet_path)
                if "episode_index" not in frame.columns:
                    raise SegmentationError("Per-episode statistics are invalid")
                rows = frame.index[frame["episode_index"] == episode_index].tolist()
                for row_index in rows:
                    if "stats" in frame.columns and isinstance(
                        frame.at[row_index, "stats"], dict
                    ):
                        value = dict(frame.at[row_index, "stats"])
                        value[video_key] = selected_stats
                        frame.at[row_index, "stats"] = value
                    elif video_key in frame.columns:
                        frame.at[row_index, video_key] = selected_stats
                    else:
                        raise SegmentationError(
                            "Per-episode image statistics schema is unsupported"
                        )
                    matched = True
                if rows:
                    temporary = parquet_path.with_name(f".{parquet_path.name}.tmp")
                    frame.to_parquet(temporary, index=False)
                    temporary.replace(parquet_path)
            if not matched:
                raise SegmentationError("Per-episode statistics are incomplete")


class _ImageStatsAccumulator:
    """Per-channel min, max, sums and histograms of RGB frames."""

    def __init__(self) -> None:
        self.minimum = np.full(3, 255, dtype=np.uint8)
        self.maximum = np.zeros(3, dtype=np.uint8)
        self.sums = np.zeros(3, dtype=np.float64)
        self.sums_squared = np.zeros(3, dtype=np.float64)
        self.histograms = np.zeros((3, 256), dtype=np.int64)
        self.pixel_count = 0
        self.frame_count = 0

    def add(self, frame: np.ndarray) -> None:
        flat = frame.reshape(-1, 3)
        self.minimum = np.minimum(self.minimum, flat.min(axis=0))
        self.maximum = np.maximum(self.maximum, flat.max(axis=0))
        self.sums += flat.sum(axis=0)
        self.sums_squared += np.square(flat.astype(np.float64)).sum(axis=0)
        for channel in range(3):
            self.histograms[channel] += np.bincount(flat[:, channel], minlength=256)
        self.pixel_count += len(flat)
        self.frame_count += 1

    def result(self) -> dict[str, Any]:
        if self.frame_count == 0:
            raise SegmentationError("Video statistics could not be computed")
        pixel_count = self.pixel_count
        mean = self.sums / pixel_count
        std = np.sqrt(
            np.maximum(0, self.sums_squared / pixel_count - np.square(mean))
        )
        result: dict[str, Any] = {
            "min": (self.minimum.astype(float) / 255.0).reshape(3, 1, 1).tolist(),
            "max": (self.maximum.astype(float) / 255.0).reshape(3, 1, 1).tolist(),
            "mean": (mean / 255.0).reshape(3, 1, 1).tolist(),
            "std": (std / 255.0).reshape(3, 1, 1).tolist(),
            "count": [self.frame_count],
        }
        for name, quantile in (
            ("q01", 0.01),
            ("q10", 0.1),
            ("q50", 0.5),
            ("q90", 0.9),
            ("q99", 0.99),
        ):
            threshold = max(0, int(np.ceil(quantile * pixel_count)) - 1)
            values = [
                int(np.searchsorted(np.cumsum(self.histograms[channel]), threshold + 1))
                for channel in range(3)
            ]
            result[name] = (
                (np.asarray(values, dtype=float) / 255.0).reshape(3, 1, 1).tolist()
            )
        return result


def _range_image_stats(
    path: Path, ranges: list[tuple[int, int]], *, on_frame=None
) -> list[dict[str, Any]]:
    """_image_stats of each (start, length) range of one video, from a single
    decode that stops after the last range."""
    accumulators = [_ImageStatsAccumulator() for _ in ranges]
    last = max((start + length for start, length in ranges), default=0)
    for index, frame in enumerate(iter_video_arrays(path)):
        if index >= last:
            break
        for (start, length), accumulator in zip(ranges, accumulators):
            if start <= index < start + length:
                accumulator.add(frame)
                if on_frame is not None:
                    on_frame()
    return [accumulator.result() for accumulator in accumulators]


def _image_stats(
    paths: Any, *, ranges: dict[Path, list[tuple[int, int]]] | None = None
) -> dict[str, Any]:
    accumulator = _ImageStatsAccumulator()
    for path in paths:
        for index, frame in enumerate(iter_video_arrays(path)):
            selected_ranges = (ranges or {}).get(path)
            if selected_ranges is not None and not any(
                start <= index < start + length for start, length in selected_ranges
            ):
                continue
            accumulator.add(frame)
    return accumulator.result()


def _aggregate_image_stats(items: list[dict[str, Any]]) -> dict[str, Any]:
    if not items:
        raise SegmentationError("Video statistics could not be aggregated")
    counts = np.asarray([item["count"][0] for item in items], dtype=np.float64)
    total = float(counts.sum())
    means = np.asarray([item["mean"] for item in items], dtype=np.float64)
    deviations = np.asarray([item["std"] for item in items], dtype=np.float64)
    weights = counts.reshape((-1, 1, 1, 1))
    mean = np.sum(means * weights, axis=0) / total
    variance = (
        np.sum((np.square(deviations) + np.square(means - mean)) * weights, axis=0)
        / total
    )
    aggregated: dict[str, Any] = {
        "min": np.min(np.asarray([item["min"] for item in items]), axis=0).tolist(),
        "max": np.max(np.asarray([item["max"] for item in items]), axis=0).tolist(),
        "mean": mean.tolist(),
        "std": np.sqrt(variance).tolist(),
        "count": [int(total)],
    }
    for name in ("q01", "q10", "q50", "q90", "q99"):
        values = np.asarray([item[name] for item in items], dtype=np.float64)
        aggregated[name] = (np.sum(values * weights, axis=0) / total).tolist()
    return aggregated


def _update_v3_flattened_stats(
    root: Path, episode_index: int, video_key: str, stats: dict[str, Any]
) -> None:
    metadata_root = root / "meta/episodes"
    matched = False
    stats_present = False
    for path in sorted(metadata_root.rglob("*.parquet")):
        if path.is_symlink():
            raise SegmentationError("Episode metadata path is unsafe")
        frame = pd.read_parquet(path)
        stat_columns = [name for name in frame.columns if name.startswith("stats/")]
        stats_present = stats_present or bool(stat_columns)
        if "episode_index" not in frame.columns:
            raise SegmentationError("Episode metadata is invalid")
        rows = frame.index[frame["episode_index"] == episode_index].tolist()
        if not rows:
            continue
        required = {f"stats/{video_key}/{name}" for name in stats}
        if stat_columns and not required.issubset(frame.columns):
            raise SegmentationError(
                "Flattened v3 image statistics schema is incomplete"
            )
        if not stat_columns:
            continue
        for row_index in rows:
            for stat_name, value in stats.items():
                frame.at[row_index, f"stats/{video_key}/{stat_name}"] = value
        temporary = path.with_name(f".{path.name}.tmp")
        frame.to_parquet(temporary, index=False)
        temporary.replace(path)
        matched = True
    if stats_present and not matched:
        raise SegmentationError("Flattened v3 image statistics are incomplete")


def _reuse_export(
    database: Database,
    settings: Settings,
    *,
    final: Path,
    provenance_path: Path,
    job_id: str,
    preview_id: str,
    output_name: str,
    recipe_hash: str,
    artifact_fingerprint: str,
) -> dict[str, Any]:
    if final.is_symlink() or not final.is_dir() or not provenance_path.is_file():
        raise SegmentationOutputExistsError("Segmentation output name already exists")
    provenance = json.loads(
        read_regular_bytes(provenance_path, max_bytes=MAX_MANIFEST_BYTES)
    )
    if (
        provenance.get("job_id") != job_id
        or provenance.get("preview_id") != preview_id
        or provenance.get("output_name") != output_name
        or provenance.get("recipe_hash") != recipe_hash
        or provenance.get("artifact_fingerprint") != artifact_fingerprint
    ):
        raise SegmentationOutputExistsError("Segmentation output name already exists")
    output_manifest = dataset_content_manifest(final)
    if output_manifest != provenance.get("output_manifest"):
        raise SegmentationError("Published segmentation output was modified")
    return _register_export(database, settings, output_name, output_manifest)


def _register_export(
    database: Database,
    settings: Settings,
    output_name: str,
    output_manifest: dict[str, Any],
) -> dict[str, Any]:
    (dataset,) = register_published_outputs(database, settings, [output_name])
    if dataset is None:
        raise SegmentationError(
            "A dataset in the trash still holds this output path; "
            "restore or empty it, then retry"
        )
    return {
        "dataset_id": dataset["id"],
        "output_name": output_name,
        "relative_path": output_name,
        "fingerprint": dataset["fingerprint"],
        "manifest_sha256": output_manifest["tree_sha256"],
    }


POLICY = "source-codec-new-files-v1"


_V3_VIDEO = re.compile(r"^chunk-(\d+)/file-(\d+)\.mp4$")


def _high_quality_options(encoder: str, gop: int) -> dict[str, str]:
    """Visually lossless re-encode with the source GOP (random-access cost)."""
    g = str(max(1, gop))
    if encoder == "libsvtav1":
        return {"preset": "8", "crf": "18", "g": g}
    if encoder == "libaom-av1":
        return {"cpu-used": "6", "crf": "18", "row-mt": "1", "g": g}
    if encoder == "libx264":
        return {"preset": "medium", "crf": "14", "g": g}
    if encoder == "libx265":
        return {"preset": "medium", "crf": "16", "x265-params": f"keyint={g}"}
    if encoder == "libvpx-vp9":
        return {"cpu-used": "4", "crf": "18", "b": "0", "g": g}
    return {"g": g}


def _source_stream(path: Path) -> tuple[str, str]:
    import av

    from datasetui.dataset_io.video import normalize_video_codec

    with av.open(str(path)) as container:
        if not container.streams.video:
            raise ValueError("Source video has no video stream")
        stream = container.streams.video[0]
        pixel_format = (
            stream.codec_context.format.name
            if stream.codec_context.format is not None
            else "yuv420p"
        )
        return normalize_video_codec(stream.codec_context.name), pixel_format


class _EpisodeWriter:
    def __init__(self, path: Path, codec: str, pixel_format: str, fps: float, width: int, height: int, gop: int):
        import av

        from datasetui.dataset_io.video import compatible_pixel_format, video_encoder

        self.encoder = video_encoder(
            codec, width=width, height=height, pixel_format=pixel_format
        )
        self.path = path
        self.container = av.open(str(path), mode="w")
        rate = Fraction(str(fps)).limit_denominator(1_000_000)
        self.stream = self.container.add_stream(self.encoder, rate=rate)
        self.stream.width, self.stream.height = width, height
        self.stream.pix_fmt = compatible_pixel_format(self.encoder, pixel_format)
        self.stream.options = _high_quality_options(self.encoder, gop)
        self.stream.thread_count = max(1, min(4, os.cpu_count() or 1))
        self.time_base = 1 / rate
        self.stream.time_base = self.time_base
        self.count = 0

    def write(self, array: np.ndarray) -> None:
        import av

        frame = av.VideoFrame.from_ndarray(
            np.asarray(array, dtype=np.uint8), format="rgb24"
        )
        frame.pts = self.count
        frame.time_base = self.time_base
        for packet in self.stream.encode(frame):
            self.container.mux(packet)
        self.count += 1

    def close(self) -> None:
        if self.container is None:
            return
        try:
            for packet in self.stream.encode():
                self.container.mux(packet)
        finally:
            self.container.close()
            self.container = None


def _feature_gop(info: dict[str, Any], key: str) -> int:
    feature = info.get("features", {}).get(key, {})
    details = feature.get("info") if isinstance(feature, dict) else None
    value = (details or {}).get("video.g") if isinstance(details, dict) else None
    try:
        return int(value) if value is not None else 2
    except (TypeError, ValueError):
        return 2


def _next_v3_slots(destination: Path, key: str, chunks_size: int):
    used = set()
    root = destination / "videos" / key
    for path in root.glob("chunk-*/file-*.mp4"):
        match = _V3_VIDEO.match(path.relative_to(root).as_posix())
        if match:
            used.add((int(match.group(1)), int(match.group(2))))
    chunk, file_index = max(used, default=(0, -1))
    while True:
        file_index += 1
        if file_index >= chunks_size:
            chunk, file_index = chunk + 1, 0
        if (chunk, file_index) not in used:
            used.add((chunk, file_index))
            yield chunk, file_index


BACKGROUND_COLORS = {"white": 255, "gray": 128, "black": 0}


def write_segmented_videos(
    destination: Path,
    selections: list[tuple[Path, dict[str, Any]]],
    check_lease,
    *,
    on_progress=None,
    background: str = "preview",
    edge_margin_px: int | None = None,
    source_root: Path | None = None,
    seek: bool = False,
) -> list[dict[str, Any]]:
    """Re-encode the approved ranges keeping only the retained pixels.

    `background` is "preview" (each preview's approved background.png) or a
    solid colour name from BACKGROUND_COLORS that replaces it;
    `edge_margin_px` replaces each preview's edge margin (None keeps it). The
    approved videos are decoded from `destination`, or from `source_root` (the
    verified source) when given; everything is written below
    `destination`. `seek` (DATASETUI_SEGMENTATION_EXPORT_SEEK) decodes each
    approved range from the keyframe before it (media.iter_range_arrays).
    """
    from datasetui.segmentation.errors import SegmentationError
    from datasetui.segmentation.media import iter_range_arrays, video_frame_count
    from datasetui.segmentation.paths import safe_regular_path
    from datasetui.segmentation.selection import read_mask
    from datasetui.job_progress import report_progress

    if background != "preview" and background not in BACKGROUND_COLORS:
        raise SegmentationError(f"Unsupported export background: {background}")
    read_root = destination if source_root is None else source_root
    info = json.loads((destination / "meta/info.json").read_text(encoding="utf-8"))
    version = str(info.get("codebase_version"))
    fps = float(info["fps"])
    chunks_size = int(info.get("chunks_size", 1000))
    total = sum(int(manifest["frame_count"]) for _, manifest in selections)
    done = 0
    slots: dict[str, Any] = {}
    grouped: dict[str, list[tuple[Path, dict[str, Any]]]] = {}
    for item in selections:
        grouped.setdefault(item[1]["source"]["video_path"], []).append(item)
    written: list[dict[str, Any]] = []
    for relative_video, segments in grouped.items():
        source_video = safe_regular_path(read_root, read_root / relative_video)
        # The same checked relative path, below destination (v2 replaces it).
        output_video = destination / source_video.relative_to(read_root)
        codec, pixel_format = _source_stream(source_video)
        ranges = []
        for preview_root, manifest in sorted(
            segments, key=lambda item: int(item[1]["source"]["start_frame"])
        ):
            width, height = int(manifest["width"]), int(manifest["height"])
            start, count = int(manifest["source"]["start_frame"]), int(manifest["frame_count"])
            if start < 0 or count < 1:
                raise SegmentationError("Selected video range is invalid")
            if background == "preview":
                with Image.open(preview_root / "background.png") as image:
                    image.load()
                    if image.size != (width, height):
                        raise SegmentationError("Approved background dimensions are invalid")
                    fill = np.asarray(image.convert("RGB"), dtype=np.uint8)
            else:
                fill = np.full((height, width, 3), BACKGROUND_COLORS[background], dtype=np.uint8)
            key = manifest["spec"]["video_key"]
            if version == "v3.0":
                if key not in slots:
                    slots[key] = _next_v3_slots(destination, key, chunks_size)
                chunk, file_index = next(slots[key])
                target = destination / "videos" / key / f"chunk-{chunk:03d}" / f"file-{file_index:03d}.mp4"
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.exists():
                    raise SegmentationError("Segmented video target already exists")
                location = {"chunk_index": chunk, "file_index": file_index}
            else:
                if start != 0:
                    raise SegmentationError("v2 episode videos must start at frame 0")
                target = output_video.with_name(f".{output_video.name}.segmented.mp4")
                target.parent.mkdir(parents=True, exist_ok=True)
                location = None
            ranges.append(
                {
                    "start": start,
                    "end": start + count,
                    "root": preview_root,
                    "manifest": manifest,
                    "background": fill,
                    "target": target,
                    "location": location,
                    "size": (width, height),
                    "writer": None,
                }
            )
        if any(left["end"] > right["start"] for left, right in zip(ranges, ranges[1:])):
            raise SegmentationError("Approved episode ranges overlap in the shared video")
        encoded_before = done

        def restart() -> None:
            # A seek check failed after frames were encoded: start this
            # video's files over from a decode from frame 0.
            nonlocal done
            for item in ranges:
                if item["writer"] is not None:
                    item["writer"].close()
                    item["writer"] = None
                item["target"].unlink(missing_ok=True)
            done = encoded_before

        try:
            for index, array in iter_range_arrays(
                source_video,
                [(item["start"], item["end"]) for item in ranges],
                seek=seek,
                restart=restart,
            ):
                current = next(
                    item for item in ranges if item["start"] <= index < item["end"]
                )
                width, height = current["size"]
                if array.shape[:2] != (height, width):
                    raise SegmentationError("Video dimensions changed before export")
                manifest = current["manifest"]
                relative = index - current["start"]
                keep = retained_mask(
                    manifest["spec"]["mode"],
                    read_mask(current["root"], "protect", relative, width, height),
                    read_mask(current["root"], "replace", relative, width, height),
                    has_keep=has_keep_objects(manifest["spec"]),
                    margin_px=(
                        manifest["spec"].get("edge_margin_px", 0)
                        if edge_margin_px is None
                        else edge_margin_px
                    ),
                )
                if current["writer"] is None:
                    current["writer"] = _EpisodeWriter(
                        current["target"], codec, pixel_format, fps, width, height,
                        _feature_gop(info, manifest["spec"]["video_key"]),
                    )
                current["writer"].write(np.where(keep[:, :, None], array, current["background"]))
                done += 1
                report_progress(
                    on_progress,
                    stage="video",
                    completed=done,
                    total=total,
                    unit="frames",
                    current_item="분할 에피소드 인코딩 (원본 코덱)",
                )
                if done % 32 == 0:
                    check_lease()
        finally:
            for item in ranges:
                if item["writer"] is not None:
                    item["writer"].close()
        for item in ranges:
            expected = item["end"] - item["start"]
            if item["writer"] is None or item["writer"].count != expected:
                raise SegmentationError("Selected video does not cover the episode")
            if video_frame_count(item["target"]) != expected:
                raise SegmentationError("Segmented video frame count changed")
            if item["location"] is None:
                item["target"].replace(output_video)
                video_path = relative_video
            else:
                video_path = item["target"].relative_to(destination).as_posix()
            written.append(
                {
                    "episode_index": int(item["manifest"]["spec"]["episode_index"]),
                    "video_key": item["manifest"]["spec"]["video_key"],
                    "video_path": video_path,
                    "frames": expected,
                    "codec": codec,
                    "encoder": item["writer"].encoder,
                    **(item["location"] or {}),
                }
            )
        check_lease()
    if version == "v3.0":
        _repoint_v3_metadata(destination, written, fps)
    return written


def _repoint_v3_metadata(destination: Path, written: list[dict[str, Any]], fps: float) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from datasetui.segmentation.errors import SegmentationError

    updates = {(item["episode_index"], item["video_key"]): item for item in written}
    matched = set()
    for path in sorted((destination / "meta/episodes").rglob("*.parquet")):
        if path.is_symlink():
            raise SegmentationError("Episode metadata path is unsafe")
        table = pq.read_table(path)
        episodes = table.column("episode_index").to_pylist()
        hits = [(row, key) for row, episode in enumerate(episodes) for (e, key) in updates if e == episode]
        if not hits:
            continue
        metadata = table.schema.metadata
        for key in {key for _, key in hits}:
            rows = {row: updates[(episodes[row], key)] for row, k in hits if k == key}
            values = {
                f"videos/{key}/chunk_index": lambda item: item["chunk_index"],
                f"videos/{key}/file_index": lambda item: item["file_index"],
                f"videos/{key}/from_timestamp": lambda item: 0.0,
                f"videos/{key}/to_timestamp": lambda item: item["frames"] / fps,
            }
            for name, value in values.items():
                position = table.schema.get_field_index(name)
                if position < 0:
                    raise SegmentationError("v3 episode video metadata is incomplete")
                field = table.schema.field(name)
                column = table.column(name).to_pylist()
                for row, item in rows.items():
                    column[row] = value(item)
                table = table.set_column(position, field, pa.array(column, type=field.type))
            matched |= {(episodes[row], key) for row in rows}
        table = table.replace_schema_metadata(metadata)
        temporary = path.with_name(f".{path.name}.tmp")
        pq.write_table(table, temporary)
        temporary.replace(path)
    if matched != set(updates):
        raise SegmentationError("Segmented episodes are missing from episode metadata")
