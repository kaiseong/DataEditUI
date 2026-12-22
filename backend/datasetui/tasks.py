from __future__ import annotations

import logging
import os
import re
import socket
import threading
import uuid
from contextlib import contextmanager
from collections.abc import Iterator

from datasetui.config import Settings
from datasetui.database import (
    Database,
    DatasetTrashConflictError,
    JobLeaseLostError,
    RecipeRevisionMismatchError,
)
from datasetui.datasets import DatasetRootUnavailableError
from datasetui.hf_errors import (
    HuggingFaceDatasetNotFoundError,
    HuggingFaceImportConflictError,
    HuggingFaceImportTooLargeError,
    HuggingFaceImportValidationError,
    HuggingFaceRevisionNotFoundError,
    HuggingFaceUnavailableError,
)
from datasetui.job_cancellation import JobCancellationRequested, cancellation_monitor
from datasetui.job_progress import JobProgressReporter
from datasetui.jobs import run_registered_job
from datasetui.transform_errors import CurationTransformError


logger = logging.getLogger("datasetui.worker")
# Wait before retrying a heartbeat whose database write failed.
HEARTBEAT_RETRY_SECONDS = 5.0


def _show_package_logs() -> None:
    """Print this package's INFO and higher records when nothing else does.

    The `rq worker` command gives only rq's own loggers a handler, so the
    package's INFO records (segmentation disk usage, preview sizes, acknowledged
    cancellations) are dropped and its warnings printed without level or time.
    A process that configured logging itself (the adaptive pool) keeps its own."""
    package = logging.getLogger("datasetui")
    if package.hasHandlers():
        return
    handler = logging.StreamHandler()
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )
    package.addHandler(handler)
    package.setLevel(logging.INFO)


def run_job(job_id: str) -> dict[str, object]:
    """RQ entrypoint. Redis carries only the opaque job ID."""

    _show_package_logs()
    settings = Settings.from_env()
    database = Database(settings.database_path)
    database.initialize()
    worker_id = f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex}"
    job = database.claim_job(
        job_id,
        worker_id=worker_id,
        lease_seconds=settings.job_lease_seconds,
    )
    if job is None:
        current = database.get_job(job_id)
        return {"job_id": job_id, "status": current["status"], "claimed": False}

    try:
        with _heartbeat_lease(
            database,
            job_id=job_id,
            worker_id=worker_id,
            lease_seconds=settings.job_lease_seconds,
            heartbeat_seconds=settings.job_heartbeat_seconds,
        ), cancellation_monitor(
            database,
            job_id=job_id,
            worker_id=worker_id,
        ):
            progress = JobProgressReporter(
                database,
                job_id=job_id,
                worker_id=worker_id,
                output_name=_job_output_name(job),
            )
            progress(
                {
                    "stage": "preparing",
                    "completed": 0,
                    "total": 0,
                    "unit": "items",
                    "current_item": "작업자가 처리를 시작했습니다",
                    "_force": True,
                }
            )
            if job["kind"] in {
                "hf.import",
                "datasets.scan",
                "datasets.validate",
                "curation.materialize",
                "datasets.merge",
                "datasets.convert_v21",
                "datasets.export_nas",
                "datasets.upload_hf",
                "datasets.copy_pc_key",
                "datasets.copy_pc_password",
                "datasets.delivery_preflight",
                "hf.delete",
                "datasets.empty_trash",
                "segmentation.preview",
                "segmentation.sample",
                "segmentation.batch_prepare",
                "segmentation.export",
                "segmentation.batch_export",
                "robot_body.calibrate",
                "keep_model.train",
            }:
                result = run_registered_job(
                    job["kind"],
                    job["payload"],
                    job_id=job_id,
                    worker_id=worker_id,
                )
            else:
                result = run_registered_job(job["kind"], job["payload"])
            database.assert_job_lease(job_id, worker_id=worker_id)
            progress(
                {
                    "stage": "complete",
                    "completed": 1,
                    "total": 1,
                    "unit": "items",
                    "current_item": "작업 완료",
                    "_force": True,
                }
            )
            finished = database.succeed_job(job_id, result, worker_id=worker_id)
    except JobCancellationRequested:
        logger.info("job %s cancellation acknowledged", job_id)
        finished = _complete_cancellation(database, job_id, worker_id=worker_id)
        return {"job_id": job_id, "status": finished["status"], "claimed": True}
    except Exception as exc:
        if job["kind"] == "datasets.copy_pc_password":
            # SSH/network exception text can include credentials. Neither our
            # logs nor RQ's persisted failure traceback may receive it.
            logger.warning("password transfer job %s failed", job_id)
        else:
            logger.exception("job %s failed", job_id)
        error_code, public_message = _public_failure(exc)
        try:
            database.fail_job(
                job_id,
                error_code,
                public_message,
                worker_id=worker_id,
            )
        except JobCancellationRequested:
            finished = _complete_cancellation(database, job_id, worker_id=worker_id)
            return {
                "job_id": job_id,
                "status": finished["status"],
                "claimed": True,
            }
        except JobLeaseLostError:
            logger.warning("job %s lost its lease before failure was recorded", job_id)
        if job["kind"] == "datasets.copy_pc_password":
            raise RuntimeError(public_message) from None
        raise
    finally:
        from datasetui.delivery.workflow import reconcile_deliveries
        from datasetui.queueing import RQDispatcher

        try:
            dispatcher = RQDispatcher(
                settings.redis_url,
                settings.job_timeout_seconds,
                settings.io_job_timeout_seconds,
            )
            reconcile_deliveries(database, dispatcher, settings)
        except Exception:
            logger.warning("workflow follow-up delayed for job %s", job_id)

    return {"job_id": job_id, "status": finished["status"], "claimed": True}


