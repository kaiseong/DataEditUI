"""HTTP routes for capabilities, catalog, frames, samples, previews, exports."""

from __future__ import annotations

import hashlib
import logging
import re
import secrets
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
from datasetui.content_integrity import (
    ContentIntegrityError,
)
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
from datasetui.models import Job
from datasetui.queueing import QueueDispatcher, job_queue
from datasetui.segmentation.contract import (
    PreviewApprove,
    PreviewCreate,
    SegmentationExport,
    decode_background,
)
from datasetui.segmentation.errors import SOURCE_MISMATCH_MESSAGE
from datasetui.segmentation.preview import (
    preview_directory,
    verified_preview,
    verify_approval,
)
from datasetui.segmentation.sample import AnchorCreate, SampleCreate
from datasetui.transform_errors import CurationTransformError


LOG = logging.getLogger(__name__)

def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    """If-None-Match (weak comparison, RFC 9110 13.1.2) names ``etag``."""
    if not if_none_match:
        return False
    tags = [tag.strip() for tag in if_none_match.split(",")]
    return "*" in tags or any(tag.removeprefix("W/") == etag for tag in tags)


def create_segmentation_router(
    database: Database, dispatcher: QueueDispatcher, settings: Settings
) -> APIRouter:
    router = APIRouter(prefix="/api/v1/segmentation")
    database.ensure_segmentation_approval_table()

    def handle_error(exc: Exception):
        if isinstance(
            exc,
            (
                DatasetNotFoundError,
                JobNotFoundError,
                ProfileNotFoundError,
                FileNotFoundError,
            ),
        ):
            raise HTTPException(
                404, not_found_detail(exc, "데이터셋 또는 작업을 찾을 수 없습니다.")
            ) from exc
        if isinstance(exc, RecipeRevisionMismatchError):
            raise HTTPException(409, SOURCE_MISMATCH_MESSAGE) from exc
        if isinstance(exc, DatasetNotReadyError):
            raise HTTPException(409, DATASET_NOT_READY) from exc
        if isinstance(exc, DatasetTrashConflictError):
            raise HTTPException(409, trash_conflict_detail(exc)) from exc
        if isinstance(
            exc,
            (
                ValueError,
                ContentIntegrityError,
                CurationTransformError,
            ),
        ):
            raise HTTPException(409, refusal_detail(exc)) from exc
        raise exc

    def submit(kind: str, profile_id: str, key: str, payload: dict):
        job = None
        try:
            job, _ = database.create_job(
                kind=kind,
                queue_name=job_queue(kind, payload),
                profile_id=profile_id,
                payload=payload,
                idempotency_key=key,
            )
            if job["status"] == "queued":
                rq_id = job["rq_job_id"] or database.rq_job_id_for(job["id"])
                if job["rq_job_id"] is None:
                    database.mark_enqueued(job["id"], rq_id)
                # The stored queue: a replayed request keeps the queue it was
                # registered on.
                dispatcher.enqueue(
                    job_id=job["id"], queue_name=job["queue_name"], rq_job_id=rq_id
                )
                database.clear_dispatch_error(job["id"])
            return database.get_job(job["id"])
        except IdempotencyConflictError as exc:
            raise HTTPException(
                409, IDEMPOTENCY_CONFLICT
            ) from exc
        except (ProfileNotFoundError, DatasetNotReadyError, DatasetTrashConflictError) as exc:
            # create_job refuses before anything is queued: a dataset in the
            # trash, or another dataset's trash move or restore (a few seconds).
            handle_error(exc)
        except Exception as exc:
            if job is not None:
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(
                503, QUEUE_UNAVAILABLE
            ) from exc

    @router.get("/capabilities")
    def capabilities():
        configured = bool(
            settings.sam3_checkpoint
            and settings.sam3_checkpoint.is_file()
            and len(settings.sam3_checkpoint_sha256) == 64
        )
        return {
            "configured": configured,
            "model": "SAM 3.1",
            # Longest episode a preview or batch accepts
            # (DATASETUI_SEGMENTATION_MAX_FRAMES).
            "max_frames": int(settings.segmentation_max_frames),
            "message": (
                "모델 경로가 설정되었습니다. GPU 작업자가 가중치와 실행 환경을 확인합니다."
                if configured
                else "SAM 3.1 가중치·SHA256와 GPU 작업자를 설정해야 합니다."
            ),
        }

    @router.get("/datasets/{dataset_id}/catalog")
    def catalog(dataset_id: UUID):
        from datasetui.segmentation.catalog import dataset_catalog
        try:
            return dataset_catalog(database, settings, str(dataset_id))
        except Exception as exc:
            handle_error(exc)

    @router.get("/datasets/{dataset_id}/selection")
    def selection(dataset_id: UUID, episode_index: int = Query(ge=0),
                  video_key: str = Query(min_length=1, max_length=240)):
        from datasetui.segmentation.catalog import selected_scope
        try:
            return selected_scope(database, settings, str(dataset_id), episode_index, video_key)
        except Exception as exc:
            handle_error(exc)

    @router.get("/datasets/{dataset_id}/scope", deprecated=True)
    def scope(dataset_id: UUID):
        """The whole dataset in one answer. Deprecated: it verifies every file
        inside the request, where /catalog reads only meta/info.json and
        /selection checks one episode camera. Each call is logged."""
        from datasetui.segmentation.frames import create_frame_snapshot
        from datasetui.segmentation.source import dataset_scope

        LOG.warning(
            "deprecated GET /segmentation/datasets/%s/scope called; "
            "use /catalog and /selection",
            dataset_id,
        )
        try:
            result = dataset_scope(database, settings, str(dataset_id))
            result["frame_token"] = create_frame_snapshot(
                database, settings, str(dataset_id), result
            )
            return result
        except Exception as exc:
            handle_error(exc)

    @router.get("/datasets/{dataset_id}/frame")
    def frame(
        dataset_id: UUID,
        frame_token: UUID,
        episode_index: int = Query(ge=0),
        video_key: str = Query(min_length=1, max_length=240),
        frame_index: int = Query(ge=0, le=999_999),
    ):
        from datasetui.segmentation.frames import read_snapshot_frame

        try:
            content = read_snapshot_frame(
                database,
                settings,
                str(dataset_id),
                str(frame_token),
                episode_index,
                video_key,
                frame_index,
            )
            # The token pins the verified video bytes, so this address always
            # names this picture; the mask paths read frames on their own.
            seconds = settings.segmentation_frame_cache_seconds
            return Response(
                content=content,
                media_type="image/png",
                headers={
                    "Cache-Control": f"private, max-age={seconds}, immutable"
                    if seconds > 0
                    else "no-store"
                },
            )
        except Exception as exc:
            handle_error(exc)

    @router.post("/samples", status_code=202, response_model=Job)
    def sample(payload: SampleCreate):
        try:
            database.get_profile(str(payload.profile_id))
            database.get_dataset(str(payload.spec.dataset_id))
        except Exception as exc:
            handle_error(exc)
        if payload.spec.prompts and not capabilities()["configured"]:
            raise HTTPException(503, capabilities()["message"])
        return submit("segmentation.sample", str(payload.profile_id), payload.idempotency_key,
                      {"spec": payload.spec.model_dump(mode="json")})

    @router.get("/samples/{sample_id}/artifacts/{name}")
    def sample_artifact(sample_id: UUID, name: str, profile_id: UUID):
        from datasetui.segmentation.frames import verified_file_sha256
        try:
            job = database.get_job(str(sample_id))
            if (job["kind"] != "segmentation.sample" or job["status"] != "succeeded"
                    or job["profile_id"] != str(profile_id)):
                raise ValueError("완료된 본인 샘플만 조회할 수 있습니다.")
            result = job["result"] or {}
            if not re.fullmatch(r"(?:original|mask|composite|candidate-[0-9]+-[0-9]+|object-[0-9]+)\.png", name):
                raise ValueError("Invalid sample artifact")
            root = settings.jobs_root / "segmentation-samples"
            path = root / str(sample_id) / name
            if root.is_symlink() or path.parent.is_symlink() or verified_file_sha256(path) != result.get("artifacts", {}).get(name):
                raise ValueError("Sample artifact changed")
            return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})
        except Exception as exc:
            handle_error(exc)

    @router.post("/samples/{sample_id}/anchors")
    def confirm_anchor(sample_id: UUID, payload: AnchorCreate):
        """Confirm an object's sample mask as the mask its episode run starts from."""
        from datasetui.segmentation.anchors import create_anchor

        try:
            return create_anchor(
                database,
                settings,
                sample_id=str(sample_id),
                profile_id=str(payload.profile_id),
                object_id=payload.object_id,
            )
        except Exception as exc:
            handle_error(exc)

    @router.post("/previews", status_code=202, response_model=Job)
    def preview(payload: PreviewCreate):
        from datasetui.segmentation.source import require_ready

        from datasetui.segmentation.start_masks import (
            fresh_spec,
            reuse_compatible,
            start_policy,
        )

        spec = payload.spec.model_dump(mode="json")
        # A re-render whose source preview followed another start-mask policy
        # (DATASETUI_SEGMENTATION_START_FROM_SAMPLE) is sent as a new segmentation.
        fresh = (
            fresh_spec(payload.spec).model_dump(mode="json")
            if payload.spec.source_preview_id
            else None
        )

        existing = database.get_job_for_idempotency(
            str(payload.profile_id), payload.idempotency_key
        )
        if existing is not None:
            if fresh is not None and existing.get("payload") == {"spec": fresh}:
                spec = fresh
            return submit(
                "segmentation.preview",
                str(payload.profile_id),
                payload.idempotency_key,
                {"spec": spec},
            )
        if (
            payload.spec.prompts
            and not payload.spec.source_preview_id
            and not capabilities()["configured"]
        ):
            raise HTTPException(503, capabilities()["message"])
        try:
            database.get_profile(str(payload.profile_id))
            # The registry only: the job hashes the source content before it
            # reads it, so the request does not wait for a full source hash.
            if payload.spec.fingerprint:
                require_ready(database, str(payload.spec.dataset_id))
            else:
                database.get_dataset(str(payload.spec.dataset_id))
            from datasetui.segmentation.catalog import refuse_episodes_over_frame_limit

            # From the episode metadata: a long episode is refused now, not
            # after the job waited in the queue.
            refuse_episodes_over_frame_limit(
                database, settings, str(payload.spec.dataset_id), [payload.spec.episode_index]
            )
            if payload.spec.render_mode == "image":
                decode_background(payload.spec.background_base64)
            if payload.spec.source_preview_id:
                # The earlier preview's own (local) files are cheap to check.
                previous, source_result = verified_preview(
                    database,
                    settings,
                    str(payload.spec.source_preview_id),
                    verify_source=False,
                )
                if previous["profile_id"] != str(payload.profile_id):
                    raise ValueError("미리보기를 만든 프로필로 마스크를 재사용하세요.")
                if not reuse_compatible(
                    (source_result.get("model_provenance") or {}).get("start_masks"),
                    start_policy(settings),
                    payload.spec,
                ):
                    spec = fresh
            if any(prompt.source == "robot_body" for prompt in payload.spec.prompts):
                from datasetui.robot_body.calibration import verify_calibration_reference

                verify_calibration_reference(database, settings, payload.spec)
            if any(prompt.source == "keep_model" for prompt in payload.spec.prompts):
                from datasetui.keep_model.train import verify_model_reference

                verify_model_reference(database, settings, payload.spec, str(payload.profile_id))
        except Exception as exc:
            handle_error(exc)
        if spec is fresh and payload.spec.prompts and not capabilities()["configured"]:
            raise HTTPException(503, capabilities()["message"])
        return submit(
            "segmentation.preview",
            str(payload.profile_id),
            payload.idempotency_key,
            {"spec": spec},
        )

    @router.get("/previews/{preview_id}")
    def preview_details(preview_id: UUID, profile_id: UUID):
        try:
            # Display only: the artifacts are verified, the source is rechecked
            # by approval-dependent export jobs rather than on every page load.
            job, result = verified_preview(
                database, settings, str(preview_id), verify_source=False
            )
            if job["profile_id"] != str(profile_id):
                raise ValueError("미리보기를 만든 프로필로 조회하세요.")
            return {"spec": job["payload"]["spec"], "result": result}
        except Exception as exc:
            handle_error(exc)

    @router.get("/previews/{preview_id}/artifacts/{name}")
    def artifact(preview_id: UUID, name: str, request: Request):
        from datasetui.segmentation.frames import verified_file_sha256

        if name not in {
            "original.mp4",
            "composite.mp4",
            "mask.mp4",
            "overlay.json",
        } and not re.fullmatch(r"candidate-[0-9]+-[0-9]+\.png", name):
            raise HTTPException(404, "미리보기 파일을 찾을 수 없습니다.")
        try:
            job = database.get_job(str(preview_id))
            if job["kind"] != "segmentation.preview" or job["status"] != "succeeded":
                raise ValueError("미리보기가 아직 완료되지 않았습니다.")
            path = preview_directory(settings, str(preview_id)) / name
            if path.is_symlink() or not path.is_file():
                raise FileNotFoundError(name)
            expected = (job.get("result") or {}).get("artifact_hashes", {}).get(name)
            digest = verified_file_sha256(path)
            if not expected or not secrets.compare_digest(digest, expected):
                raise ValueError(
                    "미리보기 파일이 변경되었습니다. 새 미리보기를 생성하세요."
                )
            headers = {"Cache-Control": "no-store"}
            if settings.segmentation_artifact_etag:
                # Checked above on every request: a 304 confirms the bytes the
                # browser holds are the verified ones.
                headers = {"Cache-Control": "private, no-cache", "ETag": f'"{digest}"'}
                if _etag_matches(request.headers.get("if-none-match"), headers["ETag"]):
                    return Response(status_code=304, headers=headers)
            return FileResponse(
                path,
                media_type="image/png"
                if name.endswith(".png")
                else "application/json"
                if name.endswith(".json")
                else "video/mp4",
                headers=headers,
            )
        except Exception as exc:
            handle_error(exc)

    @router.get("/previews/{preview_id}/candidates/{candidate_id}/thumbnail")
    def candidate_thumbnail(
        preview_id: UUID,
        candidate_id: str,
        frame_index: int = Query(ge=0, le=999_999),
        style: str = Query("tint", pattern="^(tint|fill)$"),
    ):
        """The frame where a candidate is largest: cropped around it with the mask
        tinted (confirmation queue), or ``style=fill`` only the candidate's
        pixels, zoomed in on small ones (the editor's keep-object choice)."""
        from datasetui.segmentation.thumbnails import candidate_thumbnail as render

        try:
            content = render(
                database,
                settings,
                str(preview_id),
                candidate_id,
                frame_index,
                fill=style == "fill",
            )
            return Response(
                content=content,
                media_type="image/jpeg",
                headers={"Cache-Control": "private, max-age=600"},
            )
        except Exception as exc:
            handle_error(exc)

    @router.get("/previews/{preview_id}/approval")
    def approval_state(preview_id: UUID, profile_id: UUID):
        """Read only: whether the profile's approval of this preview is still
        held (a reopened editor shows it again; no token is returned)."""
        try:
            job = database.get_job(str(preview_id))
            if job["kind"] != "segmentation.preview" or job["profile_id"] != str(profile_id):
                raise ValueError("미리보기를 만든 프로필로 조회하세요.")
            result = job["result"] or {}
            row = database.get_segmentation_approval_hashes(str(preview_id), str(profile_id))
            return {
                "approved": bool(
                    row is not None
                    and job["status"] == "succeeded"
                    and row["recipe_hash"] == result.get("recipe_hash")
                    and row["artifact_fingerprint"] == result.get("artifact_fingerprint")
                )
            }
        except Exception as exc:
            handle_error(exc)

    @router.post("/previews/{preview_id}/approve")
    def approve(preview_id: UUID, payload: PreviewApprove):
        try:
            database.get_profile(str(payload.profile_id))
            # Export re-verifies the complete source before reading it.
            job, result = verified_preview(
                database, settings, str(preview_id), verify_source=False
            )
            if result.get("selection_required"):
                raise ValueError(
                    "텍스트로 찾은 객체 후보를 선택하고 미리보기를 다시 생성하세요."
                )
            if result.get("review_blocked"):
                raise ValueError(
                    "영상 전체에서 대상 영역이 비어 있습니다. 프롬프트를 보정하세요."
                )
            if (
                job["profile_id"] != str(payload.profile_id)
                or result["recipe_hash"] != payload.recipe_hash
            ):
                raise ValueError("현재 프로필과 미리보기 설정을 확인하세요.")
            token = secrets.token_hex(32)
            database.upsert_segmentation_approval(
                str(preview_id),
                str(payload.profile_id),
                result["recipe_hash"],
                result["artifact_fingerprint"],
                hashlib.sha256(token.encode()).hexdigest(),
            )
            return {"approval_token": token}
        except Exception as exc:
            handle_error(exc)

    @router.post("/exports", status_code=202, response_model=Job)
    def export(payload: SegmentationExport):
        existing = database.get_job_for_idempotency(
            str(payload.profile_id), payload.idempotency_key
        )
        if existing is not None:
            return submit(
                "segmentation.export",
                str(payload.profile_id),
                payload.idempotency_key,
                payload.model_dump(mode="json", exclude={"idempotency_key"}),
            )
        try:
            selections = payload.previews or [payload]
            identities = set()
            for selected in selections:
                job, result = verify_approval(
                    database,
                    settings,
                    preview_id=str(selected.preview_id),
                    profile_id=str(payload.profile_id),
                    approval_token=selected.approval_token,
                    verify_source=False,
                )
                identities.add(
                    (str(job["payload"]["spec"]["dataset_id"]), result["fingerprint"])
                )
            if len(identities) != 1:
                raise ValueError("같은 원본 데이터셋의 미리보기만 함께 출력하세요.")
            from datasetui.segmentation.source import require_ready

            # The registry only: the export job hashes the complete source
            # before it copies anything.
            require_ready(database, next(iter(identities))[0])
            path = settings.nas_root / "derived" / payload.output_name
            if path.exists() or path.is_symlink():
                raise ValueError(
                    "같은 이름의 데이터셋이 있습니다. 다른 출력 이름을 입력하세요."
                )
        except Exception as exc:
            handle_error(exc)
        return submit(
            "segmentation.export",
            str(payload.profile_id),
            payload.idempotency_key,
            payload.model_dump(mode="json", exclude={"idempotency_key"}),
        )

    return router
