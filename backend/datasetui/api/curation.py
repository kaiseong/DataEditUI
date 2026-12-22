"""Episode flags, annotations and curation recipes (runs, snapshots)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Response, status

from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    DATASET_NOT_FOUND,
    DATASET_NOT_READY,
    FLAG_CONFLICT,
    PROFILE_NOT_FOUND,
    QUEUE_UNAVAILABLE,
    RECIPE_NOT_FOUND,
    RECIPE_REVISION_CHANGED,
    refusal_detail,
)
from datasetui.database import (
    IDEMPOTENCY_CONFLICT_MESSAGE,
    AnnotationRevisionConflictError,
    DatasetNotFoundError,
    DatasetNotReadyError,
    DuplicateRecipeNameError,
    FlagRevisionConflictError,
    IdempotencyConflictError,
    ProfileNotFoundError,
    RecipeNotFoundError,
    RecipeRevisionMismatchError,
)
from datasetui.dataset_io.files import (
    decode_json_object,
    read_regular_bytes,
    safe_dataset_root,
)
from datasetui.dataset_io.source import DatasetSource
from datasetui.datasets import MAX_INFO_BYTES
from datasetui.models import (
    CurationRecipe,
    CurationRecipeCreate,
    CurationRecipeSnapshot,
    CurationRecipeSnapshotCreate,
    CurationRecipeUpdate,
    CurationRunCreate,
    EpisodeAnnotations,
    EpisodeAnnotationsPut,
    EpisodeFlagPatch,
    EpisodeFlags,
    Job,
    RelativeScratch,
    TrimPreview,
    TrimPreviewRequest,
)
from datasetui.queueing import job_queue
from datasetui.transform_errors import CurationTransformError

logger = logging.getLogger("datasetui.api")


def _size(size: int) -> str:
    """``size`` as the UI's formatBytes shows it (1024-based, "GB" labels), so
    a refusal names the same numbers as the estimate next to the field."""
    units = ("B", "KB", "MB", "GB", "TB")
    value = float(max(0, size))
    unit = 0
    while value >= 1024 and unit < len(units) - 1:
        value /= 1024
        unit += 1
    digits = 0 if unit == 0 or value >= 100 else 1
    return f"{value:,.{digits}f} {units[unit]}"


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    dispatch_job = ctx.dispatch_job
    settings = ctx.settings

    def dataset_source(dataset_id: str) -> DatasetSource:
        """A ready dataset's files, for read-only checks before a run."""
        try:
            dataset = database.get_dataset(dataset_id)
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        if not dataset["available"] or dataset["readiness"] != "ready":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            )
        try:
            root = safe_dataset_root(
                settings.nas_root, dataset["storage_area"], dataset["relative_path"]
            )
            info = decode_json_object(
                read_regular_bytes(root / "meta" / "info.json", max_bytes=MAX_INFO_BYTES)
            )
            return DatasetSource(root, info)
        except (CurationTransformError, OSError, ValueError, KeyError) as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="데이터셋 파일을 읽지 못했습니다. 새로 확인한 뒤 다시 시도해 주세요.",
            ) from exc

    def relative_scratch_refusal(snapshot: dict[str, Any]) -> str | None:
        """Why a Relative run of ``snapshot`` (a dry run's, so a refused run
        leaves no snapshot behind) cannot fit the scratch limit, before its job
        copies anything; None when it fits or cannot be estimated yet (the
        job checks again once it knows the trimmed lengths)."""
        from datasetui.curation.materialize import relative_scratch_needs
        from datasetui.relative.actions import scratch_limit_bytes

        try:
            needs = relative_scratch_needs(settings, snapshot)
            limit = scratch_limit_bytes()
        except (CurationTransformError, OSError, ValueError, KeyError) as exc:
            logger.warning("relative scratch estimate unavailable: %s", exc)
            return None
        required = max(needs, default=0)
        if required <= limit:
            return None
        return (
            f"Relative Action 통계 계산에 임시 공간 {_size(required)}가 필요해 "
            f"한도 {_size(limit)}를 넘습니다. Action chunk 길이를 줄이거나 "
            "에피소드를 나눠 실행해 주세요."
        )

    @router.get(
        "/datasets/{dataset_id}/relative-scratch", response_model=RelativeScratch
    )
    def get_relative_scratch(dataset_id: str) -> dict[str, Any]:
        """The inputs of the Relative scratch estimate shown next to the
        chunk length: the limit and every episode's recorded length."""
        from datasetui.curation.writer import metadata_lengths
        from datasetui.relative.actions import scratch_limit_bytes

        source = dataset_source(dataset_id)
        indices = sorted(source.episode_metadata)
        lengths = metadata_lengths(source, indices)
        try:
            limit = scratch_limit_bytes()
        except CurationTransformError as exc:
            raise HTTPException(status_code=503, detail=refusal_detail(exc)) from exc
        return {
            "limit_bytes": limit,
            "episode_lengths": (
                dict(zip(indices, lengths, strict=True)) if lengths is not None else {}
            ),
        }

    @router.post("/datasets/{dataset_id}/trim-preview", response_model=TrimPreview)
    def preview_dataset_trim(
        dataset_id: str, payload: TrimPreviewRequest
    ) -> dict[str, Any]:
        """Trim ranges of a few episodes as a run would cut them. Read-only:
        nothing is written and no job is created."""
        from datasetui.curation.trim import preview_trim

        source = dataset_source(dataset_id)
        return {
            "episodes": preview_trim(
                source,
                payload.trim_config.model_dump(mode="json"),
                payload.episode_indices,
            )
        }

    @router.get("/datasets/{dataset_id}/flags", response_model=EpisodeFlags)
    def get_episode_flags(dataset_id: str, profile_id: str) -> dict[str, Any]:
        try:
            return database.get_episode_flags(
                dataset_id=dataset_id, profile_id=profile_id
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc

    @router.patch("/datasets/{dataset_id}/flags", response_model=EpisodeFlags)
    def update_episode_flags(
        dataset_id: str, payload: EpisodeFlagPatch
    ) -> dict[str, Any]:
        try:
            return database.update_episode_flags(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                expected_revision=payload.expected_revision,
                changes=[change.model_dump() for change in payload.changes],
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc
        except FlagRevisionConflictError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=FLAG_CONFLICT,
            ) from exc
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc

    @router.get(
        "/datasets/{dataset_id}/annotations/{episode_index}",
        response_model=EpisodeAnnotations,
    )
    def get_episode_annotations(
        dataset_id: str, episode_index: int, profile_id: str
    ) -> dict[str, Any]:
        try:
            return database.get_episode_annotations(
                dataset_id=dataset_id,
                profile_id=profile_id,
                episode_index=episode_index,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc

    @router.put(
        "/datasets/{dataset_id}/annotations/{episode_index}",
        response_model=EpisodeAnnotations,
    )
    def replace_episode_annotations(
        dataset_id: str, episode_index: int, payload: EpisodeAnnotationsPut
    ) -> dict[str, Any]:
        try:
            return database.replace_episode_annotations(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                episode_index=episode_index,
                expected_revision=payload.expected_revision,
                task_override=payload.task_override,
                atoms=[atom.model_dump(mode="json") for atom in payload.atoms],
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc
        except AnnotationRevisionConflictError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="다른 창이나 다른 사용자가 주석을 먼저 바꿨습니다. 화면을 새로 고쳐 최신 주석을 불러온 뒤 다시 저장하세요.",
            ) from exc
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc

    @router.get("/datasets/{dataset_id}/recipes", response_model=list[CurationRecipe])
    def list_curation_recipes(
        dataset_id: str,
        profile_id: str,
        include_archived: bool = False,
        include_other_revisions: bool = False,
    ) -> list[dict[str, Any]]:
        try:
            return database.list_curation_recipes(
                dataset_id=dataset_id,
                profile_id=profile_id,
                include_archived=include_archived,
                include_other_revisions=include_other_revisions,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc

    @router.post(
        "/datasets/{dataset_id}/recipes",
        response_model=CurationRecipe,
        status_code=status.HTTP_201_CREATED,
    )
    def create_curation_recipe(
        dataset_id: str, payload: CurationRecipeCreate
    ) -> dict[str, Any]:
        try:
            return database.create_curation_recipe(
                dataset_id=dataset_id,
                profile_id=payload.profile_id,
                name=payload.name,
                selection_mode=payload.selection_mode,
                operation=payload.operation,
                trim_config=payload.trim_config.model_dump(mode="json"),
                include_annotations=payload.include_annotations,
                relative_action=payload.relative_action.model_dump(mode="json"),
                split_config=payload.split_config.model_dump(mode="json"),
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except ProfileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=PROFILE_NOT_FOUND) from exc
        except DatasetNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            ) from exc
        except DuplicateRecipeNameError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A recipe with this name already exists",
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.patch("/recipes/{recipe_id}", response_model=CurationRecipe)
    def update_curation_recipe(
        recipe_id: str, payload: CurationRecipeUpdate
    ) -> dict[str, Any]:
        try:
            return database.update_curation_recipe(
                recipe_id,
                profile_id=payload.profile_id,
                name=payload.name,
                selection_mode=payload.selection_mode,
                operation=payload.operation,
                trim_config=(
                    payload.trim_config.model_dump(mode="json")
                    if payload.trim_config is not None
                    else None
                ),
                include_annotations=payload.include_annotations,
                relative_action=(
                    payload.relative_action.model_dump(mode="json")
                    if payload.relative_action is not None
                    else None
                ),
                split_config=(
                    payload.split_config.model_dump(mode="json")
                    if payload.split_config is not None
                    else None
                ),
                archived=payload.archived,
            )
        except (RecipeNotFoundError, ProfileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail=RECIPE_NOT_FOUND) from exc
        except DuplicateRecipeNameError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A recipe with this name already exists",
            ) from exc
        except (DatasetNotReadyError, RecipeRevisionMismatchError) as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The recipe belongs to a different dataset revision",
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.post(
        "/recipes/{recipe_id}/runs",
        response_model=Job,
        status_code=status.HTTP_202_ACCEPTED,
    )
    def run_curation_recipe(
        recipe_id: str, payload: CurationRunCreate, response: Response
    ) -> dict[str, Any]:
        def matching_existing_job(existing: dict[str, Any]) -> dict[str, Any]:
            if existing["kind"] != "curation.materialize":
                raise IdempotencyConflictError(
                    IDEMPOTENCY_CONFLICT_MESSAGE
                )
            existing_snapshot = database.get_curation_snapshot(
                existing["payload"].get("snapshot_id", "")
            )
            if (
                existing_snapshot["recipe_id"] != recipe_id
                or existing["payload"].get("output_name") != payload.output_name
            ):
                raise IdempotencyConflictError(
                    IDEMPOTENCY_CONFLICT_MESSAGE
                )
            return existing

        try:
            existing = database.get_job_for_idempotency(
                payload.profile_id, payload.idempotency_key
            )
            if existing is not None:
                existing = matching_existing_job(existing)
                if existing["status"] == "queued":
                    existing = dispatch_job(existing)
                response.status_code = status.HTTP_200_OK
                return existing
            refusal = relative_scratch_refusal(
                database.snapshot_curation_recipe(
                    recipe_id, profile_id=payload.profile_id, dry_run=True
                )
            )
            if refusal is not None:
                raise ValueError(refusal)
            snapshot = database.snapshot_curation_recipe(
                recipe_id, profile_id=payload.profile_id
            )
            internal_payload = {
                "snapshot_id": snapshot["id"],
                "output_name": payload.output_name,
            }
            try:
                job, created = database.create_job(
                    kind="curation.materialize",
                    queue_name=job_queue("curation.materialize"),
                    profile_id=payload.profile_id,
                    payload=internal_payload,
                    idempotency_key=payload.idempotency_key,
                )
            except IdempotencyConflictError:
                raced_job = database.get_job_for_idempotency(
                    payload.profile_id, payload.idempotency_key
                )
                if raced_job is None:
                    raise
                job = matching_existing_job(raced_job)
                created = False
            if created:
                database.record_curation_run(
                    job_id=job["id"],
                    snapshot_id=snapshot["id"],
                    output_name=payload.output_name,
                )
            elif job["status"] != "queued":
                response.status_code = status.HTTP_200_OK
                return job
            job = dispatch_job(job)
            if not created:
                response.status_code = status.HTTP_200_OK
            return job
        except (RecipeNotFoundError, ProfileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail=RECIPE_NOT_FOUND) from exc
        except (DatasetNotReadyError, RecipeRevisionMismatchError) as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=RECIPE_REVISION_CHANGED,
            ) from exc
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=refusal_detail(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("failed to dispatch curation run")
            if "job" in locals():
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=QUEUE_UNAVAILABLE,
            ) from exc

    @router.post(
        "/recipes/{recipe_id}/snapshots",
        response_model=CurationRecipeSnapshot,
        status_code=status.HTTP_201_CREATED,
    )
    def snapshot_curation_recipe(
        recipe_id: str, payload: CurationRecipeSnapshotCreate
    ) -> dict[str, Any]:
        try:
            return database.snapshot_curation_recipe(
                recipe_id, profile_id=payload.profile_id
            )
        except (RecipeNotFoundError, ProfileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail=RECIPE_NOT_FOUND) from exc
        except (DatasetNotReadyError, RecipeRevisionMismatchError) as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=RECIPE_REVISION_CHANGED,
            ) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