def _complete_cancellation(
    database: Database, job_id: str, *, worker_id: str
) -> dict[str, object]:
    try:
        return database.complete_job_cancellation(job_id, worker_id=worker_id)
    except JobLeaseLostError:
        logger.warning("job %s lost its lease before cancellation was recorded", job_id)
        return database.get_job(job_id)


def _job_output_name(job: dict[str, object]) -> str:
    payload = job.get("payload")
    if not isinstance(payload, dict):
        return ""
    for key in ("output_name", "repo_name", "dataset_name"):
        value = payload.get(key)
        if isinstance(value, str):
            return value
    return ""


@contextmanager
def _heartbeat_lease(
    database: Database,
    *,
    job_id: str,
    worker_id: str,
    lease_seconds: int,
    heartbeat_seconds: int,
) -> Iterator[None]:
    if lease_seconds < 3:
        raise ValueError("job lease must be at least three seconds")
    interval = max(1, min(heartbeat_seconds, lease_seconds // 3))
    stopped = threading.Event()
    lost = threading.Event()

    def heartbeat() -> None:
        delay: float = interval
        while not stopped.wait(delay):
            try:
                renewed = database.heartbeat_job(
                    job_id,
                    worker_id=worker_id,
                    lease_seconds=lease_seconds,
                )
            except Exception:
                # A busy or briefly unavailable database (lock wait over 5 s) is
                # not a lost lease: retry soon. Only the database can say the job
                # is no longer ours (False below), e.g. after the server requeued it.
                logger.warning(
                    "job %s heartbeat failed; retrying", job_id, exc_info=True
                )
                delay = min(interval, HEARTBEAT_RETRY_SECONDS)
                continue
            if not renewed:
                lost.set()
                return
            delay = interval

    thread = threading.Thread(
        target=heartbeat,
        name=f"datasetui-heartbeat-{job_id}",
        daemon=True,
    )
    thread.start()
    try:
        yield
        if lost.is_set():
            raise JobLeaseLostError(job_id)
    finally:
        stopped.set()
        thread.join(timeout=max(1, interval + 1))


def _is_cuda_out_of_memory(exc: BaseException) -> bool:
    """CUDA OOM, also when wrapped (e.g. while loading the SAM predictor).

    Matched by class name so processes without torch can still classify it.
    """
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if type(exc).__name__ == "OutOfMemoryError":
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def _public_failure(exc: Exception) -> tuple[str, str]:
    from datasetui.library_operations import LibraryOperationError
    from datasetui.credential_store import CredentialUnavailableError

    if isinstance(exc, LibraryOperationError):
        return exc.code, str(exc)
    from datasetui.staging_space import StagingSpaceError

    if isinstance(exc, StagingSpaceError):
        return "staging_space", str(exc)
    if isinstance(exc, CredentialUnavailableError):
        return (
            "credential_unavailable",
            "비밀번호가 만료되거나 임시 저장소에 연결할 수 없습니다. 다시 입력해 새 작업을 요청하세요.",
        )
    from datasetui.delivery.transfer import ExportGateRequiredError, HuggingFaceExternalOperationAmbiguousError

    if isinstance(exc, ExportGateRequiredError):
        return (
            "export_gate_required",
            "현재 파일 내용에 대한 내보내기 검사를 먼저 마쳐야 전달할 수 있습니다. 검증 화면에서 내보내기 검사를 실행한 뒤 다시 요청하세요.",
        )
    if isinstance(exc, HuggingFaceExternalOperationAmbiguousError):
        # DatasetUI's own sentence: the repository, the step and its cause (an
        # HTTP status or an exception class, never the library's text). Older
        # jobs may hold "External delivery outcome needs manual verification".
        return "external_outcome_uncertain", str(exc)
    from rq.timeouts import JobTimeoutException

    if isinstance(exc, JobTimeoutException):
        # RQ names the limit: "Task exceeded maximum timeout value (900 seconds)".
        limit = re.search(r"\((\d+) seconds\)", str(exc))
        return "job_timeout", "The job exceeded its execution time limit" + (
            f" ({limit.group(1)} seconds)" if limit else ""
        )

    if _is_cuda_out_of_memory(exc):
        return (
            "gpu_out_of_memory",
            "GPU 메모리가 부족해 중단했습니다(같은 GPU를 쓰는 다른 프로세스의 사용량도 포함). 잠시 뒤 다시 실행하세요.",
        )
    from datasetui.segmentation.engine import Sam3UnavailableError, Sam3InferenceError, Sam3PromptMatchError

    if isinstance(exc, Sam3PromptMatchError):
        return "segmentation_guidance", str(exc)
    from datasetui.segmentation.errors import SegmentationGuidanceError

    if isinstance(exc, SegmentationGuidanceError):
        return "segmentation_guidance", str(exc)
    if isinstance(exc, Sam3UnavailableError):
        return (
            "segmentation_unavailable",
            "SAM 3.1 모델을 쓸 수 없습니다. 관리자에게 가중치 파일·SHA256과 GPU 작업자(CUDA) 설정 확인을 요청하세요.",
        )
    if isinstance(exc, Sam3InferenceError):
        return (
            "segmentation_failed",
            "SAM 3.1이 모든 프레임의 올바른 마스크를 만들지 못해 중단했습니다. 입력 범위를 확인한 뒤 다시 실행하고, 반복되면 관리자에게 작업 ID를 알려 주세요.",
        )
    from datasetui.keep_model.errors import KeepModelError

    if isinstance(exc, KeepModelError):
        return "keep_model_failed", str(exc)
    if isinstance(exc, DatasetRootUnavailableError):
        return "storage_unavailable", "데이터셋 저장소를 읽을 수 없습니다. 관리자에게 공유 저장소 연결 확인을 요청하세요."
    if isinstance(exc, DatasetTrashConflictError):
        # A library scan waits for every trash move or restore to finish.
        return (
            "trash_operation_in_progress",
            "다른 데이터셋을 휴지통으로 옮기거나 복구하는 중이라 마치지 못했습니다. 잠시 후 다시 실행하세요.",
        )
    if isinstance(exc, HuggingFaceImportTooLargeError):
        return "hf_import_too_large", "데이터셋이 가져오기 용량 제한을 넘습니다. 관리자에게 제한 조정을 요청하세요."
    if isinstance(
        exc,
        (HuggingFaceDatasetNotFoundError, HuggingFaceRevisionNotFoundError),
    ):
        return "hf_source_not_found", "선택한 Hugging Face 데이터셋이나 revision을 찾을 수 없습니다. revision 목록을 새로 확인한 뒤 다시 가져오세요."
    if isinstance(exc, HuggingFaceUnavailableError):
        return "hf_unavailable", "Hugging Face에 연결할 수 없습니다. 잠시 후 다시 실행하세요."
    if isinstance(exc, HuggingFaceImportConflictError):
        return "hf_revision_conflict", "같은 revision으로 이미 저장된 내용이 받은 내용과 달라 안전하게 중단했습니다. 관리자에게 작업 ID를 알려 주세요."
    if isinstance(exc, HuggingFaceImportValidationError):
        return "hf_validation_failed", "내려받은 데이터셋이 LeRobot 데이터셋 구조 확인을 통과하지 못했습니다. Hugging Face의 파일을 확인하세요."
    if isinstance(exc, JobLeaseLostError):
        # Stored only when this run is recorded as failed (fail_job): a job the
        # server requeued meanwhile keeps the reaper's own retry sentence
        # (database/jobs.py requeue_expired_jobs), and this one is not retried.
        return (
            "worker_lost",
            "작업자와의 연결이 끊겨 이 실행을 실패로 끝냈습니다. "
            "자동으로 다시 시도하지 않으니 다시 실행하세요.",
        )
    from datasetui.segmentation.errors import SourceContentChangedError

    if isinstance(exc, SourceContentChangedError):
        # Hashed and different, not just unreadable: the work needs a new batch.
        return "source_content_changed", "원본 데이터셋의 파일 내용이 작업을 등록할 때와 다릅니다. 화면을 새로 고친 뒤 같은 범위로 새로 요청하세요."
    if isinstance(exc, RecipeRevisionMismatchError):
        return "source_revision_changed", "원본 데이터셋 revision이 바뀌어 안전하게 중단했습니다. 화면을 새로 고친 뒤 다시 요청하세요."
    if isinstance(exc, CurationTransformError):
        return exc.code, str(exc)
    return (
        "job_failed",
        "예상하지 못한 오류로 작업을 완료하지 못했습니다. 다시 실행해도 반복되면 관리자에게 작업 ID를 알려 주세요.",
    )
