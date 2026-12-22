"""HTTP routes for robot profiles and calibrations (/api/v1/segmentation/robot-body)."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response

from datasetui.api.messages import (
    DATASET_NOT_READY,
    IDEMPOTENCY_CONFLICT,
    QUEUE_UNAVAILABLE,
    not_found_detail,
    refusal_detail,
    trash_conflict_detail,
)
from datasetui.config import Settings
from datasetui.content_integrity import ContentIntegrityError
from datasetui.database import (
    Database,
    DatasetNotFoundError,
    DatasetNotReadyError,
    DatasetTrashConflictError,
    IdempotencyConflictError,
    JobNotFoundError,
    ProfileNotFoundError,
    RecipeRevisionMismatchError,
)
from datasetui.queueing import QueueDispatcher, job_queue
from datasetui.robot_body import calibration, view
from datasetui.robot_body.profiles import ROBOT_PROFILES, get_profile
from datasetui.transform_errors import CurationTransformError


def create_robot_body_router(database: Database, dispatcher: QueueDispatcher, settings: Settings) -> APIRouter:
    calibration.initialize(database)
    router = APIRouter(prefix="/api/v1/segmentation/robot-body")

    def handle_error(exc: Exception):
        if isinstance(exc, (DatasetNotFoundError, JobNotFoundError, ProfileNotFoundError, FileNotFoundError)):
            raise HTTPException(
                404, not_found_detail(exc, "데이터셋, 캘리브레이션 또는 작업을 찾을 수 없습니다.")
            ) from exc
        if isinstance(exc, IdempotencyConflictError):
            raise HTTPException(409, IDEMPOTENCY_CONFLICT) from exc
        if isinstance(exc, DatasetNotReadyError):
            raise HTTPException(409, DATASET_NOT_READY) from exc
        if isinstance(exc, DatasetTrashConflictError):
            raise HTTPException(409, trash_conflict_detail(exc)) from exc
        if isinstance(
            exc,
            (ValueError, ContentIntegrityError, RecipeRevisionMismatchError, CurationTransformError),
        ):
            raise HTTPException(409, refusal_detail(exc)) from exc
        raise exc

    def configured() -> bool:
        return bool(
            settings.sam3_checkpoint
            and settings.sam3_checkpoint.is_file()
            and len(settings.sam3_checkpoint_sha256) == 64
        )

    @router.get("/profiles")
    def profiles():
        # the profiles a calibration can be run with (one without camera roles only draws the 3D view)
        return {"profiles": [profile.as_dict() for profile in ROBOT_PROFILES.values() if profile.roles]}

    # ---------------------------------------------------------------- 3D view of the episode viewer (read only)

    @router.get("/profiles/{robot_profile_id}/view")
    def profile_view(robot_profile_id: str):
        try:
            return view.profile_view(get_profile(robot_profile_id))
        except Exception as exc:
            handle_error(exc)

    @router.get("/profiles/{robot_profile_id}/assets/{asset_path:path}")
    def profile_asset(robot_profile_id: str, asset_path: str, request: Request):
        # The model files ship in the image: the browser keeps them and asks again (a 304 when unchanged).
        # Caddy compresses the response (encode zstd gzip).
        try:
            path, media_type = view.asset_file(settings, get_profile(robot_profile_id), asset_path)
            stat = path.stat()
        except Exception as exc:
            handle_error(exc)
        etag = f'"{stat.st_size:x}-{stat.st_mtime_ns:x}"'
        headers = {"ETag": etag, "Cache-Control": "private, no-cache"}
        listed = [item.strip() for item in (request.headers.get("if-none-match") or "").split(",")]
        if etag in listed or f"W/{etag}" in listed:
            return Response(status_code=304, headers=headers)
        return FileResponse(path, media_type=media_type, headers=headers)

    @router.get("/dataset-view")
    def dataset_view(dataset_id: UUID, episode_index: int = Query(0, ge=0)):
        """Robot profile and camera poses for one episode; any profile's finished calibration of the dataset."""
        try:
            return view.dataset_view(database, settings, str(dataset_id), episode_index)
        except Exception as exc:
            handle_error(exc)

    @router.post("/calibrations", status_code=202)
    def create_calibration(payload: calibration.CalibrationCreate):
        if not configured():
            raise HTTPException(503, "SAM 3.1 체크포인트가 설정되지 않아 캘리브레이션을 실행할 수 없습니다.")
        job = None
        try:
            database.get_dataset(str(payload.dataset_id))
            body = payload.model_dump(mode="json")
            job, _ = database.create_job(
                kind=calibration.CALIBRATION_KIND,
                queue_name=job_queue(calibration.CALIBRATION_KIND),
                profile_id=str(payload.profile_id),
                payload=body,
                idempotency_key=payload.idempotency_key,
            )
            if job["status"] == "queued":
                rq_id = job["rq_job_id"] or database.rq_job_id_for(job["id"])
                if job["rq_job_id"] is None:
                    database.mark_enqueued(job["id"], rq_id)
                dispatcher.enqueue(
                    job_id=job["id"], queue_name=job["queue_name"], rq_job_id=rq_id
                )
                database.clear_dispatch_error(job["id"])
            return database.get_job(job["id"])
        except (
            IdempotencyConflictError, ProfileNotFoundError, DatasetNotFoundError, ValueError,
            DatasetNotReadyError, DatasetTrashConflictError,
        ) as exc:
            handle_error(exc)
        except Exception as exc:
            if job is not None:
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(503, QUEUE_UNAVAILABLE) from exc

    @router.get("/calibrations")
    def list_calibrations(profile_id: UUID, dataset_id: UUID | None = None, robot_profile_id: str | None = None):
        try:
            return {
                "calibrations": calibration.list_calibrations(
                    database,
                    profile_id=str(profile_id),
                    dataset_id=str(dataset_id) if dataset_id else None,
                    robot_profile_id=robot_profile_id,
                )
            }
        except Exception as exc:
            handle_error(exc)

    @router.get("/calibrations/{calibration_id}")
    def get_calibration(calibration_id: UUID, profile_id: UUID):
        try:
            row, record = calibration.verify_calibration(database, settings, str(calibration_id))
            if row["profile_id"] != str(profile_id):
                raise ValueError("본인 프로필의 캘리브레이션만 조회할 수 있습니다.")
            return {"calibration": row, "record": {key: value for key, value in record.items() if key != "files"}}
        except Exception as exc:
            handle_error(exc)

    @router.get("/calibrations/{calibration_id}/sheet.jpg")
    def calibration_sheet(calibration_id: UUID, profile_id: UUID):
        try:
            row, record = calibration.verify_calibration(database, settings, str(calibration_id))
            if row["profile_id"] != str(profile_id):
                raise ValueError("본인 프로필의 캘리브레이션만 조회할 수 있습니다.")
            path = calibration.verified_asset(settings, str(calibration_id), "sheet.jpg", record)
            return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "no-store"})
        except Exception as exc:
            handle_error(exc)

    return router
