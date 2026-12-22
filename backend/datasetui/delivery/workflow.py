"""Content-bound CPU checks followed by existing IO delivery jobs."""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from datasetui.config import Settings
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.queueing import QueueDispatcher

LOG = logging.getLogger(__name__)


DELIVERY_KINDS = {
    "datasets.export_nas",
    "datasets.upload_hf",
    "datasets.copy_pc_key",
    "datasets.copy_pc_password",
}


def dispatch_registered_job(
    database: Database, dispatcher: QueueDispatcher, settings: Settings, job: dict
) -> dict:
    if job["status"] != "queued" or job.get("wait_reason"):
        return job
    timeout = None
    if job["kind"] == "datasets.validate":
        timeout = (
            settings.export_gate_timeout_seconds
            if job["payload"].get("mode") == "export_gate"
            else settings.validation_timeout_seconds
        )
    if job["kind"] == "datasets.delivery_preflight":
        # Without a reusable record it runs a whole export gate.
        timeout = settings.export_gate_timeout_seconds
    if job["kind"] == "datasets.merge":
        timeout = settings.merge_timeout_seconds
    if job["kind"] == "datasets.convert_v21":
        timeout = settings.conversion_timeout_seconds
    if job["kind"] == "curation.materialize":
        snapshot = database.get_curation_snapshot(job["payload"]["snapshot_id"])
        # Without trim/relative/annotations a curation still hashes and copies
        # the whole source; it must not fall back to the 900 s CPU default.
        values = [settings.curation_timeout_seconds]
        if snapshot["relative_action"].get("enabled"):
            values.append(settings.relative_timeout_seconds)
        if snapshot["trim_config"].get("enabled") or snapshot.get("include_annotations"):
            # Annotation runs on v2 sources (or with codec conversion) re-encode
            # every frame like a trim; give them the same budget.
            values.append(settings.trim_timeout_seconds)
        timeout = max(values)
    rq_id = job["rq_job_id"] or database.rq_job_id_for(job["id"])
    if job["rq_job_id"] is None:
        database.mark_enqueued(job["id"], rq_id)
    try:
        dispatcher.enqueue(
            job_id=job["id"],
            queue_name=job["queue_name"],
            rq_job_id=rq_id,
            **({"job_timeout": timeout} if timeout else {}),
        )
    except Exception:
        database.record_dispatch_error(job["id"], "Unable to dispatch job")
        raise
    return database.clear_dispatch_error(job["id"])


def create_delivery_workflow(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    *,
    kind: str,
    profile_id: str,
    payload: dict,
    idempotency_key: str,
    password: str | None = None,
):
    from datasetui.credential_store import credential_store

    job, created = database.create_delivery_with_validation(
        kind=kind,
        profile_id=profile_id,
        payload=payload,
        idempotency_key=idempotency_key,
    )
    if job["status"] != "queued":
        return job, created
    if kind == "datasets.copy_pc_password":
        try:
            if password is None:
                raise ValueError("password is required for queued PC transfer")
            credential_store(settings).put(job["id"], password)
            database.release_delivery_credential_wait(job["id"])
        except Exception:
            database.fail_waiting_job(
                job["id"],
                "credential_unavailable",
                "임시 비밀번호를 보관하지 못했습니다. 저장소 설정을 확인한 뒤 다시 요청하세요.",
            )
            raise
    check = database.get_job(job["validation_job_id"])
    if check["status"] == "queued":
        dispatch_registered_job(database, dispatcher, settings, check)
    reconcile_deliveries(database, dispatcher, settings)
    return database.get_job(job["id"]), created


