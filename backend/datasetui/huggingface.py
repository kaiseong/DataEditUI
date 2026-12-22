from __future__ import annotations

import fcntl
import errno
import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from httpx import HTTPError
from huggingface_hub import HfApi, snapshot_download
from huggingface_hub.errors import (
    GatedRepoError,
    HfHubHTTPError,
    OfflineModeIsEnabled,
    RepositoryNotFoundError,
    RevisionNotFoundError,
)

from datasetui.config import Settings
from datasetui.content_integrity import ContentIntegrityError, fresh_tree_manifest
from datasetui.database import Database, ImmutableRevisionConflictError
from datasetui.datasets import inspect_dataset
from datasetui.hf_errors import (
    HuggingFaceDatasetNotFoundError,
    HuggingFaceImportConflictError,
    HuggingFaceImportTooLargeError,
    HuggingFaceImportValidationError,
    HuggingFaceRevisionNotFoundError,
    HuggingFaceUnavailableError,
)
from datasetui.job_cancellation import JobCancellationRequested
from datasetui.job_progress import JobProgressReporter, WeightedProgress
from datasetui.staging_space import (
    HF_IMPORT_DOWNLOADS_DIRECTORY,
    release_staging_space,
    reserve_staging_space,
    tree_bytes,
)


HF_NAMESPACE = "rainbowrobotics"
HF_DATASET_NOT_FOUND = (
    "Hugging Face에서 이 데이터셋을 찾을 수 없습니다. 지워졌거나 읽기 권한이 "
    "없을 수 있으니 목록을 새로 확인하세요."
)
HF_REVISION_NOT_FOUND = (
    "선택한 revision을 Hugging Face에서 찾을 수 없습니다. revision 목록을 새로 확인하세요."
)
COMMIT_SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
# Rough shares of an import, for the whole-job progress and remaining time:
# the download dominates, then the NAS copy and the hashing around it.
HF_IMPORT_PLAN = (
    ("preparing", 1),
    ("download", 70),
    ("verify", 5),
    ("copy", 18),
    ("verify", 5),
    ("register", 1),
)
# A failed import keeps its download (DATASETUI_HF_IMPORT_RESUME) unless the
# downloaded revision itself cannot be published (retrying it would fail
# again) or the person cancelled the import (no retry follows, and a kept
# download would hold staging space that nothing on screen shows).
DISCARD_DOWNLOAD_ERRORS = (
    HuggingFaceImportValidationError,
    HuggingFaceImportTooLargeError,
    HuggingFaceImportConflictError,
    HuggingFaceDatasetNotFoundError,
    HuggingFaceRevisionNotFoundError,
    JobCancellationRequested,
)
DATASET_NAME_PATTERN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9_])?$")
logger = logging.getLogger("datasetui.huggingface")


def validate_dataset_name(value: str) -> str:
    name = value.strip()
    if not DATASET_NAME_PATTERN.fullmatch(name) or ".." in name:
        raise ValueError("invalid Hugging Face dataset name")
    return name


def validate_revision(value: str) -> str:
    revision = value.strip()
    if (
        not revision
        or len(revision) > 200
        or revision.startswith("/")
        or "\\" in revision
        or any(part in {"", ".", ".."} for part in revision.split("/"))
        or any(ord(character) < 32 or ord(character) == 127 for character in revision)
    ):
        raise ValueError("invalid Hugging Face revision")
    return revision


def validate_commit_sha(value: str) -> str:
    commit_sha = value.strip().lower()
    if not COMMIT_SHA_PATTERN.fullmatch(commit_sha):
        raise ValueError("invalid Hugging Face commit SHA")
    return commit_sha


