"""Export-gated transfers: NAS export, Hugging Face upload, PC copy."""

from __future__ import annotations

import hashlib
import json
import os
import posixpath
import shutil
import stat
import tempfile
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from datasetui.config import Settings
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import (
    real_directory,
    safe_dataset_root,
    write_json_atomic,
)
from datasetui.datasets import SUPPORTED_VERSIONS
from datasetui.huggingface import (
    HF_NAMESPACE,
    dataset_repo_exists,
    validate_dataset_name,
)
from datasetui.job_progress import JobProgressReporter, WeightedProgress
from datasetui.staging_space import release_staging_space, reserve_staging_space
from datasetui.transform_errors import (
    CurationTransformError,
    DeliveryDestinationExistsError,
    DeliveryNotConfiguredError,
    DeliveryRejectedError,
    OutputNameExistsError,
)
from datasetui.validation.integrity import VALIDATOR_POLICY, validation_content_manifest
from datasetui.content_integrity import (
    ContentIntegrityError,
    TreeDigest,
    _unchanged,
    dataset_tree_summary,
    digest_store_path,
)


# Whole-job progress plans. Each verify/copy step reads or writes the
# whole dataset about once; the costs are rough relative durations, not
# measurements. Steps without a measurable total (the Hugging Face upload, the
# SSH connection) show no whole-job value while they run.
NAS_EXPORT_PLAN = (
    ("preparing", 1),
    ("verify", 30),
    ("copy", 40),
    ("verify", 27),
    ("publish", 2),
)
HF_UPLOAD_PLAN = (
    ("preparing", 1),
    ("verify", 20),
    ("copy", 25),
    ("verify", 18),
    ("register", 1),
    ("upload", 34),
    ("verify", 1),
)
PC_COPY_PLAN = (
    ("preparing", 1),
    ("verify", 15),
    ("preparing", 20),
    ("verify", 15),
    ("connect", 1),
    ("copy", 35),
    ("verify", 13),
)
# DATASETUI_PC_COPY_DIRECT: the check against the export gate, then the
# transfer, which hashes what it sends (no staging copy or check after it).
PC_DIRECT_PLAN = (
    ("preparing", 1),
    ("verify", 40),
    ("connect", 1),
    ("copy", 58),
)


def pc_copy_plan(settings: Settings):
    return PC_DIRECT_PLAN if getattr(settings, "pc_copy_direct", True) else PC_COPY_PLAN


def delivery_progress(
    database: Database, *, job_id: str, worker_id: str, output_name: str, plan
) -> WeightedProgress:
    return WeightedProgress(
        JobProgressReporter(
            database, job_id=job_id, worker_id=worker_id, output_name=output_name
        ),
        plan,
        measured_only=True,
    )


def hash_progress(
    progress: Callable[[dict[str, Any]], None] | None, item: str
) -> Callable[[int, int], None] | None:
    """Bytes hashed so far, reported as the "verify" stage."""
    if progress is None:
        return None
    return lambda done, total: _emit_progress(
        progress,
        stage="verify",
        completed=done,
        total=total,
        unit="bytes",
        current_item=item,
    )


class ExportGateRequiredError(CurationTransformError):
    pass


class HuggingFaceExternalOperationAmbiguousError(CurationTransformError):
    def __init__(self, repo_id: str, phase: str, cause: str = ""):
        self.repo_id = repo_id
        self.phase = phase
        super().__init__(
            f"Hugging Face {phase} outcome is uncertain for repository {repo_id}"
            + (f" ({cause})" if cause else "")
        )


def _http_status(exc: BaseException) -> int | None:
    status = getattr(getattr(exc, "response", None), "status_code", None)
    return status if isinstance(status, int) else None


def _refused(status: int | None) -> bool:
    """An HTTP answer that turned the request down (no permission, a request
    limit, no storage left, a bad request): any 4xx except a request timeout
    (408) or a closed request (499), after which the outcome is unknown."""
    return status is not None and 400 <= status < 500 and status not in {408, 499}


def _uncertain_cause(exc: BaseException) -> str:
    """What left the outcome open, without the library's text (it may hold
    URLs or tokens): the HTTP status, or the exception's class name."""
    status = _http_status(exc)
    return f"HTTP {status}" if status is not None else type(exc).__name__