def reconcile_deliveries(
    database: Database, dispatcher: QueueDispatcher, settings: Settings
) -> None:
    # Looks at every waiting delivery, not only the jobs a list page shows. Runs
    # after a request, after a job ends and every few seconds; running it twice
    # changes nothing.
    password_jobs = database.queued_password_deliveries()
    for row in password_jobs:
        # Allow the API to complete the two-phase memory reservation.
        age = (
            datetime.now(timezone.utc) - datetime.fromisoformat(row["created_at"])
        ).total_seconds()
        if row["validation_ready"] == -1 and age < 15:
            continue
        try:
            from datasetui.credential_store import credential_store

            present = credential_store(settings).exists(row["id"])
        except Exception:
            present = False
        if not present:
            database.fail_waiting_job(
                row["id"],
                "credential_unavailable",
                "임시 비밀번호가 만료되거나 소실되었습니다. 다시 입력해 새 작업을 요청하세요.",
            )
        elif row["validation_ready"] == -1:
            database.release_delivery_credential_wait(row["id"])
    waiting = database.deliveries_waiting_for_validation()
    for row in waiting:
        try:
            check = database.get_job(row["validation_job_id"])
            if check["status"] == "succeeded":
                if check["result"] and check["result"].get("passed") is True:
                    database.release_delivery_validation(row["id"])
                    dispatch_registered_job(
                        database, dispatcher, settings, database.get_job(row["id"])
                    )
                else:
                    database.fail_waiting_job(
                        row["id"],
                        "delivery_validation_failed",
                        "선행 전체 검사를 통과하지 못해 전달하지 않았습니다.",
                    )
            elif check["status"] in {"failed", "cancelled", "interrupted"}:
                database.fail_waiting_job(
                    row["id"],
                    "delivery_validation_failed",
                    "선행 검사가 실패하거나 취소되어 전달하지 않았습니다.",
                )
            elif check["status"] == "queued":
                dispatch_registered_job(database, dispatcher, settings, check)
        except Exception:
            LOG.warning("delivery reconciliation delayed for %s", row["id"])
    terminal, orphan_checks, crashed_purges = database.sweep_ended_delivery_jobs()
    for row in crashed_purges:
        database.mark_dataset_trash_recovery_required(row["dataset_id"])
    for row in orphan_checks:
        try:
            check = database.get_job(row["id"])
            cancelled = database.request_job_cancellation(
                check["id"], profile_id=check["profile_id"]
            )
        except Exception:
            # It may have finished after the orphan snapshot. Do not turn a
            # successfully cancelled parent into an API failure.
            LOG.warning("orphan check cancellation delayed for %s", row["id"])
            continue
        if cancelled["status"] == "cancelled" and cancelled["rq_job_id"]:
            try:
                dispatcher.remove_pending(
                    rq_job_id=cancelled["rq_job_id"], queue_name=cancelled["queue_name"]
                )
            except Exception:
                LOG.warning("cancelled check removal delayed for %s", check["id"])
    if terminal and settings.credential_redis_url:
        from datasetui.credential_store import credential_store

        for row in terminal:
            try:
                credential_store(settings).delete(row["id"])
            except Exception:
                LOG.warning("credential cleanup delayed for job %s", row["id"])


def recover_workflows(
    database: Database, dispatcher: QueueDispatcher, settings: Settings
) -> None:
    """Requeue jobs whose worker is gone, send jobs the queue refused before, and
    move waiting deliveries on.

    The application runs this every few seconds; list requests only read."""
    for job_id in database.requeue_expired_jobs(max_attempts=settings.job_max_attempts):
        try:
            dispatch_registered_job(
                database, dispatcher, settings, database.get_job(job_id)
            )
        except Exception:
            LOG.warning("expired job redispatch delayed for %s", job_id)
    # Retry accepted requests whose initial queue dispatch was unavailable.
    pending = database.jobs_awaiting_dispatch_retry()
    for row in pending:
        try:
            dispatch_registered_job(
                database, dispatcher, settings, database.get_job(row["id"])
            )
        except Exception:
            LOG.warning("job dispatch delayed for %s", row["id"])
    reconcile_deliveries(database, dispatcher, settings)


def run_delivery_preflight(
    database: Database, settings: Settings, payload: dict, job_id: str, worker_id: str
) -> dict:
    from datasetui.delivery.transfer import ExportGateRequiredError, gated_source
    from datasetui.job_progress import JobProgressReporter
    from datasetui.validation.run import validate_registered_dataset

    progress = JobProgressReporter(database, job_id=job_id, worker_id=worker_id)
    progress(
        {
            "stage": "export_gate",
            "completed": 0,
            "total": 0,
            "unit": "files",
            "current_item": "현재 데이터 내용과 검사 기록 확인",
            "_force": True,
        }
    )
    try:
        _record, _root, manifest = gated_source(
            database, settings, payload, exclude_job_id=job_id
        )
    except (ExportGateRequiredError, RecipeRevisionMismatchError):

        def report(value):
            database.assert_job_lease(job_id, worker_id=worker_id)
            database.update_validation_progress(
                job_id, worker_id=worker_id, progress=value
            )
            progress({**value, "stage": "validate", "unit": "episodes"})

        return validate_registered_dataset(
            database=database, settings=settings, payload=payload, on_progress=report
        )
    database.assert_job_lease(job_id, worker_id=worker_id)
    result = database.export_gate_result(
        dataset_id=payload["dataset_id"],
        dataset_fingerprint=payload["fingerprint"],
        exclude_job_id=job_id,
    )
    return {**result, "content_manifest": manifest, "reused": True}
