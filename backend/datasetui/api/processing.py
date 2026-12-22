"""Merge, validation runs and v2.1 conversion jobs."""

from __future__ import annotations

import logging
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Response, status

from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    DATASET_NOT_FOUND,
    DATASET_NOT_READY,
    MERGE_SOURCES_NOT_READY,
    PROFILE_NOT_FOUND,
    QUEUE_UNAVAILABLE,
    refusal_detail,
)
from datasetui.database import (
    IDEMPOTENCY_CONFLICT_MESSAGE,
    DatasetNotFoundError,
    DatasetNotReadyError,
    IdempotencyConflictError,
    ProfileNotFoundError,
    ValidationRunActiveError,
    ValidationRunNotFoundError,
)
from datasetui.merge.request import (
    bind_episode_edits,
    common_robot_type,
    episode_edit_summary,
    merge_request_problems,
    source_infos,
)
from datasetui.models import (
    DatasetConversionCreate,
    DatasetMergeCreate,
    DatasetValidationCreate,
    Job,
    MergePreview,
    MergePreviewRequest,
    ValidationRun,
)
from datasetui.queueing import job_queue
from datasetui.validation.integrity import VALIDATOR_POLICY

logger = logging.getLogger("datasetui.api")


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    dispatch_job = ctx.dispatch_job
    dataset_job_payload = ctx.dataset_job_payload
    settings = ctx.settings

    def ready_sources(dataset_ids: list[str]) -> list[dict[str, Any]]:
        records = []
        for dataset_id in dataset_ids:
            dataset = database.get_dataset(dataset_id)
            if not dataset["available"] or dataset["readiness"] != "ready":
                raise DatasetNotReadyError(dataset_id)
            records.append(dataset)
        return records

    @router.post("/datasets/merge/preview", response_model=MergePreview)
    def preview_dataset_merge(payload: MergePreviewRequest) -> dict[str, Any]:
        """Read only: the task overrides and Flags a merge would see, the
        sources' common robot_type and what would refuse the request now."""
        try:
            records = ready_sources(payload.dataset_ids)
            infos = source_infos(settings, records)
            problems = merge_request_problems(
                settings, records, infos, payload.output_name
            )
            return {
                "sources": episode_edit_summary(
                    database, profile_id=payload.profile_id, records=records
                ),
                "problems": problems,
                "robot_type": common_robot_type(infos),
                "task_overrides_applied": settings.merge_apply_task_overrides,
            }
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=MERGE_SOURCES_NOT_READY,
            ) from exc

    @router.post(
        "/datasets/merge",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_dataset_merge(
        payload: DatasetMergeCreate, response: Response
    ) -> dict[str, Any]:
        try:
            records = ready_sources(payload.dataset_ids)
            internal_payload: dict[str, Any] = {
                "sources": [
                    {"id": dataset["id"], "fingerprint": dataset["fingerprint"]}
                    for dataset in records
                ],
                "output_name": payload.output_name,
                "robot_type": payload.robot_type,
            }
            existing = database.get_job_for_idempotency(
                payload.profile_id, payload.idempotency_key
            )
            if existing is not None:
                # A repeated request keeps the edits its job was bound to.
                bound = existing["payload"].get("episode_edits")
                if bool((bound or {}).get("exclude_flagged")) != payload.exclude_flagged:
                    raise IdempotencyConflictError(
                        IDEMPOTENCY_CONFLICT_MESSAGE
                    )
                if bound is not None:
                    internal_payload["episode_edits"] = bound
            else:
                problems = merge_request_problems(
                    settings, records, source_infos(settings, records), payload.output_name
                )
                if problems:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail={
                            "message": "병합할 수 없습니다 · " + " · ".join(problems),
                            "code": "merge_incompatible",
                        },
                    )
                edits = bind_episode_edits(
                    database,
                    profile_id=payload.profile_id,
                    records=records,
                    exclude_flagged=payload.exclude_flagged,
                    apply_task_overrides=settings.merge_apply_task_overrides,
                )
                if edits is not None:
                    internal_payload["episode_edits"] = edits
            job, created = database.create_job(
                kind="datasets.merge",
                queue_name=job_queue("datasets.merge"),
                profile_id=payload.profile_id,
                payload=internal_payload,
                idempotency_key=payload.idempotency_key,
            )
            if not created and job["status"] != "queued":
                response.status_code = status.HTTP_200_OK
                return job
            job = dispatch_job(job)
            if not created:
                response.status_code = status.HTTP_200_OK
            return job
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=MERGE_SOURCES_NOT_READY,
            ) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("failed to dispatch dataset merge")
            if "job" in locals():
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=QUEUE_UNAVAILABLE,
            ) from exc

    @router.get(
        "/datasets/{dataset_id}/validations", response_model=list[ValidationRun]
    )
    def list_dataset_validations(
        dataset_id: str,
        detail: Literal["full", "summary"] = Query(default="full"),
    ) -> list[dict[str, Any]]:
        # Read-only: expired validation leases are failed by the server loop.
        try:
            runs = database.list_validation_runs(
                dataset_id, summary=detail == "summary"
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        for run in runs:
            # A delivery reuses only a gate checked under the current policy;
            # null while the check has no result.
            result = run.get("result")
            run["current_policy"] = (
                result.get("validator_policy") == VALIDATOR_POLICY
                if isinstance(result, dict)
                else None
            )
        return runs

    @router.delete(
        "/datasets/{dataset_id}/validations/{job_id}",
        status_code=status.HTTP_204_NO_CONTENT,
    )
    def delete_dataset_validation(dataset_id: str, job_id: str) -> Response:
        try:
            database.delete_validation_run(dataset_id, job_id)
        except ValidationRunNotFoundError as exc:
            raise HTTPException(
                status_code=404, detail="검사 기록을 찾을 수 없습니다."
            ) from exc
        except ValidationRunActiveError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="진행 중인 검사는 삭제할 수 없습니다.",
            ) from exc
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @router.post(
        "/datasets/{dataset_id}/validations",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_dataset_validation(
        dataset_id: str, payload: DatasetValidationCreate, response: Response
    ) -> dict[str, Any]:
        try:
            internal_payload = {
                **dataset_job_payload(dataset_id),
                "mode": payload.mode,
            }
            job, created = database.create_job(
                kind="datasets.validate",
                queue_name=job_queue("datasets.validate"),
                profile_id=payload.profile_id,
                payload=internal_payload,
                idempotency_key=payload.idempotency_key,
            )
            if created:
                database.record_validation_run(
                    job_id=job["id"],
                    dataset_id=dataset_id,
                    dataset_fingerprint=internal_payload["fingerprint"],
                    mode=payload.mode,
                )
            if not created and job["status"] != "queued":
                response.status_code = status.HTTP_200_OK
                return job
            job = dispatch_job(job)
            if not created:
                response.status_code = status.HTTP_200_OK
            return job
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except Exception as exc:
            logger.exception("failed to dispatch dataset validation")
            if "job" in locals():
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(
                status_code=503, detail=QUEUE_UNAVAILABLE
            ) from exc

    @router.post(
        "/datasets/{dataset_id}/conversions/v2.1",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def create_v21_conversion(
        dataset_id: str, payload: DatasetConversionCreate, response: Response
    ) -> dict[str, Any]:
        try:
            dataset = database.get_dataset(dataset_id)
            if dataset["codebase_version"] != "v3.0":
                raise ValueError("Only v3.0 datasets can be converted to v2.1")
            internal_payload = {
                **dataset_job_payload(dataset_id),
                "output_name": payload.output_name,
            }
            job, created = database.create_job(
                kind="datasets.convert_v21",
                queue_name=job_queue("datasets.convert_v21"),
                profile_id=payload.profile_id,
                payload=internal_payload,
                idempotency_key=payload.idempotency_key,
            )
            if not created and job["status"] != "queued":
                response.status_code = status.HTTP_200_OK
                return job
            job = dispatch_job(job)
            if not created:
                response.status_code = status.HTTP_200_OK
            return job
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(status_code=409, detail=DATASET_NOT_READY) from exc
        except (IdempotencyConflictError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except Exception as exc:
            logger.exception("failed to dispatch v2.1 conversion")
            if "job" in locals():
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(
                status_code=503, detail=QUEUE_UNAVAILABLE
            ) from exc