def _dataset_version_tag(dataset_root: Path) -> str:
    """Return the git tag LeRobot expects for this dataset (its codebase_version).

    LeRobot resolves a Hub dataset revision from a ``v{major}.{minor}`` tag, so a
    repository uploaded without it cannot be loaded by version.
    """
    try:
        info = json.loads((dataset_root / "meta" / "info.json").read_text("utf-8"))
    except (OSError, ValueError):
        raise CurationTransformError(
            "Unable to read meta/info.json for the Hugging Face version tag"
        ) from None
    version = info.get("codebase_version") if isinstance(info, dict) else None
    if version not in SUPPORTED_VERSIONS:
        raise CurationTransformError(
            "Unsupported or missing codebase_version for the Hugging Face version tag"
        )
    return str(version)


def _require_current_gate(database: Database, record: dict, manifest: dict) -> None:
    gate = database.export_gate_result(
        dataset_id=record["id"], dataset_fingerprint=record["fingerprint"]
    )
    if (
        not gate
        or gate.get("job_status") != "succeeded"
        or gate.get("passed") is not True
        or gate.get("validator_policy") != VALIDATOR_POLICY
        or gate.get("content_manifest") != manifest
    ):
        raise ExportGateRequiredError("A current content-bound export gate is required")


def gated_source(
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    *,
    exclude_job_id: str | None = None,
    on_bytes: Callable[[int, int], None] | None = None,
) -> tuple[dict[str, Any], Path, dict[str, Any]]:
    record = database.get_dataset(payload["dataset_id"])
    if (
        not record["available"]
        or record["readiness"] != "ready"
        or record["fingerprint"] != payload["fingerprint"]
        or record["storage_area"] != payload["storage_area"]
        or record["relative_path"] != payload["relative_path"]
    ):
        raise RecipeRevisionMismatchError(payload["dataset_id"])
    if exclude_job_id is None and not database.has_successful_export_gate(
        dataset_id=record["id"], dataset_fingerprint=record["fingerprint"]
    ):
        raise ExportGateRequiredError(
            "A successful export gate is required for this exact dataset revision"
        )
    source = safe_dataset_root(
        settings.nas_root, record["storage_area"], record["relative_path"]
    )
    # With the digest store (DATASETUI_FILE_DIGEST_CACHE), files whose path,
    # device, inode, size, mtime and ctime are unchanged since an earlier job
    # hashed them (the preflight just before a delivery) are not read again.
    # Every delivery still hashes the bytes it copies, uploads or
    # sends and compares them with this manifest before publishing them.
    store = digest_store_path(settings)
    try:
        manifest = validation_content_manifest(
            source,
            on_bytes=on_bytes,
            reuse_file_digests=store is not None,
            digest_store=store,
        )
    except ContentIntegrityError as exc:
        raise CurationTransformError("Dataset content could not be verified") from exc
    gate = database.export_gate_result(
        dataset_id=record["id"],
        dataset_fingerprint=record["fingerprint"],
        exclude_job_id=exclude_job_id,
    )
    if (
        not gate
        or gate.get("job_status") != "succeeded"
        or gate.get("passed") is not True
        or gate.get("validator_policy") != VALIDATOR_POLICY
        or gate.get("content_manifest") != manifest
    ):
        raise ExportGateRequiredError(
            "Export gate does not match current dataset content"
        )
    return record, source, manifest


def nas_export_name_taken(
    settings: Settings, record: dict[str, Any], output_name: str
) -> bool:
    """Whether exports/<output_name> certainly holds something other than the
    dataset ``record``, from stat only: a link or a file there, or a
    folder whose file names, file count or total size differ. The export job
    would refuse it only after the preflight and a full hash. A folder that
    may hold the same contents is left to the job, which hashes both and
    reuses a match; so is a source that cannot be listed here."""
    final = settings.nas_root / "exports" / output_name
    if not final.exists() and not final.is_symlink():
        return False
    if final.is_symlink() or not final.is_dir():
        return True
    try:
        source = safe_dataset_root(
            settings.nas_root, record["storage_area"], record["relative_path"]
        )
        source_files: list[str] = []
        source_count, source_bytes, _ = dataset_tree_summary(
            source, file_paths=source_files
        )
    except (CurationTransformError, ContentIntegrityError, OSError):
        return False
    try:
        existing_files: list[str] = []
        existing_count, existing_bytes, _ = dataset_tree_summary(
            final, file_paths=existing_files
        )
    except ContentIntegrityError:
        # A link or special file inside: the job cannot reuse it either.
        return True
    return (existing_count, existing_bytes, sorted(existing_files)) != (
        source_count,
        source_bytes,
        sorted(source_files),
    )