class HuggingFaceGateway:
    def __init__(self, token: str | None = None):
        self.token = token
        self.api = HfApi(token=token)

    def list_datasets(self, *, query: str | None, limit: int) -> list[dict[str, Any]]:
        try:
            results = self.api.list_datasets(
                author=HF_NAMESPACE,
                search=query or None,
                sort="last_modified",
                limit=limit,
                token=self.token,
            )
            return [self._dataset_summary(item) for item in results]
        except (HfHubHTTPError, HTTPError, OfflineModeIsEnabled) as exc:
            raise HuggingFaceUnavailableError(
                "Hugging Face 데이터셋 목록을 지금 받을 수 없습니다. 잠시 후 목록을 새로 확인하세요."
            ) from exc

    def list_revisions(self, dataset_name: str) -> list[dict[str, str]]:
        repo_id = _repo_id(dataset_name)
        try:
            refs = self.api.list_repo_refs(
                repo_id,
                repo_type="dataset",
                token=self.token,
            )
        except RepositoryNotFoundError as exc:
            raise HuggingFaceDatasetNotFoundError(HF_DATASET_NOT_FOUND) from exc
        except (HfHubHTTPError, HTTPError, OfflineModeIsEnabled) as exc:
            raise HuggingFaceUnavailableError(
                "Hugging Face의 revision 목록을 지금 받을 수 없습니다. 잠시 후 다시 시도하세요."
            ) from exc

        revisions = [
            {
                "name": reference.name,
                "kind": kind,
                "commit_sha": validate_commit_sha(reference.target_commit),
            }
            for kind, collection in (("branch", refs.branches), ("tag", refs.tags))
            for reference in collection
        ]
        revisions.sort(
            key=lambda item: (
                item["name"] != "main",
                item["kind"] != "branch",
                item["name"].casefold(),
            )
        )
        return revisions[:200]

    def resolve_revision(self, dataset_name: str, revision: str) -> dict[str, Any]:
        repo_id = _repo_id(dataset_name)
        requested_revision = validate_revision(revision)
        try:
            info = self.api.dataset_info(
                repo_id,
                revision=requested_revision,
                files_metadata=True,
                token=self.token,
            )
        except RepositoryNotFoundError as exc:
            raise HuggingFaceDatasetNotFoundError(HF_DATASET_NOT_FOUND) from exc
        except RevisionNotFoundError as exc:
            raise HuggingFaceRevisionNotFoundError(HF_REVISION_NOT_FOUND) from exc
        except (HfHubHTTPError, HTTPError, OfflineModeIsEnabled) as exc:
            raise HuggingFaceUnavailableError(
                "Hugging Face 데이터셋 정보를 지금 받을 수 없습니다. 잠시 후 다시 시도하세요."
            ) from exc

        siblings = list(info.siblings or [])
        known_sizes = [item.size for item in siblings if item.size is not None]
        return {
            "repo_id": repo_id,
            "requested_revision": requested_revision,
            "commit_sha": validate_commit_sha(info.sha),
            "file_count": len(siblings),
            "total_bytes": sum(known_sizes)
            if len(known_sizes) == len(siblings)
            else None,
        }

    def download_snapshot(
        self,
        *,
        repo_id: str,
        commit_sha: str,
        local_dir: Path,
    ) -> Path:
        try:
            downloaded = snapshot_download(
                repo_id=repo_id,
                repo_type="dataset",
                revision=validate_commit_sha(commit_sha),
                local_dir=local_dir,
                token=self.token,
                max_workers=8,
            )
        except RepositoryNotFoundError as exc:
            raise HuggingFaceDatasetNotFoundError(HF_DATASET_NOT_FOUND) from exc
        except RevisionNotFoundError as exc:
            raise HuggingFaceRevisionNotFoundError(HF_REVISION_NOT_FOUND) from exc
        except (HfHubHTTPError, HTTPError, OfflineModeIsEnabled) as exc:
            raise HuggingFaceUnavailableError(
                "Hugging Face에서 내려받지 못했습니다. 잠시 후 다시 실행하세요."
            ) from exc
        return Path(downloaded)

    @staticmethod
    def _dataset_summary(item: Any) -> dict[str, Any]:
        repo_id = str(item.id)
        namespace, separator, name = repo_id.partition("/")
        if not separator or namespace.casefold() != HF_NAMESPACE.casefold():
            raise HuggingFaceUnavailableError(
                "Hugging Face가 다른 조직의 데이터셋을 돌려주어 목록을 쓰지 않았습니다. 잠시 후 목록을 새로 확인하세요."
            )
        last_modified = item.last_modified
        if isinstance(last_modified, datetime):
            last_modified_text = (
                last_modified.astimezone(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z")
            )
        else:
            last_modified_text = str(last_modified) if last_modified else None
        return {
            "repo_id": f"{HF_NAMESPACE}/{validate_dataset_name(name)}",
            "name": name,
            "private": bool(item.private),
            "gated": bool(item.gated),
            "downloads": int(item.downloads or 0),
            "likes": int(item.likes or 0),
            "last_modified": last_modified_text,
            "latest_commit_sha": validate_commit_sha(item.sha),
            "tags": [str(tag) for tag in (item.tags or [])[:30]],
        }


def import_huggingface_dataset(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
    gateway: HuggingFaceGateway | None = None,
) -> dict[str, Any]:
    progress = WeightedProgress(
        JobProgressReporter(
            database,
            job_id=job_id,
            worker_id=worker_id,
            output_name=str(payload.get("dataset_name", "")),
        ),
        HF_IMPORT_PLAN,
        measured_only=True,
    )
    progress(
        {
            "stage": "preparing",
            "completed": 0,
            "total": 0,
            "unit": "items",
            "current_item": "Hugging Face 원본 확인",
            "_force": True,
        }
    )
    dataset_name = validate_dataset_name(payload["dataset_name"])
    requested_revision = validate_revision(payload["requested_revision"])
    commit_sha = validate_commit_sha(payload["commit_sha"])
    generation = payload.get("generation")
    if (
        isinstance(generation, bool)
        or not isinstance(generation, int)
        or generation < 1
    ):
        raise HuggingFaceImportValidationError("Invalid import generation")
    repo_id = _repo_id(dataset_name)
    gateway = gateway or HuggingFaceGateway(settings.hf_read_token)

    resolved = gateway.resolve_revision(dataset_name, commit_sha)
    if resolved["commit_sha"] != commit_sha:
        raise HuggingFaceImportValidationError(
            "Resolved commit does not match the requested import"
        )
    _enforce_size_limit(resolved.get("total_bytes"), settings.hf_import_max_bytes)

    lock_root = settings.jobs_root / "hf-import-locks"
    lock_root.mkdir(parents=True, exist_ok=True)
    lock_name = hashlib.sha256(repo_id.encode()).hexdigest() + ".lock"
    with _exclusive_lock(lock_root / lock_name):
        return _import_locked(
            database=database,
            settings=settings,
            gateway=gateway,
            repo_id=repo_id,
            dataset_name=dataset_name,
            requested_revision=requested_revision,
            commit_sha=commit_sha,
            generation=generation,
            job_id=job_id,
            worker_id=worker_id,
            on_progress=progress,
            expected_bytes=resolved.get("total_bytes"),
        )


def _import_locked(
    *,
    database: Database,
    settings: Settings,
    gateway: HuggingFaceGateway,
    repo_id: str,
    dataset_name: str,
    requested_revision: str,
    commit_sha: str,
    generation: int,
    job_id: str,
    worker_id: str,
    on_progress: Callable[[dict[str, Any]], None],
    expected_bytes: int | None = None,
) -> dict[str, Any]:
    raw_root = _require_real_directory(settings.nas_root / "raw", "raw storage")
    manifests_root = _require_real_directory(
        settings.nas_root / "manifests", "manifest storage"
    )
    revision_root = _safe_directory_chain(
        raw_root,
        ("hf", HF_NAMESPACE, dataset_name, "revisions"),
    )
    dataset_root = revision_root / commit_sha
    relative_path = (
        Path("hf") / HF_NAMESPACE / dataset_name / "revisions" / commit_sha
    ).as_posix()
    manifest_dir = _safe_directory_chain(
        manifests_root,
        ("hf", HF_NAMESPACE, dataset_name),
    )
    manifest_path = manifest_dir / f"{commit_sha}.json"

    staging_parent = settings.staging_root / HF_IMPORT_DOWNLOADS_DIRECTORY
    if settings.hf_import_resume:
        _remove_stale_downloads(
            staging_parent,
            dataset_name,
            keep=None if dataset_root.exists() else commit_sha,
        )
    if dataset_root.exists():
        on_progress(
            {
                "stage": "verify",
                "completed": 0,
                "total": 0,
                "unit": "files",
                "current_item": "기존 불변 리비전 확인",
                "_force": True,
            }
        )
        if dataset_root.is_symlink() or not dataset_root.is_dir():
            raise HuggingFaceImportConflictError(
                "Immutable revision destination is not a directory"
            )
        candidate = inspect_dataset(
            area_root=raw_root,
            storage_area="raw",
            relative_path=relative_path,
        )
        if candidate.readiness != "ready":
            raise HuggingFaceImportConflictError(
                "Immutable revision destination is not a valid dataset"
            )
        manifest = _build_tree_manifest(dataset_root)
        database.assert_job_lease(job_id, worker_id=worker_id)
        on_progress(
            {
                "stage": "register",
                "completed": 0,
                "total": 0,
                "unit": "items",
                "current_item": "라이브러리 리비전 등록",
                "_force": True,
            }
        )
        result = _finish_import_record(
            database=database,
            repo_id=repo_id,
            requested_revision=requested_revision,
            commit_sha=commit_sha,
            relative_path=relative_path,
            manifest=manifest,
            dataset_base=revision_root.parent,
            reused=True,
            generation=generation,
            job_id=job_id,
            worker_id=worker_id,
            manifest_path=manifest_path,
        )
        result.update(_register_revision(database, settings, raw_root, relative_path))
        on_progress(
            {
                "stage": "complete",
                "completed": 1,
                "total": 1,
                "unit": "items",
                "current_item": "Hugging Face 원본 가져오기 완료",
                "_force": True,
            }
        )
        return result

    staging_parent.mkdir(parents=True, exist_ok=True)
    staging_path, resumable = _download_folder(
        staging_parent, dataset_name, commit_sha, resume=settings.hf_import_resume
    )
    incoming_path = revision_root / f".incoming-{commit_sha}-{uuid.uuid4().hex}"
    reservation = None
    keep_download = False
    try:
        downloaded = tree_bytes(staging_path) if resumable else 0
        # The snapshot is downloaded whole into staging before the NAS copy.
        reservation = reserve_staging_space(
            settings,
            path=staging_path,
            required_bytes=int(expected_bytes or 0),
            written_bytes=downloaded,
        )
        label = f"{repo_id}@{commit_sha[:12]} 다운로드" + (
            " (이전 시도에서 이어받기)" if downloaded else ""
        )
        with _download_progress(
            on_progress, staging_path, total=int(expected_bytes or 0), item=label
        ):
            gateway.download_snapshot(
                repo_id=repo_id,
                commit_sha=commit_sha,
                local_dir=staging_path,
            )
        metadata_cache = staging_path / ".cache" / "huggingface"
        if metadata_cache.exists():
            shutil.rmtree(metadata_cache)
            _remove_empty_parent(metadata_cache.parent, staging_path)
        on_progress(
            {
                "stage": "verify",
                "completed": 0,
                "total": 0,
                "unit": "files",
                "current_item": "다운로드한 데이터셋 구조 확인",
                "_force": True,
            }
        )
        candidate = inspect_dataset(
            area_root=staging_parent,
            storage_area="raw",
            relative_path=staging_path.name,
        )
        if candidate.readiness != "ready":
            raise HuggingFaceImportValidationError(
                "Downloaded dataset is not a complete supported LeRobot dataset"
            )
        if settings.hf_import_parquet_check:
            _check_parquet_footers(staging_path, on_progress)
        source_manifest = _build_tree_manifest(staging_path)
        _enforce_size_limit(
            source_manifest["total_bytes"], settings.hf_import_max_bytes
        )

        _copytree_with_progress(
            staging_path,
            incoming_path,
            total_files=source_manifest["file_count"],
            on_progress=on_progress,
            symlinks=True,
        )
        on_progress(
            {
                "stage": "verify",
                "completed": 0,
                "total": 0,
                "unit": "files",
                "current_item": "NAS 복사본 무결성 확인",
                "_force": True,
            }
        )
        copied_manifest = _build_tree_manifest(incoming_path)
        if copied_manifest != source_manifest:
            raise HuggingFaceImportValidationError(
                "Copied dataset does not match the downloaded snapshot"
            )
        database.assert_job_lease(job_id, worker_id=worker_id)
        database.begin_job_finalization(job_id, worker_id=worker_id)
        try:
            incoming_path.rename(dataset_root)
        except OSError as exc:
            if exc.errno not in {errno.EEXIST, errno.ENOTEMPTY}:
                raise
            existing_manifest = _build_tree_manifest(dataset_root)
            if existing_manifest != source_manifest:
                raise HuggingFaceImportConflictError(
                    "Immutable revision already exists with different content"
                )
        on_progress(
            {
                "stage": "register",
                "completed": 0,
                "total": 0,
                "unit": "items",
                "current_item": "라이브러리 리비전 등록",
                "_force": True,
            }
        )
        result = _finish_import_record(
            database=database,
            repo_id=repo_id,
            requested_revision=requested_revision,
            commit_sha=commit_sha,
            relative_path=relative_path,
            manifest=source_manifest,
            dataset_base=revision_root.parent,
            reused=False,
            generation=generation,
            job_id=job_id,
            worker_id=worker_id,
            manifest_path=manifest_path,
        )
        result.update(_register_revision(database, settings, raw_root, relative_path))
        on_progress(
            {
                "stage": "complete",
                "completed": 1,
                "total": 1,
                "unit": "items",
                "current_item": "Hugging Face 원본 가져오기 완료",
                "_force": True,
            }
        )
        return result
    except BaseException as exc:
        keep_download = resumable and not isinstance(exc, DISCARD_DOWNLOAD_ERRORS)
        if keep_download:
            logger.warning(
                "import of %s@%s stopped (%s); keeping its download in %s "
                "for the next try",
                repo_id,
                commit_sha,
                type(exc).__name__,
                staging_path,
            )
        raise
    finally:
        release_staging_space(reservation)
        if not keep_download:
            shutil.rmtree(staging_path, ignore_errors=True)
        shutil.rmtree(incoming_path, ignore_errors=True)


def _download_folder(
    parent: Path, dataset_name: str, commit_sha: str, *, resume: bool
) -> tuple[Path, bool]:
    """The staging folder the revision downloads into, and whether it is the
    revision's fixed folder (kept after a failure, continued by the next try
    of the same revision: huggingface_hub reuses the files it finished for
    this commit and resumes partial ones). Without resume, or when the fixed
    name is taken by something other than a folder, a new folder."""
    if resume:
        fixed = parent / f"{dataset_name}-{commit_sha}"
        try:
            fixed.mkdir()
            return fixed, True
        except FileExistsError:
            if fixed.is_dir() and not fixed.is_symlink():
                return fixed, True
            logger.warning("%s is not a folder; downloading into a new one", fixed)
    return (
        Path(
            tempfile.mkdtemp(
                prefix=f"{dataset_name}-{commit_sha[:12]}-", dir=parent
            )
        ),
        False,
    )


def _remove_stale_downloads(
    parent: Path, dataset_name: str, *, keep: str | None
) -> None:
    """Remove downloads kept for other revisions of the repository (no try
    continues them) and, with ``keep`` None (the revision is already
    published), its own. Runs under the repository's import lock."""
    pattern = re.compile(rf"{re.escape(dataset_name)}-([0-9a-f]{{40}})")
    if not parent.is_dir():
        return
    for entry in parent.iterdir():
        match = pattern.fullmatch(entry.name)
        if match is None or match.group(1) == keep:
            continue
        if entry.is_dir() and not entry.is_symlink():
            logger.info("removing an unused Hugging Face download %s", entry)
            shutil.rmtree(entry, ignore_errors=True)


@contextmanager
def _download_progress(
    on_progress: Callable[[dict[str, Any]], None],
    folder: Path,
    *,
    total: int,
    item: str,
    interval_seconds: float = 2.0,
) -> Iterator[None]:
    """Report the bytes under ``folder`` (finished and partial files) while
    the download runs, every ``interval_seconds`` or ten times as long as a
    walk of the folder takes. A failed report (the job was cancelled or lost
    its lease) is raised once the download returns."""
    stop = threading.Event()
    failures: list[BaseException] = []

    def report(force: bool) -> float:
        started = time.monotonic()
        done = tree_bytes(folder)
        on_progress(
            {
                "stage": "download",
                "completed": min(done, total) if total else done,
                "total": total,
                "unit": "bytes",
                "current_item": item,
                "_force": force,
            }
        )
        return time.monotonic() - started

    def poll() -> None:
        delay = interval_seconds
        while not stop.wait(delay):
            try:
                delay = max(interval_seconds, 10 * report(False))
            except Exception as exc:  # noqa: BLE001 - raised by the caller
                failures.append(exc)
                return

    report(True)
    thread = threading.Thread(target=poll, name="hf-download-progress", daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()
    if failures:
        raise failures[0]


def _check_parquet_footers(
    root: Path, on_progress: Callable[[dict[str, Any]], None]
) -> None:
    """Every .parquet file of a downloaded revision must end in a readable
    footer: a file cut short in an upload has no end marker or metadata, and
    would otherwise fail only in a later merge or validation."""
    import pyarrow.parquet as pq

    files = sorted(
        path
        for path in root.rglob("*.parquet")
        if path.is_file() and not path.is_symlink()
    )
    for index, path in enumerate(files):
        on_progress(
            {
                "stage": "verify",
                "completed": index,
                "total": len(files),
                "unit": "files",
                "current_item": "parquet 파일 끝부분(footer) 확인",
                "_force": index == 0,
            }
        )
        try:
            pq.read_metadata(path)
        except Exception as exc:  # noqa: BLE001 - pyarrow raises several types
            raise HuggingFaceImportValidationError(
                "Parquet file is cut short or unreadable: "
                f"{path.relative_to(root).as_posix()}"
            ) from exc


def _finish_import_record(
    *,
    database: Database,
    repo_id: str,
    requested_revision: str,
    commit_sha: str,
    relative_path: str,
    manifest: dict[str, Any],
    dataset_base: Path,
    reused: bool,
    generation: int,
    job_id: str,
    worker_id: str,
    manifest_path: Path,
) -> dict[str, Any]:
    pointer = {
        "repo_id": repo_id,
        "requested_revision": requested_revision,
        "commit_sha": commit_sha,
        "relative_path": relative_path,
        "manifest_sha256": manifest["tree_sha256"],
        "file_count": manifest["file_count"],
        "total_bytes": manifest["total_bytes"],
        "generation": generation,
    }
    database.begin_job_finalization(job_id, worker_id=worker_id)
    try:
        database.record_hf_revision(
            repo_id=repo_id,
            requested_revision=requested_revision,
            commit_sha=commit_sha,
            relative_path=relative_path,
            manifest_sha256=manifest["tree_sha256"],
            file_count=manifest["file_count"],
            total_bytes=manifest["total_bytes"],
        )
    except ImmutableRevisionConflictError as exc:
        raise HuggingFaceImportConflictError(
            "Immutable revision already exists with different content"
        ) from exc
    _write_json_atomic(
        manifest_path,
        _manifest_document(repo_id, commit_sha, manifest),
    )
    database.assert_job_lease(job_id, worker_id=worker_id)
    is_current = database.claim_hf_current(
        repo_id=repo_id,
        commit_sha=commit_sha,
        generation=generation,
        job_id=job_id,
        worker_id=worker_id,
    )
    if not is_current:
        return {**pointer, "reused": reused, "current": False}

    pointer_document = {
        "schema_version": 1,
        "repo_id": repo_id,
        "requested_revision": requested_revision,
        "commit_sha": commit_sha,
        "revision_path": f"revisions/{commit_sha}",
        "manifest_sha256": manifest["tree_sha256"],
        "file_count": manifest["file_count"],
        "total_bytes": manifest["total_bytes"],
        "generation": generation,
    }
    _write_json_atomic(dataset_base / "current.json", pointer_document)
    if not database.confirm_hf_current(
        repo_id=repo_id,
        commit_sha=commit_sha,
        generation=generation,
        job_id=job_id,
        worker_id=worker_id,
    ):
        database.assert_job_lease(job_id, worker_id=worker_id)
        return {**pointer, "reused": reused, "current": False}
    return {**pointer, "reused": reused, "current": True}


def _register_revision(
    database: Database, settings: Settings, raw_root: Path, relative_path: str
) -> dict[str, Any]:
    """Put the published revision in the NAS list at once, with the row 새로
    확인 would write for its folder: the scan's own check of one dataset with
    the scan's switches and the registry's last scan of the path, so a reused
    revision whose tree is unchanged is not walked again (a NAS read error
    during that walk would demote a row a scan leaves ready) and a new folder
    is walked in full (a file cut short or an unreadable meta/info.json gives
    the same readiness); registered alone (Database.register_dataset: an
    existing row of the path keeps its id and name and is no longer missing,
    no other row is touched, and a scan running beside it neither doubles
    the row nor marks it missing). Called only once the revision is in place
    under its final name, so a failed or cancelled import registers nothing,
    and a retry registers the same row again.

    Returns the result fields. ``registered`` with the row's ``dataset_id``
    and ``readiness``; or, the files being in place either way, ``registered``
    False with ``partial_failure`` and ``registration_problem``: "failed"
    (the check or the registry write raised, named in ``registration_error``
    and logged; the next 새로 확인 registers the folder) or "path_in_trash"
    (a dataset in the trash holds the path, which a scan leaves alone too)."""
    try:
        previous = (
            database.dataset_scan_baseline("raw").get(relative_path)
            if settings.scan_reuse_unchanged_trees
            else None
        )
        row = database.register_dataset(
            inspect_dataset(
                area_root=raw_root,
                storage_area="raw",
                relative_path=relative_path,
                previous=previous,
                v30_episode_files=settings.scan_v30_episode_files,
                file_ends=settings.scan_file_ends,
            ).as_record()
        )
    except JobCancellationRequested:
        raise
    except Exception as exc:  # noqa: BLE001 - the revision is published either way
        logger.exception(
            "imported revision %s is on the NAS but was not registered; "
            "the next library scan registers it",
            relative_path,
        )
        return {
            "registered": False,
            "partial_failure": True,
            "registration_problem": "failed",
            "registration_error": type(exc).__name__,
        }
    if row is None:
        logger.warning(
            "imported revision %s was not registered: a trashed dataset holds its path",
            relative_path,
        )
        return {
            "registered": False,
            "partial_failure": True,
            "registration_problem": "path_in_trash",
        }
    return {"registered": True, "dataset_id": row["id"], "readiness": row["readiness"]}


def _build_tree_manifest(root: Path) -> dict[str, Any]:
    """A revision's manifest (``manifest_sha256``), every file read again.

    Subdirectories keep the filesystem's order, as in the manifests stored by
    earlier imports, so a reused revision hashes to its recorded value.
    """
    try:
        return fresh_tree_manifest(root, order="filesystem")
    except ContentIntegrityError as exc:
        raise HuggingFaceImportValidationError(
            "Dataset contains an unsafe entry"
        ) from exc


def _copytree_with_progress(
    source: Path,
    destination: Path,
    *,
    total_files: int,
    on_progress: Callable[[dict[str, Any]], None],
    symlinks: bool = False,
) -> None:
    completed = 0
    on_progress(
        {
            "stage": "copy",
            "completed": 0,
            "total": total_files,
            "unit": "files",
            "current_item": "파일 복사 시작",
            "_force": True,
        }
    )

    def copy_file(source_file: str, destination_file: str) -> str:
        nonlocal completed
        copied = shutil.copy2(source_file, destination_file)
        completed += 1
        try:
            on_progress(
                {
                    "stage": "copy",
                    "completed": completed,
                    "total": total_files,
                    "unit": "files",
                    "current_item": Path(source_file).name,
                    "_force": completed >= total_files if total_files > 0 else False,
                }
            )
        except OSError as exc:
            raise _ProgressCallbackFailure(exc) from exc
        return copied

    try:
        shutil.copytree(source, destination, symlinks=symlinks, copy_function=copy_file)
    except _ProgressCallbackFailure as exc:
        raise exc.original from exc


class _ProgressCallbackFailure(Exception):
    def __init__(self, original: OSError):
        super().__init__(str(original))
        self.original = original


def _manifest_document(
    repo_id: str, commit_sha: str, manifest: dict[str, Any]
) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "source": {"type": "huggingface", "repo_id": repo_id, "commit_sha": commit_sha},
        "content": manifest,
    }


def _write_json_atomic(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("w", encoding="utf-8") as stream:
            stream.write(
                json.dumps(
                    value,
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                )
            )
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        temporary.unlink(missing_ok=True)


def _safe_directory_chain(root: Path, components: tuple[str, ...]) -> Path:
    current = _require_real_directory(root, "storage root")
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_DIRECTORY | os.O_NOFOLLOW
    directory_fd = os.open(current, flags)
    try:
        for component in components:
            if component in {"", ".", ".."} or "/" in component or "\\" in component:
                raise HuggingFaceImportValidationError("Unsafe storage path component")
            try:
                os.mkdir(component, mode=0o775, dir_fd=directory_fd)
            except FileExistsError:
                pass
            next_fd = os.open(component, flags, dir_fd=directory_fd)
            os.close(directory_fd)
            directory_fd = next_fd
            current = current / component
    except OSError as exc:
        raise HuggingFaceImportValidationError("Unsafe storage directory") from exc
    finally:
        os.close(directory_fd)
    return current


def _require_real_directory(path: Path, label: str) -> Path:
    if path.is_symlink() or not path.is_dir():
        raise HuggingFaceImportValidationError(f"{label} is unavailable")
    return path


def _remove_empty_parent(path: Path, stop: Path) -> None:
    current = path
    while current != stop:
        try:
            current.rmdir()
        except OSError:
            break
        current = current.parent


def _enforce_size_limit(total_bytes: int | None, maximum: int) -> None:
    if total_bytes is not None and total_bytes > maximum:
        raise HuggingFaceImportTooLargeError(
            "Dataset exceeds the configured import size limit"
        )


@contextmanager
def _exclusive_lock(path: Path) -> Iterator[None]:
    with path.open("a+b") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def _repo_id(dataset_name: str) -> str:
    return f"{HF_NAMESPACE}/{validate_dataset_name(dataset_name)}"


def dataset_repo_exists(
    dataset_name: str,
    *,
    token: str | None,
    api: Any = None,
    timeout: float | None = None,
) -> bool:
    """Whether the dataset repository rainbowrobotics/<dataset_name> exists,
    as far as ``token`` can see (a private repository it cannot read counts as
    missing). ``timeout`` (seconds) bounds the request; Hugging Face's own
    client sets no limit. Raises HuggingFaceUnavailableError when Hugging Face
    cannot be asked, or does not answer within ``timeout``."""
    client = api or HfApi(token=token)
    repo_id = _repo_id(dataset_name)
    try:
        if timeout is None:
            return bool(client.repo_exists(repo_id, repo_type="dataset", token=token))
        # repo_exists takes no timeout: the same lookup, bounded.
        client.repo_info(repo_id, repo_type="dataset", token=token, timeout=timeout)
        return True
    except GatedRepoError:
        return True
    except RepositoryNotFoundError:
        return False
    except (HfHubHTTPError, HTTPError, OfflineModeIsEnabled) as exc:
        raise HuggingFaceUnavailableError(
            "Hugging Face에 저장소가 있는지 확인하지 못했습니다. 잠시 후 다시 시도하세요."
        ) from exc
