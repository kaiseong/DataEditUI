"""HTTP routes for templates, batches and the object workspace."""

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query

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
from datasetui.delivery.workflow import dispatch_registered_job
from datasetui.job_results import summarize_result
from datasetui.models import Job
from datasetui.queueing import QueueDispatcher, job_queue
from datasetui.segmentation import workflows as workflow, workspace as workspace
from datasetui.segmentation.errors import SOURCE_MISMATCH_MESSAGE
from datasetui.segmentation.workflow_contract import (
    BatchApprove,
    BatchCreate,
    BatchExportCreate,
    BatchPrepare,
    BatchPreviewBind,
    BatchRerun,
    ProfileRequest,
    TemplateSave,
)
from datasetui.segmentation.workspace import (
    WorkspaceImpact,
    WorkspaceRebind,
    WorkspaceSave,
    WorkspaceScope,
)
from datasetui.transform_errors import CurationTransformError

OUTPUT_NAME_PATTERN = r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$"
# Export history rows leave out the per-preview lists of the job payload.
_EXPORT_PAYLOAD_KEYS = (
    "batch_id",
    "group_id",
    "output_name",
    "episodes",
    "include_annotations",
    "background",
    "edge_margin_px",
    "approved_only",
    "recompute_statistics",
)


def create_segmentation_workflow_router(
    database: Database, dispatcher: QueueDispatcher, settings: Settings
) -> APIRouter:
    workflow.initialize_segmentation_workflows(database)
    workspace.initialize(database)
    router = APIRouter(prefix="/api/v1/segmentation")

    def invoke(function, *args, **kwargs):
        try:
            return function(*args, **kwargs)
        except (
            DatasetNotFoundError,
            JobNotFoundError,
            ProfileNotFoundError,
            FileNotFoundError,
        ) as exc:
            raise HTTPException(
                404, not_found_detail(exc, "데이터셋, 템플릿 또는 작업을 찾을 수 없습니다.")
            ) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(
                409, IDEMPOTENCY_CONFLICT
            ) from exc
        except RecipeRevisionMismatchError as exc:
            raise HTTPException(409, SOURCE_MISMATCH_MESSAGE) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(409, DATASET_NOT_READY) from exc
        except DatasetTrashConflictError as exc:
            # Another dataset's trash move or restore holds every new job.
            raise HTTPException(409, trash_conflict_detail(exc)) from exc
        except (
            ValueError,
            ContentIntegrityError,
            CurationTransformError,
        ) as exc:
            raise HTTPException(409, refusal_detail(exc)) from exc

    @router.get("/workspace")
    def get_workspace(profile_id: UUID, dataset_id: UUID, episode_index: Annotated[int, Query(ge=0, le=999999)], video_key: Annotated[str, Query(min_length=1, max_length=240, pattern=r"^[A-Za-z0-9_.-]+$")]):
        return invoke(workspace.read_workspace, database, settings, WorkspaceScope(
            profile_id=profile_id, dataset_id=dataset_id,
            episode_index=episode_index, video_key=video_key))

    @router.put("/workspace")
    def put_workspace(payload: WorkspaceSave):
        return invoke(workspace.save_workspace, database, settings, payload)

    @router.post("/workspace/impact")
    def workspace_impact(payload: WorkspaceImpact):
        """What saving these objects would do, without saving: the approvals
        it would revoke and whether ``preview_id`` still matches them."""
        return invoke(workspace.workspace_impact, database, settings, payload)

    @router.post("/workspace/rebind")
    def workspace_rebind(payload: WorkspaceRebind):
        """Stale objects (meta/info.json changed) on an unchanged episode
        camera video: whether they can be kept, and with ``apply`` the same
        objects saved again under the current metadata revision."""
        return invoke(workspace.rebind_workspace, database, settings, payload)

    @router.get("/coverage")
    def coverage(profile_id: UUID, dataset_id: UUID):
        """Episodes of the dataset already in one of the profile's batches."""
        return invoke(
            workflow.batch_coverage, database, str(profile_id), str(dataset_id)
        )

    @router.get("/activity")
    def activity(dataset_id: UUID):
        """Read only: which profiles have templates or batches for the dataset."""
        return {
            "profiles": invoke(workflow.dataset_activity, database, str(dataset_id))
        }

    @router.get("/output-name")
    def output_name(
        name: Annotated[
            str, Query(min_length=1, max_length=96, pattern=OUTPUT_NAME_PATTERN)
        ],
    ):
        """Whether a dataset of this name can still be created (the same
        check the export request makes, before any approval is verified)."""
        if ".." in name:
            raise HTTPException(422, "출력 이름에 ..을 사용할 수 없습니다.")
        output = settings.nas_root / "derived" / name
        return {"name": name, "available": not (output.exists() or output.is_symlink())}

    @router.get("/templates")
    def templates(profile_id: UUID, archived: bool = False):
        """``archived`` lists the templates put away by "보관" instead."""
        return {
            "templates": invoke(
                workflow.list_templates, database, str(profile_id), archived=archived
            )
        }

    @router.post("/templates", status_code=201)
    def save_template(payload: TemplateSave):
        return invoke(workflow.save_template, database, settings, payload)

    @router.patch("/templates/{template_id}")
    def update_template(template_id: UUID, payload: TemplateSave):
        return invoke(
            workflow.save_template, database, settings, payload, str(template_id)
        )

    @router.post("/templates/{template_id}/archive")
    def archive_template(template_id: UUID, payload: ProfileRequest):
        invoke(
            workflow.archive_template,
            database,
            str(template_id),
            str(payload.profile_id),
        )
        return {"archived": True}

    @router.post("/templates/{template_id}/restore")
    def restore_template(template_id: UUID, payload: ProfileRequest):
        """Undo "보관": the template is listed again as it was."""
        return invoke(
            workflow.restore_template,
            database,
            str(template_id),
            str(payload.profile_id),
        )

    @router.post("/templates/{template_id}/compare")
    def compare_template(template_id: UUID, payload: TemplateSave):
        """Whether saving this would leave the template's cameras unchanged
        (step 2 warns about unsaved step 1 changes); nothing is saved."""
        return {
            "matches": invoke(
                workflow.template_matches,
                database,
                str(template_id),
                str(payload.profile_id),
                payload,
            )
        }

    @router.get("/templates/{template_id}/reuse-warnings")
    def template_reuse_warnings(
        template_id: UUID,
        profile_id: UUID,
        video_keys: Annotated[list[str] | None, Query(max_length=16)] = None,
        same_camera_setup_confirmed: bool = False,
    ):
        """The warnings a batch of these cameras would carry (objects that do
        not reach other episodes), before the batch is made."""
        template = invoke(
            workflow.get_template, database, str(template_id), str(profile_id)
        )
        return {
            "warnings": workflow.reuse_warnings(
                template,
                {
                    "video_keys": video_keys or [],
                    "same_camera_setup_confirmed": same_camera_setup_confirmed,
                },
            )
        }

    @router.get("/batches")
    def batches(
        profile_id: UUID,
        dataset_id: UUID | None = None,
        compact: bool = False,
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=workflow.BATCH_LIST_PAGE)] = workflow.BATCH_LIST_PAGE,
    ):
        """``dataset_id`` lists that dataset's batches only; ``compact`` returns
        counts (items, approvals, statuses) per batch instead of its items.
        Newest first, ``limit`` from ``offset``: a full page means older ones."""
        return {
            "batches": invoke(
                workflow.list_batches,
                database,
                str(profile_id),
                dataset_id=str(dataset_id) if dataset_id else None,
                compact=compact,
                offset=offset,
                limit=limit,
            )
        }

    @router.get("/batches/{batch_id}")
    def batch(
        batch_id: UUID,
        profile_id: UUID,
        detail: Literal["full", "summary"] = "full",
    ):
        """``detail=summary`` is for polling: status, progress and review fields
        only; open an item with the full detail."""
        return invoke(
            workflow.get_batch, database, str(batch_id), str(profile_id), detail=detail
        )

    @router.get("/batches/{batch_id}/confirm-queue")
    def confirm_queue(batch_id: UUID, profile_id: UUID):
        """Objects still waiting for a candidate choice, with their candidates."""
        return invoke(workflow.confirm_queue, database, str(batch_id), str(profile_id))

    @router.post("/batches/prepare", status_code=202, response_model=Job)
    def prepare_batch(payload: BatchPrepare):
        invoke(database.get_profile, str(payload.profile_id))
        invoke(
            workflow.get_template,
            database,
            str(payload.template_id),
            str(payload.profile_id),
        )
        if (
            database.get_job_for_idempotency(
                str(payload.profile_id), payload.idempotency_key
            )
            is None
        ):
            from datasetui.segmentation.catalog import refuse_episodes_over_frame_limit

            # From the episode metadata: a long episode is refused now, not
            # after the job hashed the whole source.
            invoke(
                refuse_episodes_over_frame_limit,
                database,
                settings,
                str(payload.dataset_id),
                payload.episode_indices,
            )

        def create():
            job, _ = database.create_job(
                kind="segmentation.batch_prepare",
                queue_name=job_queue("segmentation.batch_prepare"),
                profile_id=str(payload.profile_id),
                payload=payload.model_dump(mode="json"),
                idempotency_key=payload.idempotency_key,
            )
            dispatch_registered_job(database, dispatcher, settings, job)
            return database.get_job(job["id"])

        return invoke(create)

    @router.post("/batches", status_code=202)
    def create_batch(payload: BatchCreate):
        template = invoke(
            workflow.get_template,
            database,
            str(payload.template_id),
            str(payload.profile_id),
        )
        needs_model = any(
            camera["prompts"]
            for camera in template["cameras"]
            if camera["video_key"] in payload.video_keys
        )
        if needs_model and not (
            settings.sam3_checkpoint
            and settings.sam3_checkpoint.is_file()
            and len(settings.sam3_checkpoint_sha256) == 64
        ):
            raise HTTPException(
                503, "SAM 가중치·SHA256와 GPU 작업자를 설정해야 합니다."
            )
        return invoke(workflow.create_batch, database, dispatcher, settings, payload)

    @router.post("/batches/{batch_id}/cancel")
    def cancel(batch_id: UUID, payload: ProfileRequest):
        """Stop the batch: queued previews are cancelled, a running one stops
        safely, finished previews and approvals stay."""
        stopped = invoke(
            workflow.cancel_batch,
            database,
            dispatcher,
            str(batch_id),
            str(payload.profile_id),
        )
        return {
            **stopped,
            "batch": invoke(
                workflow.get_batch, database, str(batch_id), str(payload.profile_id)
            ),
        }

    @router.post("/batches/{batch_id}/rerun-stopped")
    def rerun_stopped(batch_id: UUID, payload: ProfileRequest):
        """Run the batch's cancelled previews ("묶음 중지" or a single cancel)
        again, each with its own request."""
        rerun = invoke(
            workflow.rerun_stopped_items,
            database,
            dispatcher,
            settings,
            str(batch_id),
            str(payload.profile_id),
        )
        return {
            "rerun": rerun,
            "batch": invoke(
                workflow.get_batch, database, str(batch_id), str(payload.profile_id)
            ),
        }

    @router.post("/batches/{batch_id}/rerun")
    def rerun(batch_id: UUID, payload: BatchRerun):
        """Run the chosen items again whose preview failed, was stopped or was
        interrupted, each with its own request; other items are skipped."""
        rerun = invoke(
            workflow.rerun_items,
            database,
            dispatcher,
            settings,
            str(batch_id),
            str(payload.profile_id),
            item_ids=[str(value) for value in payload.item_ids],
            statuses=workflow.RERUNNABLE_STATUSES,
        )
        return {
            "rerun": rerun,
            "batch": invoke(
                workflow.get_batch, database, str(batch_id), str(payload.profile_id)
            ),
        }

    @router.post("/batches/{batch_id}/retry")
    def retry(batch_id: UUID, payload: ProfileRequest):
        # An explicit retry also resumes a stopped batch's unregistered items.
        invoke(workflow.resume_batch, database, str(batch_id), str(payload.profile_id))
        invoke(
            workflow.dispatch_batch,
            database,
            dispatcher,
            settings,
            str(batch_id),
            str(payload.profile_id),
        )
        return invoke(
            workflow.get_batch, database, str(batch_id), str(payload.profile_id)
        )

    @router.post("/batches/{batch_id}/items/{item_id}/preview")
    def bind(
        batch_id: UUID,
        item_id: UUID,
        payload: BatchPreviewBind,
        detail: Literal["full", "summary"] = "full",
    ):
        return invoke(
            workflow.bind_preview,
            database,
            settings,
            str(batch_id),
            str(item_id),
            str(payload.profile_id),
            str(payload.preview_id),
            detail=detail,
        )

    @router.post("/batches/{batch_id}/items/{item_id}/approve")
    def approve(
        batch_id: UUID,
        item_id: UUID,
        payload: BatchApprove,
        detail: Literal["full", "summary"] = "full",
    ):
        return invoke(
            workflow.approve_item,
            database,
            settings,
            str(batch_id),
            str(item_id),
            str(payload.profile_id),
            payload.recipe_hash,
            detail=detail,
        )

    @router.post("/batches/{batch_id}/items/{item_id}/invalidate")
    def invalidate(batch_id: UUID, item_id: UUID, payload: ProfileRequest):
        return invoke(
            workflow.invalidate_item,
            database,
            str(batch_id),
            str(item_id),
            str(payload.profile_id),
        )

    @router.get("/batches/{batch_id}/exports", response_model=list[Job])
    def exports(batch_id: UUID, profile_id: UUID):
        """Dataset-creation jobs that included this batch, newest first."""
        jobs = invoke(
            workflow.list_batch_exports, database, str(batch_id), str(profile_id)
        )
        return [
            {
                **job,
                "payload": {
                    key: job["payload"][key]
                    for key in _EXPORT_PAYLOAD_KEYS
                    if key in job["payload"]
                },
                "result": summarize_result(job["result"]),
                "result_detail": "summary",
            }
            for job in jobs
        ]

    @router.post("/batches/{batch_id}/exports", status_code=202, response_model=Job)
    def export(batch_id: UUID, payload: BatchExportCreate):
        profile_id = str(payload.profile_id)
        batch = invoke(
            workflow.get_batch, database, str(batch_id), profile_id, detail="summary"
        )
        group_id = batch.get("group_id") if payload.scope == "group" else None
        if payload.scope == "group" and not group_id:
            raise HTTPException(409, "이 작업 묶음은 그룹에 속하지 않습니다.")
        existing = database.get_job_for_idempotency(profile_id, payload.idempotency_key)
        if existing:
            expected = {
                "batch_id": str(batch_id),
                "profile_id": profile_id,
                "output_name": payload.output_name,
                "recompute_statistics": payload.recompute_statistics,
                "episodes": payload.episodes,
                "include_annotations": payload.include_annotations,
                "background": payload.background,
                "edge_margin_px": payload.edge_margin_px,
                "approved_only": payload.approved_only,
                "group_id": group_id,
            }
            # Jobs from before an option existed lack its key.
            defaults = {"approved_only": False, "group_id": None, "edge_margin_px": None}
            if existing["kind"] != "segmentation.batch_export" or any(
                existing["payload"].get(key, defaults.get(key)) != value
                for key, value in expected.items()
            ):
                raise HTTPException(
                    409, IDEMPOTENCY_CONFLICT
                )
            job = existing
        else:
            batch_ids = (
                invoke(workflow.group_batch_ids, database, group_id, profile_id)
                if group_id
                else [str(batch_id)]
            )
            # Recorded approvals and the registry only; the export job hashes
            # the source and the previews before it reads them.
            preview_ids, approval_hashes = invoke(
                workflow.verify_export_selection,
                database,
                settings,
                batch_ids,
                profile_id,
                verify_files=False,
                approved_only=payload.approved_only,
            )
            output = settings.nas_root / "derived" / payload.output_name
            if output.exists() or output.is_symlink():
                raise HTTPException(
                    409, "같은 이름의 데이터셋이 있습니다. 다른 출력 이름을 입력하세요."
                )
            job, _ = invoke(
                database.create_job,
                kind="segmentation.batch_export",
                queue_name=job_queue("segmentation.batch_export"),
                profile_id=profile_id,
                idempotency_key=payload.idempotency_key,
                payload={
                    "profile_id": profile_id,
                    "batch_id": str(batch_id),
                    "output_name": payload.output_name,
                    "recompute_statistics": payload.recompute_statistics,
                    "episodes": payload.episodes,
                    "include_annotations": payload.include_annotations,
                    "background": payload.background,
                    "edge_margin_px": payload.edge_margin_px,
                    "approved_only": payload.approved_only,
                    **(
                        {"group_id": group_id, "batch_ids": batch_ids}
                        if group_id
                        else {}
                    ),
                    "preview_ids": preview_ids,
                    "approval_hashes": approval_hashes,
                },
            )
        try:
            if job["status"] == "queued":
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            return dispatch_registered_job(database, dispatcher, settings, job)
        except Exception as exc:
            raise HTTPException(
                503, QUEUE_UNAVAILABLE
            ) from exc

    return router