def export_to_nas(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
) -> dict[str, Any]:
    progress = delivery_progress(
        database,
        job_id=job_id,
        worker_id=worker_id,
        output_name=payload["output_name"],
        plan=NAS_EXPORT_PLAN,
    )
    _emit_progress(
        progress,
        stage="preparing",
        completed=0,
        total=0,
        unit="items",
        current_item="내보낼 데이터셋 확인",
    )
    record, source, source_manifest = gated_source(
        database,
        settings,
        payload,
        on_bytes=hash_progress(progress, "원본 전체 내용 확인"),
    )
    exports = real_directory(settings.nas_root / "exports")
    final = exports / payload["output_name"]
    if final.exists():
        if (
            final.is_symlink()
            or not final.is_dir()
            or validation_content_manifest(final) != source_manifest
        ):
            raise OutputNameExistsError("NAS export name already exists")
        _emit_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="기존 NAS 내보내기 확인",
        )
        return _delivery_result(
            "nas",
            record,
            source_manifest,
            output_name=payload["output_name"],
            reused=True,
        )
    incoming = exports / f".incoming-{job_id}-{uuid.uuid4().hex}"
    _emit_progress(
        progress,
        stage="copy",
        completed=0,
        total=source_manifest["file_count"],
        unit="files",
        current_item="NAS로 파일 복사",
    )
    try:
        _copytree_with_progress(
            source,
            incoming,
            total_files=source_manifest["file_count"],
            on_progress=progress,
        )
        _emit_progress(
            progress,
            stage="verify",
            completed=0,
            total=0,
            unit="files",
            current_item="복사본 무결성 확인",
        )
        if (
            validation_content_manifest(
                incoming, on_bytes=hash_progress(progress, "복사본 무결성 확인")
            )
            != source_manifest
        ):
            raise CurationTransformError("NAS export copy verification failed")
        database.assert_job_lease(job_id, worker_id=worker_id)
        _require_current_gate(database, record, source_manifest)
        _emit_progress(
            progress,
            stage="publish",
            completed=0,
            total=1,
            unit="items",
            current_item="NAS 내보내기 공개",
        )
        database.begin_job_finalization(job_id, worker_id=worker_id)
        incoming.rename(final)
        _emit_progress(
            progress,
            stage="publish",
            completed=1,
            total=1,
            unit="items",
            current_item="NAS 내보내기 공개 완료",
        )
    finally:
        shutil.rmtree(incoming, ignore_errors=True)
    result = _delivery_result(
        "nas", record, source_manifest, output_name=payload["output_name"], reused=False
    )
    _write_delivery_manifest(settings, job_id, result)
    _emit_progress(
        progress,
        stage="complete",
        completed=1,
        total=1,
        unit="items",
        current_item="NAS 내보내기 완료",
    )
    return result


