"""Job listing, creation, cancellation and events."""

from __future__ import annotations

import logging
import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Response, status

from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    JOB_NOT_FOUND,
    PROFILE_NOT_FOUND,
    QUEUE_UNAVAILABLE,
    trash_conflict_detail,
)
from datasetui.database import (
    DatasetTrashConflictError,
    IdempotencyConflictError,
    JobCancellationConflictError,
    JobNotFoundError,
    JobOwnershipError,
    ProfileNotFoundError,
)
from datasetui.database.jobs import utc_timestamp
from datasetui.delivery.workflow import reconcile_deliveries
from datasetui.job_results import summarize_result
from datasetui.jobs import queue_for_kind, validate_job_payload
from datasetui.models import (
    Job,
    JobAcknowledgeMany,
    JobCancel,
    JobCreate,
    JobEvent,
    JobStatus,
)
from datasetui.queueing import worker_queues

logger = logging.getLogger("datasetui.api")

# Same shape as JobCreate.kind.
KIND_PATTERN = re.compile(r"[a-z0-9][a-z0-9._-]{0,79}")
MAX_KIND_FILTERS = 40


def _attach_queue_ahead(database, dispatcher, jobs: list[dict[str, Any]]) -> None:
    """Name what each queued job waits behind: the job just ahead of it
    in its queue or, first in line, the job its worker is running."""
    waiting = [job for job in jobs if job.get("queue_position")]
    if not waiting:
        return
    ahead = dispatcher.ahead_of(waiting) if hasattr(dispatcher, "ahead_of") else {}
    first_queues = sorted(
        {
            queue
            for job in waiting
            if job["queue_position"] == 1
            for queue in worker_queues(job["queue_name"])
        }
    )
    by_rq, running = database.describe_jobs_ahead(
        sorted(set(ahead.values())), first_queues
    )
    for job in waiting:
        if job["queue_position"] == 1:
            job["queue_ahead"] = next(
                (
                    running[queue]
                    for queue in worker_queues(job["queue_name"])
                    if queue in running
                ),
                None,
            )
        else:
            job["queue_ahead"] = by_rq.get(ahead.get(job["id"], ""))


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    dispatcher = ctx.dispatcher
    settings = ctx.settings
    dispatch_job = ctx.dispatch_job

    @router.get("/jobs", response_model=list[Job])
    def list_jobs(
        profile_id: str | None = None,
        job_status: JobStatus | None = Query(default=None, alias="status"),
        # One kind, or several (repeat the parameter): jobs of any of them.
        kind: list[str] = Query(default=[], max_length=MAX_KIND_FILTERS),
        limit: int = Query(default=100, ge=1, le=200),
        active_only: bool = False,
        offset: int = Query(default=0, ge=0),
        result_detail: Literal["full", "summary"] = Query(default="full"),
        before: str | None = Query(default=None, min_length=1, max_length=80),
        needs_attention: bool = False,
        dataset_id: str | None = Query(default=None, min_length=1, max_length=80),
        q: str | None = Query(default=None, min_length=1, max_length=100),
        # Kinds whose screen label holds the search text ("병합" → datasets.merge).
        q_kind: list[str] = Query(default=[], max_length=MAX_KIND_FILTERS),
        exclude_kind: list[str] = Query(default=[], max_length=MAX_KIND_FILTERS),
        finished_after: str | None = Query(default=None, min_length=10, max_length=40),
        fold_batches: bool = False,
        # Leave out segmentation previews outside any batch (the overview).
        exclude_single_previews: bool = False,
    ) -> list[dict[str, Any]]:
        if any(
            not KIND_PATTERN.fullmatch(item) for item in [*kind, *q_kind, *exclude_kind]
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="작업 종류 이름이 올바르지 않습니다.",
            )
        if finished_after is not None:
            try:
                utc_timestamp(finished_after)
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="finished_after는 시간대가 있는 ISO 8601 시각이어야 합니다.",
                ) from exc
        # Read-only: expired leases are recovered by the server loop
        # (recover_workflows every 5 s), not by whoever happens to poll.
        try:
            jobs = database.list_jobs(
                profile_id=profile_id,
                status=job_status,
                kinds=kind,
                limit=limit,
                active_only=active_only,
                offset=offset,
                before=before,
                needs_attention=needs_attention,
                dataset_id=dataset_id,
                query=q.strip() if q and q.strip() else None,
                query_kinds=q_kind,
                exclude_kinds=exclude_kind,
                finished_after=finished_after,
                fold_batches=fold_batches,
                summary=result_detail == "summary",
                exclude_single_previews=exclude_single_previews,
            )
        except JobNotFoundError as exc:
            raise HTTPException(
                status_code=404, detail="기준 작업을 찾을 수 없습니다."
            ) from exc
        try:
            positions = (
                dispatcher.positions(jobs) if hasattr(dispatcher, "positions") else {}
            )
            for job in jobs:
                if job["status"] == "queued" and not job.get("wait_reason"):
                    job["queue_position"] = positions.get(job["id"])
            _attach_queue_ahead(database, dispatcher, jobs)
        except Exception:
            pass  # A disconnected queue must never produce an invented rank.
        if result_detail == "summary":
            # Pollers only need identity fields for result links; per-episode
            # lists in merge/curation results made each poll several megabytes.
            for job in jobs:
                job["result"] = summarize_result(job.get("result"))
                job["result_detail"] = "summary"
        return jobs

    @router.post("/jobs", response_model=Job, status_code=status.HTTP_202_ACCEPTED)
    def create_job(payload: JobCreate, response: Response) -> dict[str, Any]:
        if payload.kind in {
            "hf.delete",
            "datasets.empty_trash",
            "datasets.delivery_preflight",
            "datasets.copy_pc_password",
        }:
            raise HTTPException(
                status_code=422, detail="Use the dedicated operation endpoint"
            )
        queue_name = queue_for_kind(payload.kind)
        if queue_name is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Unsupported job kind: {payload.kind}",
            )
        try:
            validated_payload = validate_job_payload(payload.kind, payload.payload)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc
        try:
            job, created = database.create_job(
                kind=payload.kind,
                queue_name=queue_name,
                profile_id=payload.profile_id,
                payload=validated_payload,
                idempotency_key=payload.idempotency_key,
            )
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=str(exc),
            ) from exc
        except DatasetTrashConflictError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=trash_conflict_detail(exc),
            ) from exc
        if not created and job["status"] != "queued":
            response.status_code = status.HTTP_200_OK
            return job
        try:
            job = dispatch_job(job)
            if not created:
                response.status_code = status.HTTP_200_OK
            return job
        except Exception as exc:
            logger.exception("failed to dispatch job %s", job["id"])
            job = database.record_dispatch_error(job["id"], "Unable to dispatch job")
            if job["status"] != "queued":
                return job
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={"message": QUEUE_UNAVAILABLE, "job_id": job["id"]},
            ) from exc

    @router.get("/jobs/{job_id}", response_model=Job)
    def get_job(job_id: str) -> dict[str, Any]:
        try:
            return database.get_job(job_id)
        except JobNotFoundError as exc:
            raise HTTPException(status_code=404, detail=JOB_NOT_FOUND) from exc

    @router.post("/jobs/{job_id}/cancel", response_model=Job)
    def cancel_job(
        job_id: str,
        payload: JobCancel,
        # A job already running is left as it is (e.g. a dropped editor sample).
        only_queued: bool = Query(default=False),
    ) -> dict[str, Any]:
        try:
            job = database.request_job_cancellation(
                job_id, profile_id=payload.profile_id, only_queued=only_queued
            )
        except JobNotFoundError as exc:
            raise HTTPException(
                status_code=404, detail="작업을 찾을 수 없습니다."
            ) from exc
        except JobOwnershipError as exc:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="이 프로필의 작업만 취소할 수 있습니다.",
            ) from exc
        except JobCancellationConflictError as exc:
            message = (
                "결과 게시를 시작한 작업은 안전하게 취소할 수 없습니다."
                if exc.reason == "finalizing"
                else f"{exc.job_status} 상태의 작업은 취소할 수 없습니다."
            )
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=message,
            ) from exc

        if job["status"] == "cancelled" and job["rq_job_id"] is not None:
            try:
                dispatcher.remove_pending(
                    rq_job_id=job["rq_job_id"],
                    queue_name=job["queue_name"],
                )
            except Exception:
                logger.warning(
                    "failed to remove cancelled pending RQ job %s",
                    job["rq_job_id"],
                    exc_info=True,
                )
        reconcile_deliveries(database, dispatcher, settings)
        return job

    @router.post("/jobs/{job_id}/acknowledge", response_model=Job)
    def acknowledge_job(job_id: str, payload: JobCancel) -> dict[str, Any]:
        """The job's owner marks its failure as seen; nothing else changes."""
        try:
            return database.acknowledge_job(job_id, profile_id=payload.profile_id)
        except JobNotFoundError as exc:
            raise HTTPException(
                status_code=404, detail="작업을 찾을 수 없습니다."
            ) from exc
        except JobOwnershipError as exc:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="이 프로필의 작업만 확인 처리할 수 있습니다.",
            ) from exc

    @router.post("/jobs/acknowledge")
    def acknowledge_jobs(payload: JobAcknowledgeMany) -> dict[str, int]:
        """"모두 확인함": the owner marks the listed failures as seen at once."""
        try:
            marked = database.acknowledge_jobs(
                payload.job_ids, profile_id=payload.profile_id
            )
        except JobNotFoundError as exc:
            raise HTTPException(
                status_code=404, detail="작업을 찾을 수 없습니다."
            ) from exc
        except JobOwnershipError as exc:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="이 프로필의 작업만 확인 처리할 수 있습니다.",
            ) from exc
        return {"acknowledged": marked}

    @router.get("/jobs/{job_id}/events", response_model=list[JobEvent])
    def list_job_events(job_id: str) -> list[dict[str, Any]]:
        try:
            return database.list_job_events(job_id)
        except JobNotFoundError as exc:
            raise HTTPException(status_code=404, detail=JOB_NOT_FOUND) from exc
