"""Dataset registry: list, rename, read files, details."""

from __future__ import annotations

import logging
import os
from typing import Any, Literal

import anyio
from fastapi import APIRouter, Header, HTTPException, Query, Request, Response, status
from fastapi.responses import StreamingResponse

from datasetui.api.context import RouterContext
from datasetui.api.messages import (
    DATASET_NOT_FOUND,
    DATASET_NOT_READY,
)
from datasetui.database import DatasetNameConflictError, DatasetNotFoundError
from datasetui.dataset_files import (
    DatasetFilePathError,
    DatasetFileUnavailableError,
    DatasetRangeError,
    iter_open_file,
    open_dataset_file,
    parse_byte_range,
    video_element_range,
)
from datasetui.models import (
    Dataset,
    DatasetCounts,
    DatasetReadiness,
    DatasetUpdate,
    DatasetUsage,
    DatasetUsageRequest,
    DerivedDataset,
    StorageArea,
)


logger = logging.getLogger("datasetui.api")


class DatasetFileStreamingResponse(StreamingResponse):
    def __init__(self, descriptor: int, *args: Any, **kwargs: Any) -> None:
        self._dataset_file_descriptor = descriptor
        super().__init__(*args, **kwargs)

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            os.close(self._dataset_file_descriptor)


def register(router: APIRouter, ctx: RouterContext) -> None:
    database = ctx.database
    settings = ctx.settings

    @router.get("/datasets", response_model=list[Dataset])
    def list_datasets(
        storage_area: StorageArea | None = None,
        readiness: DatasetReadiness | None = None,
        include_missing: bool = False,
        limit: int = Query(default=100, ge=1, le=500),
        sort: Literal["name_asc", "name_desc", "newest", "oldest"] = "name_asc",
        q: str | None = Query(default=None, max_length=160),
        offset: int = Query(default=0, ge=0),
        missing_only: bool = False,
    ) -> list[dict[str, Any]]:
        return database.list_datasets(
            storage_area=storage_area,
            readiness=readiness,
            include_missing=include_missing,
            limit=limit,
            sort=sort,
            query=q,
            offset=offset,
            missing_only=missing_only,
        )

    # Registered before /datasets/{dataset_id} so "counts" is not an id.
    @router.get("/datasets/counts", response_model=DatasetCounts)
    def count_datasets(
        storage_area: StorageArea | None = None,
        readiness: DatasetReadiness | None = None,
        include_missing: bool = False,
        q: str | None = Query(default=None, max_length=160),
        missing_only: bool = False,
    ) -> dict[str, int]:
        return database.count_datasets(
            storage_area=storage_area,
            readiness=readiness,
            include_missing=include_missing,
            query=q,
            missing_only=missing_only,
        )

    # POST only to carry up to 500 ids; it reads and changes nothing.
    @router.post("/datasets/usage", response_model=list[DatasetUsage])
    def dataset_usage(payload: DatasetUsageRequest) -> list[dict[str, Any]]:
        return database.dataset_usage(payload.dataset_ids)

    @router.get(
        "/datasets/{dataset_id}/derived", response_model=list[DerivedDataset]
    )
    def derived_datasets(
        dataset_id: str, limit: int = Query(default=20, ge=1, le=100)
    ) -> list[dict[str, Any]]:
        """Datasets made from this one, newest first (read-only)."""
        try:
            database.get_dataset(dataset_id, include_trashed=True)
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        return database.derived_datasets(dataset_id, limit=limit)

    @router.patch("/datasets/{dataset_id}", response_model=Dataset)
    def update_dataset(dataset_id: str, payload: DatasetUpdate) -> dict[str, Any]:
        try:
            return database.update_dataset_name(
                dataset_id,
                name=payload.name,
                expected_name=payload.expected_name,
            )
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        except DatasetNameConflictError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="데이터셋 이름이 다른 곳에서 변경되었습니다. 새로고침 후 다시 시도해 주세요.",
            ) from exc

    @router.api_route(
        "/datasets/{dataset_id}/files/{file_path:path}",
        methods=["GET", "HEAD"],
        response_class=StreamingResponse,
    )
    def read_dataset_file(
        dataset_id: str,
        file_path: str,
        request: Request,
        range_header: str | None = Header(default=None, alias="Range"),
    ) -> Response:
        try:
            dataset = database.get_dataset(dataset_id)
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
        if not dataset["available"]:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND)
        if dataset["readiness"] != "ready":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=DATASET_NOT_READY,
            )

        try:
            opened = open_dataset_file(
                nas_root=settings.nas_root,
                storage_area=dataset["storage_area"],
                dataset_relative_path=dataset["relative_path"],
                requested_path=file_path,
            )
        except DatasetFilePathError as exc:
            raise HTTPException(
                status_code=400, detail="Invalid dataset file path"
            ) from exc
        except DatasetFileUnavailableError as exc:
            raise HTTPException(
                status_code=404, detail="데이터셋 파일을 찾을 수 없습니다. 데이터셋이 바뀌었을 수 있으니 화면을 새로 고치세요."
            ) from exc

        # With the ETag the browser keeps the file but asks again every time
        # (no-cache): an unchanged file costs a 304 without a body.
        validators = (
            {"ETag": opened.etag, "Cache-Control": "private, no-cache"}
            if settings.dataset_file_etag
            else {"Cache-Control": "private, no-store"}
        )
        if settings.dataset_file_etag:
            if _etag_listed(request.headers.get("if-none-match"), opened.etag):
                os.close(opened.descriptor)
                return Response(
                    status_code=status.HTTP_304_NOT_MODIFIED,
                    headers={"Accept-Ranges": "bytes", **validators},
                )
            if_range = request.headers.get("if-range")
            if if_range is not None and if_range.strip() != opened.etag:
                # The client's copy is another version: send the whole file.
                range_header = None

        try:
            requested_range = parse_byte_range(range_header, opened.size)
        except DatasetRangeError:
            os.close(opened.descriptor)
            return Response(
                status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes */{opened.size}",
                    **validators,
                },
            )

        # A <video> element gets a long range in parts and asks again
        # (DATASETUI_DATASET_VIDEO_RANGE_BYTES); every other request keeps
        # the range it asked for.
        requested_range = video_element_range(
            requested_range,
            fetch_destination=request.headers.get("sec-fetch-dest"),
            content_type=opened.content_type,
            limit=settings.dataset_video_range_bytes,
        )

        selected_start = requested_range.start if requested_range else 0
        selected_length = requested_range.length if requested_range else opened.size
        headers = {
            "Accept-Ranges": "bytes",
            **validators,
            "Content-Length": str(selected_length),
            "X-Content-Type-Options": "nosniff",
        }
        response_status = status.HTTP_206_PARTIAL_CONTENT if requested_range else 200
        if requested_range:
            headers["Content-Range"] = (
                f"bytes {requested_range.start}-{requested_range.end}/{opened.size}"
            )

        if request.method == "HEAD":
            os.close(opened.descriptor)
            return Response(
                status_code=response_status,
                media_type=opened.content_type,
                headers=headers,
            )

        return DatasetFileStreamingResponse(
            opened.descriptor,
            iter_open_file(
                opened.descriptor,
                start=selected_start,
                length=selected_length,
            ),
            status_code=response_status,
            media_type=opened.content_type,
            headers=headers,
        )

    # At most two thumbnails decode at once (on the shared thread pool); a
    # request waiting for its turn waits on the event loop, not on a thread.
    thumbnail_decodes = anyio.Semaphore(2)

    @router.get("/datasets/{dataset_id}/frame-thumbnails/{file_path:path}")
    async def frame_thumbnail(
        dataset_id: str,
        file_path: str,
        request: Request,
        t: float | None = Query(default=None, ge=0, le=10_000_000),
        last: bool = False,
    ) -> Response:
        """JPEG of the frame a player shows at ``t`` seconds of a dataset
        video, or of its last frame (``last``): the viewer's frame overview."""
        from datasetui.frame_thumbnails import (
            FrameThumbnailError,
            render_frame_thumbnail,
            thumbnail_etag,
        )

        if not settings.frame_thumbnails:
            raise HTTPException(status_code=404, detail="프레임 썸네일 기능이 서버에서 꺼져 있습니다.")
        if (t is None) == (not last):
            raise HTTPException(status_code=422, detail="Give t or last")
        if not file_path.lower().endswith(".mp4"):
            raise HTTPException(status_code=400, detail="Not a dataset video")

        def open_video() -> Any:
            try:
                dataset = database.get_dataset(dataset_id)
            except DatasetNotFoundError as exc:
                raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc
            if not dataset["available"]:
                raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND)
            if dataset["readiness"] != "ready":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=DATASET_NOT_READY,
                )
            try:
                return open_dataset_file(
                    nas_root=settings.nas_root,
                    storage_area=dataset["storage_area"],
                    dataset_relative_path=dataset["relative_path"],
                    requested_path=file_path,
                )
            except DatasetFilePathError as exc:
                raise HTTPException(
                    status_code=400, detail="Invalid dataset file path"
                ) from exc
            except DatasetFileUnavailableError as exc:
                raise HTTPException(
                    status_code=404, detail="데이터셋 파일을 찾을 수 없습니다. 데이터셋이 바뀌었을 수 있으니 화면을 새로 고치세요."
                ) from exc

        opened = await anyio.to_thread.run_sync(open_video)
        at = None if last else t
        try:
            headers = {
                "ETag": thumbnail_etag(opened.etag, at),
                "Cache-Control": "private, no-cache",
                "X-Content-Type-Options": "nosniff",
            }
            if _etag_listed(request.headers.get("if-none-match"), headers["ETag"]):
                return Response(
                    status_code=status.HTTP_304_NOT_MODIFIED, headers=headers
                )
            async with thumbnail_decodes:
                # Paging on before its turn came: skip the decode.
                if await request.is_disconnected():
                    return Response(status_code=status.HTTP_204_NO_CONTENT)
                content = await anyio.to_thread.run_sync(
                    render_frame_thumbnail, opened.descriptor, at
                )
        except FrameThumbnailError as exc:
            # The overview falls back to the video; the log tells why.
            logger.warning(
                "frame thumbnail of %s in dataset %s failed: %s",
                file_path,
                dataset_id,
                exc.__cause__ or exc,
            )
            raise HTTPException(
                status_code=422, detail="Video frame is unavailable"
            ) from exc
        finally:
            os.close(opened.descriptor)
        return Response(content=content, media_type="image/jpeg", headers=headers)

    @router.get("/datasets/{dataset_id}", response_model=Dataset)
    def get_dataset(dataset_id: str) -> dict[str, Any]:
        try:
            return database.get_dataset(dataset_id)
        except DatasetNotFoundError as exc:
            raise HTTPException(status_code=404, detail=DATASET_NOT_FOUND) from exc


def _etag_listed(header: str | None, etag: str) -> bool:
    """If-None-Match: "*" or the file's tag among the listed ones (weak
    comparison, so a W/ prefix still matches)."""
    if not header:
        return False
    return any(
        candidate.strip() == "*" or candidate.strip().removeprefix("W/") == etag
        for candidate in header.split(",")
    )