def upload_to_huggingface(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
) -> dict[str, Any]:
    progress = delivery_progress(
        database,
        job_id=job_id,
        worker_id=worker_id,
        output_name=payload["repo_name"],
        plan=HF_UPLOAD_PLAN,
    )
    _emit_progress(
        progress,
        stage="preparing",
        completed=0,
        total=0,
        unit="items",
        current_item="업로드할 데이터셋 확인",
    )
    if not settings.hf_write_token:
        raise DeliveryNotConfiguredError("Hugging Face write access is not configured")
    from huggingface_hub import HfApi
    from huggingface_hub.errors import HfHubHTTPError

    repo_id = f"{HF_NAMESPACE}/{validate_dataset_name(payload['repo_name'])}"
    api = HfApi(token=settings.hf_write_token)
    # A missing token or a taken name fails now, before the dataset is
    # hashed, copied and hashed again.
    if dataset_repo_exists(
        payload["repo_name"], token=settings.hf_write_token, api=api
    ):
        raise DeliveryDestinationExistsError(
            f"Hugging Face repository {repo_id} already exists"
        )
    record, source, source_manifest = gated_source(
        database,
        settings,
        payload,
        on_bytes=hash_progress(progress, "원본 전체 내용 확인"),
    )
    staging_parent = settings.staging_root / "hf-uploads"
    staging_parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f"{job_id}-", dir=staging_parent))
    external_phase: str | None = None
    reservation = None
    try:
        reservation = reserve_staging_space(
            settings,
            path=staging,
            required_bytes=int(source_manifest.get("total_bytes") or 0),
        )
        upload_root = staging / payload["repo_name"]
        _copytree_with_progress(
            source,
            upload_root,
            total_files=source_manifest["file_count"],
            on_progress=progress,
        )
        _emit_progress(
            progress,
            stage="verify",
            completed=0,
            total=0,
            unit="files",
            current_item="업로드 준비본 무결성 확인",
        )
        if (
            validation_content_manifest(
                upload_root,
                on_bytes=hash_progress(progress, "업로드 준비본 무결성 확인"),
            )
            != source_manifest
        ):
            raise CurationTransformError(
                "Hugging Face staging copy verification failed"
            )
        readme = upload_root / "README.md"
        existing = readme.read_text(encoding="utf-8") if readme.is_file() else ""
        readme.write_text(
            existing.rstrip()
            + "\n\n## DatasetUI lineage\n\n"
            + f"- Source fingerprint: `{record['fingerprint']}`\n"
            + "- Export gate: passed\n",
            encoding="utf-8",
        )
        upload_manifest = validation_content_manifest(upload_root)
        version_tag = _dataset_version_tag(upload_root)
        database.assert_job_lease(job_id, worker_id=worker_id)
        _require_current_gate(database, record, source_manifest)
        _emit_progress(
            progress,
            stage="register",
            completed=0,
            total=0,
            unit="items",
            current_item=f"{repo_id} 저장소 생성",
        )
        # External publication cannot be rolled back safely after this point.
        database.begin_job_finalization(job_id, worker_id=worker_id)
        external_phase = "repository creation"
        try:
            api.create_repo(
                repo_id=repo_id,
                repo_type="dataset",
                private=payload["visibility"] == "private",
                exist_ok=False,
                token=settings.hf_write_token,
            )
        except HfHubHTTPError as exc:
            status = _http_status(exc)
            if not _refused(status):
                raise
            # Hugging Face answered with a refusal: nothing was created, so
            # the outcome is certain.
            external_phase = None
            if status == 409:
                raise DeliveryDestinationExistsError(
                    f"Hugging Face repository {repo_id} already exists"
                ) from exc
            raise DeliveryRejectedError(
                f"Hugging Face refused to create repository {repo_id} "
                f"(HTTP {status}); nothing was created"
            ) from exc
        external_phase = "upload"
        _emit_progress(
            progress,
            stage="upload",
            completed=0,
            total=0,
            unit="bytes",
            current_item=f"{repo_id} 업로드",
        )
        try:
            commit = api.upload_folder(
                repo_id=repo_id,
                repo_type="dataset",
                folder_path=upload_root,
                commit_message="Publish verified DatasetUI export",
                token=settings.hf_write_token,
            )
        except HfHubHTTPError as exc:
            status = _http_status(exc)
            if not _refused(status):
                raise
            # upload_folder makes one commit, its last request: a refusal of
            # any of its requests means that commit was not made.
            external_phase = None
            raise DeliveryRejectedError(
                f"Hugging Face refused the upload to repository {repo_id} "
                f"(HTTP {status}); the repository this job created holds none "
                "of the dataset files"
            ) from exc
        external_phase = "version tag"
        _emit_progress(
            progress,
            stage="register",
            completed=0,
            total=0,
            unit="items",
            current_item=f"{repo_id} {version_tag} 태그 생성",
        )
        # LeRobot loads Hub datasets by their codebase_version tag. exist_ok keeps
        # a retried job from failing when the tag was already created.
        api.create_tag(
            repo_id=repo_id,
            tag=version_tag,
            revision=getattr(commit, "oid", None) or None,
            repo_type="dataset",
            exist_ok=True,
            token=settings.hf_write_token,
        )
        external_phase = None
        database.assert_job_lease(job_id, worker_id=worker_id)
        _emit_progress(
            progress,
            stage="verify",
            completed=0,
            total=0,
            unit="items",
            current_item="Hugging Face 업로드 결과 확인",
        )
        result = {
            "kind": "huggingface",
            "source_dataset_id": record["id"],
            "source_fingerprint": record["fingerprint"],
            "repo_id": repo_id,
            "visibility": payload["visibility"],
            "commit_url": str(getattr(commit, "commit_url", "")),
            "version_tag": version_tag,
            "source_content_manifest": source_manifest,
            "upload_content_manifest": upload_manifest,
        }
        _write_delivery_manifest(settings, job_id, result)
        _emit_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="Hugging Face 업로드 완료",
        )
        return result
    except Exception as exc:
        if external_phase is not None:
            raise HuggingFaceExternalOperationAmbiguousError(
                repo_id, external_phase, _uncertain_cause(exc)
            ) from None
        raise
    finally:
        release_staging_space(reservation)
        shutil.rmtree(staging, ignore_errors=True)


