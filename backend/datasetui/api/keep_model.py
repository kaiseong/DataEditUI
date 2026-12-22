"""HTTP routes for keep models (/api/v1/segmentation/keep-models)."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, HTTPException

from datasetui.api.messages import (
    DATASET_NOT_READY,
    IDEMPOTENCY_CONFLICT,
    QUEUE_UNAVAILABLE,
    not_found_detail,
    refusal_detail,
    trash_conflict_detail,
)
from datasetui.config import Settings
from datasetui.database import (
    Database,
    DatasetNotFoundError,
    DatasetNotReadyError,
    DatasetTrashConflictError,
    IdempotencyConflictError,
    JobNotFoundError,
    ProfileNotFoundError,
)
from datasetui.keep_model import train
from datasetui.keep_model.contract import TRAIN_KIND, ApplyCreate, TrainCreate, TrainPayload
from datasetui.keep_model.errors import KeepModelError
from datasetui.queueing import QueueDispatcher, job_queue


def create_keep_model_router(database: Database, dispatcher: QueueDispatcher, settings: Settings) -> APIRouter:
    train.initialize(database)
    router = APIRouter(prefix="/api/v1/segmentation/keep-models")

    def handle_error(exc: Exception):
        if isinstance(exc, (JobNotFoundError, ProfileNotFoundError, FileNotFoundError, DatasetNotFoundError)):
            raise HTTPException(
                404, not_found_detail(exc, "작업 묶음, 모델 또는 프로필을 찾을 수 없습니다.")
            ) from exc
        if isinstance(exc, IdempotencyConflictError):
            raise HTTPException(409, IDEMPOTENCY_CONFLICT) from exc
        if isinstance(exc, DatasetNotReadyError):
            raise HTTPException(409, DATASET_NOT_READY) from exc
        if isinstance(exc, DatasetTrashConflictError):
            raise HTTPException(409, trash_conflict_detail(exc)) from exc
        if isinstance(exc, (KeepModelError, ValueError)):
            raise HTTPException(409, refusal_detail(exc)) from exc
        raise exc

    @router.get("")
    def list_models(profile_id: UUID):
        try:
            database.get_profile(str(profile_id))
            return {
                "configured_base": train.configured_base(settings),
                "models": train.list_models(database, profile_id=str(profile_id)),
            }
        except Exception as exc:
            handle_error(exc)

    @router.get("/{model_id}")
    def get_model(model_id: UUID, profile_id: UUID):
        try:
            item = train.get_model(database, str(model_id), profile_id=str(profile_id))
            epochs = train.read_results(train.model_dir(settings, str(model_id)) / "results.csv")
            return {"model": item, "epochs": epochs}
        except Exception as exc:
            handle_error(exc)

    @router.get("/{model_id}/carry-over")
    def carry_over(model_id: UUID, profile_id: UUID):
        """What a round on top of this model adds by itself, by origin."""
        try:
            previews = train.carry_over_previews(database, str(model_id), str(profile_id))
            counts = {"previous": 0, "corrected": 0}
            for preview in previews:
                counts[preview.origin] = counts.get(preview.origin, 0) + 1
            return counts
        except Exception as exc:
            handle_error(exc)

    @router.post("/{model_id}/apply", status_code=202)
    def apply(model_id: UUID, request: ApplyCreate):
        from datasetui.keep_model.apply import apply_model

        try:
            return apply_model(database, dispatcher, settings, str(model_id), request)
        except (
            IdempotencyConflictError, ProfileNotFoundError, FileNotFoundError, DatasetNotFoundError, KeepModelError, ValueError,
            DatasetNotReadyError, DatasetTrashConflictError,
        ) as exc:
            handle_error(exc)
        except Exception as exc:
            raise HTTPException(503, QUEUE_UNAVAILABLE) from exc

    @router.post("/train", status_code=202)
    def create_training(request: TrainCreate):
        job = None
        try:
            database.get_profile(str(request.profile_id))
            if request.base_model_id is not None:
                base = train.get_model(database, str(request.base_model_id), profile_id=str(request.profile_id))
                if base["status"] != "succeeded":
                    raise KeepModelError("학습이 끝난 모델에서만 이어 학습할 수 있습니다.")
                base_name = base["name"]
            else:
                configured = train.configured_base(settings)
                if configured is None or not configured["available"]:
                    raise KeepModelError(
                        "기본 YOLO 가중치가 설정되지 않았습니다(DATASETUI_KEEP_MODEL_BASE). 이전에 학습한 모델에서 시작하세요."
                    )
                base_name = configured["name"]
            previews = train.resolve_training_previews(database, request)
            payload = TrainPayload.model_validate(
                {**request.model_dump(mode="json"), "previews": [p.model_dump(mode="json") for p in previews]}
            )
            job, _ = database.create_job(
                kind=TRAIN_KIND,
                queue_name=job_queue(TRAIN_KIND),
                profile_id=str(request.profile_id),
                payload=payload.model_dump(mode="json"),
                idempotency_key=request.idempotency_key,
            )
            train.register_model(
                database, job, payload, base_name=base_name,
                round_number=train.next_round(database, str(request.base_model_id) if request.base_model_id else None),
            )
            if job["status"] == "queued":
                rq_id = job["rq_job_id"] or database.rq_job_id_for(job["id"])
                if job["rq_job_id"] is None:
                    database.mark_enqueued(job["id"], rq_id)
                dispatcher.enqueue(job_id=job["id"], queue_name=job["queue_name"], rq_job_id=rq_id)
                database.clear_dispatch_error(job["id"])
            return {
                "job": database.get_job(job["id"]),
                "model": train.get_model(database, job["id"]),
            }
        except (
            IdempotencyConflictError, ProfileNotFoundError, FileNotFoundError, KeepModelError, ValueError,
            DatasetNotReadyError, DatasetTrashConflictError,
        ) as exc:
            handle_error(exc)
        except Exception as exc:
            if job is not None:
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(503, QUEUE_UNAVAILABLE) from exc

    return router
