from __future__ import annotations

from collections.abc import Sequence
from contextlib import asynccontextmanager
import asyncio
import logging
import time

import anyio

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from datasetui.api import create_router
from datasetui.api.keep_model import create_keep_model_router
from datasetui.api.robot_body import create_robot_body_router
from datasetui.api.segmentation import create_segmentation_router
from datasetui.api.segmentation_workflows import create_segmentation_workflow_router
from datasetui.config import Settings
from datasetui.database import Database
from datasetui.queueing import QueueDispatcher


def create_application(
    *,
    database: Database,
    dispatcher: QueueDispatcher,
    allowed_origins: Sequence[str],
    settings: Settings | None = None,
) -> FastAPI:
    configured = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(_application):
        from datasetui.delivery.workflow import recover_workflows
        from datasetui.segmentation.workflows import recover_segmentation_batches

        async def reconcile():
            while True:
                try:
                    await asyncio.to_thread(
                        recover_workflows, database, dispatcher, configured
                    )
                except Exception:
                    logging.getLogger(__name__).warning(
                        "workflow reconciliation delayed"
                    )
                try:
                    await asyncio.to_thread(
                        recover_segmentation_batches, database, dispatcher, configured
                    )
                except Exception:
                    logging.getLogger(__name__).warning("segmentation reconciliation delayed")
                await asyncio.sleep(5)

        task = asyncio.create_task(reconcile())
        try:
            yield
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    application = FastAPI(title="DatasetUI backend", lifespan=lifespan)

    slow_request_seconds = (settings or Settings.from_env()).slow_request_seconds

    @application.middleware("http")
    async def log_slow_requests(request: Request, call_next):
        # Even a small request (dataset list, a 7 KB parquet) can take seconds.
        # Log it with the sync-handler thread-pool state so a stalled NAS read
        # can be told apart from an exhausted pool.
        started = time.monotonic()
        response = await call_next(request)
        elapsed = time.monotonic() - started
        if elapsed >= slow_request_seconds:
            pool = anyio.to_thread.current_default_thread_limiter().statistics()
            logging.getLogger("datasetui.api").warning(
                "slow request %s %s -> %s in %.1fs (threads busy %d/%d, waiting %d)",
                request.method,
                request.url.path,
                response.status_code,
                elapsed,
                pool.borrowed_tokens,
                pool.total_tokens,
                pool.tasks_waiting,
            )
        return response

    @application.middleware("http")
    async def protect_workbench_origin(request: Request, call_next):
        if request.url.path.startswith("/api/v1/"):
            origin = request.headers.get("origin")
            if origin and origin not in allowed_origins:
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Origin is not allowed"},
                )
        return await call_next(request)

    application.state.datasetui_database = database
    application.state.datasetui_dispatcher = dispatcher
    application.include_router(create_router(database, dispatcher, settings=settings))
    for create_feature_router in (
        create_segmentation_router,
        create_segmentation_workflow_router,
        create_robot_body_router,
        create_keep_model_router,
    ):
        application.include_router(create_feature_router(database, dispatcher, configured))

    @application.get("/api/health")
    def health() -> dict[str, object]:
        # Liveness for the container healthcheck and the proxy; touches no dataset or queue.
        return {"ok": True, "service": "datasetui"}

    application.add_middleware(
        CORSMiddleware,
        allow_origins=list(allowed_origins),
        allow_methods=["GET", "HEAD", "POST", "PATCH"],
        allow_headers=["Content-Type", "Range"],
    )
    return application