def copy_to_pc_with_key(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
) -> dict[str, Any]:
    progress = delivery_progress(
        database,
        job_id=job_id,
        worker_id=worker_id,
        output_name=payload["destination"],
        plan=pc_copy_plan(settings),
    )
    _emit_progress(
        progress,
        stage="preparing",
        completed=0,
        total=0,
        unit="items",
        current_item="전송할 데이터셋 확인",
    )
    target = {key: payload[key] for key in ("host", "port", "username", "destination")}
    check_pc_destination(
        settings=settings, password=None, on_progress=progress, **target
    )
    record, source, source_manifest = gated_source(
        database,
        settings,
        payload,
        on_bytes=hash_progress(progress, "원본 전체 내용 확인"),
    )
    return copy_verified_to_pc(
        expected_manifest=source_manifest,
        settings=settings,
        source=source,
        record=record,
        **target,
        password=None,
        expected_fingerprint=source_manifest["tree_sha256"],
        lease_check=lambda: database.assert_job_lease(job_id, worker_id=worker_id),
        finalize=lambda: database.begin_job_finalization(job_id, worker_id=worker_id),
        on_progress=progress,
    )


def copy_to_pc_with_password(
    *,
    database: Database,
    settings: Settings,
    dataset_id: str,
    profile_id: str,
    host: str,
    port: int,
    username: str,
    password: str,
    destination: str,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    database.get_profile(profile_id)
    record = database.get_dataset(dataset_id)
    payload = {
        "dataset_id": record["id"],
        "fingerprint": record["fingerprint"],
        "storage_area": record["storage_area"],
        "relative_path": record["relative_path"],
    }
    record, source, source_manifest = gated_source(database, settings, payload)
    return copy_verified_to_pc(
        expected_manifest=source_manifest,
        settings=settings,
        source=source,
        record=record,
        host=host,
        port=port,
        username=username,
        destination=destination,
        password=password,
        expected_fingerprint=source_manifest["tree_sha256"],
        lease_check=None,
        on_progress=on_progress,
    )


def copy_verified_to_pc(
    *,
    expected_manifest: dict[str, Any],
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """Send the dataset ``expected_manifest`` describes; the remote folder
    gets its name only when the bytes sent match that manifest.

    With DATASETUI_PC_COPY_DIRECT (default) the dataset's own files are sent
    and each byte is hashed as it is sent: the NAS is read once, with no
    staging copy, and a file that changes meanwhile fails the transfer before
    the folder is named. Off, a private copy is made and verified in
    staging and sent; with DATASETUI_PC_COPY_RECHECK_REUSE (default) the
    check after the transfer then reuses the digests taken when the copy was
    verified, for files whose path, device, inode, size, mtime and ctime are
    unchanged."""
    settings = kwargs["settings"]
    if getattr(settings, "pc_copy_direct", True):
        return _copy_to_pc(
            **{
                **kwargs,
                "on_progress": on_progress,
                "total_bytes": int(expected_manifest["total_bytes"]),
                "direct": True,
            }
        )
    reuse = getattr(settings, "pc_copy_recheck_reuse", True)
    staging_parent = settings.staging_root / "pc-copies"
    staging_parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix="verified-", dir=staging_parent
    ) as directory:
        reservation = reserve_staging_space(
            settings,
            path=Path(directory),
            required_bytes=int(expected_manifest.get("total_bytes") or 0),
        )
        try:
            source = Path(directory) / "dataset"
            _copytree_with_progress(
                kwargs["source"],
                source,
                total_files=expected_manifest["file_count"],
                on_progress=on_progress,
                stage="preparing",
            )
            _emit_progress(
                on_progress,
                stage="verify",
                completed=0,
                total=0,
                unit="files",
                current_item="전송 준비본 무결성 확인",
            )
            if (
                validation_content_manifest(
                    source,
                    reuse_file_digests=reuse,
                    on_bytes=hash_progress(on_progress, "전송 준비본 무결성 확인"),
                )
                != expected_manifest
            ):
                raise ExportGateRequiredError(
                    "PC staging copy differs from the validated dataset"
                )
            return _copy_to_pc(
                **{
                    **kwargs,
                    "source": source,
                    "on_progress": on_progress,
                    "total_bytes": int(expected_manifest["total_bytes"]),
                    "reuse_digests": reuse,
                }
            )
        finally:
            release_staging_space(reservation)


def _copy_to_pc(
    *,
    settings: Settings,
    source: Path,
    record: dict[str, Any],
    host: str,
    port: int,
    username: str,
    destination: str,
    password: str | None,
    expected_fingerprint: str,
    lease_check: Callable[[], None] | None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    finalize: Callable[[], None] | None = None,
    total_bytes: int = 0,
    reuse_digests: bool = False,
    direct: bool = False,
) -> dict[str, Any]:
    """Send ``source`` into a new hidden folder and rename it to
    ``destination`` once the bytes sent are known to match
    ``expected_fingerprint``: with ``direct``, from the digests taken while
    sending; otherwise by hashing ``source`` (a verified private copy) again."""
    _emit_progress(
        on_progress,
        stage="connect",
        completed=0,
        total=0,
        unit="items",
        current_item=f"{host}:{port} 연결",
    )
    client = _connect_pc(
        settings, host=host, port=port, username=username, password=password
    )
    sftp = client.open_sftp()
    incoming = ""
    try:
        home, final = _remote_destination(sftp, destination)
        _remote_mkdirs(sftp, posixpath.dirname(final))
        try:
            sftp.lstat(final)
        except FileNotFoundError:
            pass
        else:
            raise DeliveryDestinationExistsError("PC destination already exists")
        incoming = posixpath.join(home, f".datasetui-incoming-{uuid.uuid4().hex}")
        sftp.mkdir(incoming)
        digests: dict[str, tuple[int, str]] | None = {} if direct else None
        try:
            files, total = _sftp_tree(
                sftp,
                source,
                incoming,
                lease_check=lease_check,
                on_progress=on_progress,
                # The verified manifest's size: the copy is not hashed for it.
                total_bytes=total_bytes,
                digests=digests,
            )
        except ContentIntegrityError as exc:
            if not direct:
                raise
            # A dataset file changed or disappeared while it was sent.
            raise RecipeRevisionMismatchError(record["id"]) from exc
        if digests is not None:
            sent = TreeDigest()
            for name in sorted(digests):
                sent.add(name, *digests[name])
            verified = sent.manifest()["tree_sha256"]
        else:
            _emit_progress(
                on_progress,
                stage="verify",
                completed=0,
                total=total_bytes,
                unit="bytes",
                current_item="전송 원본 무결성 재확인",
            )
            verified = validation_content_manifest(
                source,
                reuse_file_digests=reuse_digests,
                on_bytes=hash_progress(on_progress, "전송 원본 무결성 재확인"),
            )["tree_sha256"]
        if verified != expected_fingerprint:
            raise RecipeRevisionMismatchError(record["id"])
        if lease_check is not None:
            lease_check()
        if finalize is not None:
            finalize()
        sftp.rename(incoming, final)
        incoming = ""
        _emit_progress(
            on_progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="사용자 PC 복사 완료",
        )
        return {"ok": True, "files": files, "bytes": total, "destination": destination}
    finally:
        if incoming:
            _remote_remove_tree(sftp, incoming)
        sftp.close()
        client.close()


def _sftp_tree(
    sftp: Any,
    source: Path,
    target: str,
    *,
    lease_check: Callable[[], None] | None = None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    total_bytes: int = 0,
    digests: dict[str, tuple[int, str]] | None = None,
) -> tuple[int, int]:
    """Send every file under ``source``. ``digests`` (when given) receives
    each file's path relative to ``source`` -> (size, sha256) of the bytes
    sent: each file is read once, hashed as it is sent, and progress follows
    the bytes within a file too."""
    files = 0
    total = 0
    for current, directories, names in os.walk(source, followlinks=False):
        if lease_check is not None:
            lease_check()
        current_path = Path(current)
        relative = current_path.relative_to(source).as_posix()
        remote = target if relative == "." else posixpath.join(target, relative)
        directories.sort()  # folders are walked by name, as their files
        for directory in directories:
            local = current_path / directory
            if local.is_symlink():
                raise CurationTransformError("Dataset contains a symlink")
            sftp.mkdir(posixpath.join(remote, directory))
        for name in sorted(names):
            local = current_path / name
            try:
                metadata = local.lstat()
            except FileNotFoundError as exc:
                raise ContentIntegrityError("dataset file is unavailable") from exc
            if not stat.S_ISREG(metadata.st_mode):
                raise CurationTransformError("Dataset contains an unsafe file")
            if digests is None:
                sftp.put(str(local), posixpath.join(remote, name))
                size = metadata.st_size
            else:
                size, digest = _put_hashed(
                    sftp,
                    local,
                    posixpath.join(remote, name),
                    on_bytes=_within_file(on_progress, name, total, total_bytes),
                )
                digests[name if relative == "." else f"{relative}/{name}"] = (
                    size,
                    digest,
                )
            if lease_check is not None:
                lease_check()
            files += 1
            total += size
            if on_progress is not None:
                on_progress(
                    {
                        "stage": "copy",
                        "completed": total,
                        "total": total_bytes,
                        "unit": "bytes",
                        "current_item": name,
                    }
                )
    return files, total


# Bytes read from the dataset per request while it is sent (paramiko asks for
# 32 KiB at a time), and how many bytes of one file pass between reports.
_SEND_READ_BYTES = 8 * 1024 * 1024
_SEND_REPORT_BYTES = 8 * 1024 * 1024


class _HashingReader:
    """The file object sftp.putfo reads: every byte it hands over is hashed."""

    def __init__(self, handle: Any) -> None:
        self._handle = handle
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, size: int = -1) -> bytes:
        block = self._handle.read(size)
        self.digest.update(block)
        self.size += len(block)
        return block


