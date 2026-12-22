"""HTTP API (/api/v1): every HTTP route of the backend lives in this package.

Registry areas, each exposing register(router, ctx) on the router of create_router():

  system       System health, host resources and delivery capabilities.
  profiles     Researcher profiles.
  jobs         Job listing, creation, cancellation and events.
  huggingface  Hugging Face discovery, revisions, imports and deletion.
  trash        Recoverable dataset trash: list, move to trash, restore, empty.
  datasets     Dataset registry: list, rename, read files, details.
  curation     Episode flags, annotations and curation recipes (runs, snapshots).
  processing   Merge, validation runs and v2.1 conversion jobs.
  delivery     Export-gated deliveries: NAS, Hugging Face, PC (key or password).

Segmentation features, each a router of its own under /api/v1/segmentation
(create_<name>_router(database, dispatcher, settings)); they are imported by
datasetui.application, not here, so the registry routes do not load them:

  segmentation            Capabilities, catalog, frames, samples, previews, exports.
  segmentation_workflows  Workspaces, templates, batches and their review.
  robot_body              Robot body calibrations (/robot-body).
  keep_model              YOLO keep models: train, apply, retrain (/keep-models).
"""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException

from datasetui.api import (
    curation,
    datasets,
    delivery,
    huggingface,
    jobs,
    processing,
    profiles,
    system,
    trash,
)
from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    QUEUE_UNAVAILABLE,
)
from datasetui.api.huggingface import _current_pointer_matches, _hf_dataset_status
from datasetui.config import Settings
from datasetui.database import Database, DatasetNotReadyError
from datasetui.delivery.workflow import dispatch_registered_job
from datasetui.huggingface import HuggingFaceGateway
from datasetui.queueing import QueueDispatcher

logger = logging.getLogger("datasetui.api")


def create_router(
    database: Database,
    dispatcher: QueueDispatcher,
    *,
    settings: Settings | None = None,
    hf_gateway: HuggingFaceGateway | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api/v1")
    settings = settings or Settings.from_env()
    hf_gateway = hf_gateway or HuggingFaceGateway(settings.hf_read_token)

    def dispatch_job(job: dict[str, Any]) -> dict[str, Any]:
        return dispatch_registered_job(database, dispatcher, settings, job)

    def dispatch_library_job(job: dict[str, Any]) -> dict[str, Any]:
        try:
            return dispatch_job(job)
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail={"message": QUEUE_UNAVAILABLE, "job_id": job["id"]},
            ) from exc

    def dataset_job_payload(dataset_id: str) -> dict[str, str]:
        dataset = database.get_dataset(dataset_id)
        if not dataset["available"] or dataset["readiness"] != "ready":
            raise DatasetNotReadyError(dataset_id)
        return {
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "storage_area": dataset["storage_area"],
            "relative_path": dataset["relative_path"],
        }

    ctx = RouterContext(
        database=database,
        dispatcher=dispatcher,
        settings=settings,
        hf_gateway=hf_gateway,
        dispatch_job=dispatch_job,
        dispatch_library_job=dispatch_library_job,
        dataset_job_payload=dataset_job_payload,
    )
    for module in (system, profiles, jobs, huggingface, trash, datasets, curation, processing, delivery):
        module.register(router, ctx)
    return router


__all__ = ["create_router", "_current_pointer_matches", "_hf_dataset_status"]
