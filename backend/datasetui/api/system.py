"""System health, host resources and delivery capabilities."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Response, status

from datasetui.api.context import RouterContext
from datasetui.huggingface import HF_NAMESPACE
from datasetui.maintenance import read_notice
from datasetui.models import SystemHealth


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    dispatcher = ctx.dispatcher
    settings = ctx.settings

    def queue_status() -> list[dict[str, Any]]:
        """Workers per queue; the adaptive pool serves the CPU queue itself.

        Informational only: missing workers never make the API unhealthy.
        """
        if not hasattr(dispatcher, "queue_workers"):
            return []
        from datasetui.resource_admission import read_pool_status

        try:
            rows = dispatcher.queue_workers()
        except Exception:
            logging.getLogger(__name__).warning("queue worker status unavailable")
            return []
        pool = read_pool_status(settings.jobs_root)
        pool_serves_cpu = bool(pool["enabled"] and pool["healthy"])
        return [
            {
                **row,
                "served": row["workers"] > 0
                or (row["queue"] == "cpu" and pool_serves_cpu),
            }
            for row in rows
        ]

    @router.get("/system/health", response_model=SystemHealth)
    def system_health(response: Response) -> dict[str, Any]:
        database_ok = False
        queue_ok = False
        try:
            database_ok = database.ping()
        except Exception:
            database_ok = False
        try:
            queue_ok = dispatcher.ping()
        except Exception:
            queue_ok = False
        if not database_ok or not queue_ok:
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {
            "ok": database_ok and queue_ok,
            "service": "datasetui-workbench",
            "database": "ok" if database_ok else "error",
            "queue": "ok" if queue_ok else "error",
            "schema_versions": database.schema_versions() if database_ok else [],
            "version": {"release": settings.release, "commit": settings.commit},
            "queues": queue_status() if queue_ok else [],
            "notice": read_notice(settings.jobs_root),
        }

    @router.get("/system/resources")
    def resource_status() -> dict[str, Any]:
        from datasetui.gpu_status import read_gpu_status
        from datasetui.resource_admission import read_pool_status

        # The GPU as the gpu-monitor service last saw it: the whole device, other
        # programs included.
        gpu, gpu_reason = read_gpu_status(settings.jobs_root)
        return {
            **read_pool_status(settings.jobs_root),
            "gpu": gpu,
            "gpu_reason": gpu_reason,
        }

    @router.get("/delivery/capabilities")
    def delivery_capabilities() -> dict[str, bool | str]:
        return {
            "hf_upload_configured": bool(
                settings.hf_write_token or settings.hf_upload_configured
            ),
            "hf_namespace": HF_NAMESPACE,
            "hf_delete_configured": bool(
                settings.hf_write_token or settings.hf_upload_configured
            ),
            "pc_password_configured": bool(settings.credential_redis_url),
        }