def _put_hashed(
    sftp: Any,
    local: Path,
    remote: str,
    *,
    on_bytes: Callable[[int, int], None] | None = None,
) -> tuple[int, str]:
    """Send one file and return the size and sha256 of the bytes sent. The
    file must keep its device, inode, size, mtime and ctime while it is read
    (ContentIntegrityError otherwise)."""
    try:
        descriptor = os.open(local, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except OSError as exc:
        raise ContentIntegrityError("dataset file is unavailable") from exc
    with os.fdopen(descriptor, "rb", buffering=_SEND_READ_BYTES) as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise CurationTransformError("Dataset contains an unsafe file")
        reader = _HashingReader(handle)
        sftp.putfo(reader, remote, file_size=before.st_size, callback=on_bytes)
        after = os.fstat(handle.fileno())
    if not _unchanged(before, after, reader.size):
        raise ContentIntegrityError("dataset file changed during transfer")
    return reader.size, reader.digest.hexdigest()


def _within_file(
    on_progress: Callable[[dict[str, Any]], None] | None,
    name: str,
    sent_before: int,
    total_bytes: int,
) -> Callable[[int, int], None] | None:
    """putfo's callback: the bytes of the current file sent so far, reported
    with the files before it every few megabytes."""
    if on_progress is None:
        return None
    reported = 0

    def sent(done: int, _size: int) -> None:
        nonlocal reported
        if done - reported < _SEND_REPORT_BYTES:
            return
        reported = done
        on_progress(
            {
                "stage": "copy",
                "completed": sent_before + done,
                "total": total_bytes,
                "unit": "bytes",
                "current_item": name,
            }
        )

    return sent


def _connect_pc(
    settings: Settings, *, host: str, port: int, username: str, password: str | None
) -> Any:
    """An SSH client connected to the PC: known host keys only, the server's
    key or the given password, never an agent or the user's own keys."""
    import paramiko

    known_hosts = settings.ssh_known_hosts_path
    if known_hosts.is_symlink() or not known_hosts.is_file():
        raise CurationTransformError("SSH known-hosts verification is not configured")
    client = paramiko.SSHClient()
    client.load_host_keys(str(known_hosts))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    connect: dict[str, Any] = {
        "hostname": host,
        "port": port,
        "username": username,
        "timeout": 15,
        "banner_timeout": 15,
        "auth_timeout": 15,
        "allow_agent": False,
        "look_for_keys": False,
    }
    if password is None:
        key = settings.ssh_private_key_path
        if key.is_symlink() or not key.is_file():
            raise CurationTransformError("SSH key authentication is not configured")
        connect["key_filename"] = str(key)
    else:
        connect["password"] = password
    client.connect(**connect)
    return client


def _remote_destination(sftp: Any, destination: str) -> tuple[str, str]:
    """The remote home folder and the absolute path of ``destination``
    ("~/<relative path>", checked by the request)."""
    home = sftp.normalize(".")
    return home, posixpath.join(home, destination[2:])


def check_pc_destination(
    *,
    settings: Settings,
    host: str,
    port: int,
    username: str,
    password: str | None,
    destination: str,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    """Refuse a PC destination that already exists, or whose existing parent
    folders are links or files, before the dataset is hashed: the
    transfer would refuse it only after that. Creates nothing; the transfer
    checks again before it creates anything."""
    _emit_progress(
        on_progress,
        stage="preparing",
        completed=0,
        total=0,
        unit="items",
        current_item=f"{host}:{port} 대상 폴더 확인",
    )
    client = _connect_pc(
        settings, host=host, port=port, username=username, password=password
    )
    try:
        sftp = client.open_sftp()
        try:
            _, final = _remote_destination(sftp, destination)
            _remote_mkdirs(sftp, posixpath.dirname(final), create=False)
            try:
                sftp.lstat(final)
            except FileNotFoundError:
                return
            raise DeliveryDestinationExistsError("PC destination already exists")
        finally:
            sftp.close()
    finally:
        client.close()


def _copytree_with_progress(
    source: Path,
    destination: Path,
    *,
    total_files: int,
    on_progress: Callable[[dict[str, Any]], None] | None,
    stage: str = "copy",
) -> None:
    completed = 0
    _emit_progress(
        on_progress,
        stage=stage,
        completed=0,
        total=total_files,
        unit="files",
        current_item="파일 복사 시작",
    )

    def copy_file(source_file: str, destination_file: str) -> str:
        nonlocal completed
        copied = shutil.copy2(source_file, destination_file)
        completed += 1
        try:
            _emit_progress(
                on_progress,
                stage=stage,
                completed=completed,
                total=total_files,
                unit="files",
                current_item=Path(source_file).name,
            )
        except OSError as exc:
            raise _ProgressCallbackFailure(exc) from exc
        return copied

    try:
        shutil.copytree(source, destination, copy_function=copy_file)
    except _ProgressCallbackFailure as exc:
        raise exc.original from exc


class _ProgressCallbackFailure(Exception):
    def __init__(self, original: OSError):
        super().__init__(str(original))
        self.original = original


def _emit_progress(
    callback: Callable[[dict[str, Any]], None] | None,
    *,
    stage: str,
    completed: int,
    total: int,
    unit: str,
    current_item: str,
) -> None:
    if callback is not None:
        callback(
            {
                "stage": stage,
                "completed": completed,
                "total": total,
                "unit": unit,
                "current_item": current_item,
                "_force": completed >= total if total > 0 else False,
            }
        )


def _remote_mkdirs(sftp: Any, path: str, *, create: bool = True) -> None:
    """Make every missing folder of ``path``; an existing one must be a real
    folder. With ``create`` false, only check up to the first missing one."""
    current = "/"
    for part in path.strip("/").split("/"):
        current = posixpath.join(current, part)
        try:
            metadata = sftp.lstat(current)
            if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISDIR(metadata.st_mode):
                raise CurationTransformError("PC destination path is unsafe")
        except FileNotFoundError:
            if not create:
                return
            sftp.mkdir(current)


def _remote_remove_tree(sftp: Any, path: str) -> None:
    try:
        for item in sftp.listdir_attr(path):
            child = posixpath.join(path, item.filename)
            if stat.S_ISDIR(item.st_mode) and not stat.S_ISLNK(item.st_mode):
                _remote_remove_tree(sftp, child)
            else:
                sftp.remove(child)
        sftp.rmdir(path)
    except Exception:
        pass


def _delivery_result(
    kind: str,
    record: dict[str, Any],
    manifest: dict[str, Any],
    *,
    output_name: str,
    reused: bool,
) -> dict[str, Any]:
    return {
        "kind": kind,
        "source_dataset_id": record["id"],
        "source_fingerprint": record["fingerprint"],
        "output_name": output_name,
        "manifest_sha256": manifest["tree_sha256"],
        "file_count": manifest["file_count"],
        "total_bytes": manifest["total_bytes"],
        "reused": reused,
    }


def _write_delivery_manifest(
    settings: Settings, job_id: str, result: dict[str, Any]
) -> None:
    root = real_directory(settings.nas_root / "manifests") / "delivery"
    root.mkdir(parents=True, exist_ok=True)
    write_json_atomic(root / f"{job_id}.json", {"schema_version": 1, **result})
