"""Frame overview thumbnails: one frame of a registered dataset's video,
decoded on the server and sent as a small JPEG, so the viewer's frame overview
shows images instead of opening a <video> (and a range request into the same
v3 shard) per thumbnail."""

from __future__ import annotations

import hashlib
import os
from io import BytesIO
from typing import Any

# The thumbnail fits in this square (a 640x480 camera gives 320x240).
THUMBNAIL_MAX_SIDE = 320
JPEG_QUALITY = 80
# The last frame is decoded from the keyframe before this many seconds from
# the end (a file without a duration from its start).
LAST_FRAME_LEAD_SECONDS = 2.0
# A frame whose timestamp is at most this much after the asked time counts as
# shown at that time (float timestamps from the episode metadata).
TIME_TOLERANCE_SECONDS = 1e-3
# Part of every ETag: a change to how thumbnails are drawn changes this, so
# browsers holding old ones fetch the new ones.
RENDER_VERSION = "frame-thumbnail-v1"


class FrameThumbnailError(ValueError):
    """The video has no frame that can be shown for the request."""


def thumbnail_etag(file_etag: str, at: float | None) -> str:
    """ETag of one thumbnail: the file's identity, the asked frame and the
    rendering, so an unchanged file answers 304 without decoding."""
    asked = "last" if at is None else repr(float(at))
    key = f"{RENDER_VERSION}|{file_etag}|{asked}|{THUMBNAIL_MAX_SIDE}|{JPEG_QUALITY}"
    return f'"{hashlib.sha256(key.encode()).hexdigest()[:32]}"'


def render_frame_thumbnail(descriptor: int, at: float | None) -> bytes:
    """JPEG of the frame a player shows at ``at`` seconds (the last frame whose
    timestamp is not after it; the first frame when every frame is later), or
    of the video's last frame when ``at`` is None, scaled to fit
    THUMBNAIL_MAX_SIDE. ``descriptor`` is read from its start and left open."""
    import av

    with os.fdopen(descriptor, "rb", closefd=False) as file:
        file.seek(0)
        try:
            with av.open(file) as container:
                if not container.streams.video:
                    raise FrameThumbnailError("The file has no video stream")
                stream = container.streams.video[0]
                # One frame per request: no decoder threads to start.
                stream.codec_context.thread_count = 1
                frame = _frame_at(container, stream, at)
                scale = min(
                    1.0, THUMBNAIL_MAX_SIDE / max(frame.width, frame.height, 1)
                )
                image = frame.to_image(
                    width=max(1, round(frame.width * scale)),
                    height=max(1, round(frame.height * scale)),
                    interpolation="AREA",
                )
        except av.error.FFmpegError as exc:
            raise FrameThumbnailError("The video could not be decoded") from exc
    output = BytesIO()
    image.save(output, format="JPEG", quality=JPEG_QUALITY)
    return output.getvalue()


def _frame_at(container: Any, stream: Any, at: float | None) -> Any:
    time_base = stream.time_base
    if not time_base or time_base <= 0:
        raise FrameThumbnailError("The video has no timestamps")
    target = at if at is not None else _last_frame_search_start(container, stream)
    if target:
        container.seek(
            int(target / time_base), stream=stream, backward=True, any_frame=False
        )
    chosen = None
    for frame in container.decode(stream):
        if frame.pts is None:
            continue
        if at is not None and float(frame.pts * time_base) > at + TIME_TOLERANCE_SECONDS:
            # A player shows the first frame for a time before it.
            return chosen if chosen is not None else frame
        chosen = frame
    if chosen is None:
        raise FrameThumbnailError("The video has no frame there")
    return chosen


def _last_frame_search_start(container: Any, stream: Any) -> float | None:
    """Seconds LAST_FRAME_LEAD_SECONDS before the stream's end, or None when
    the file records no duration."""
    if stream.duration:
        end = float((int(stream.start_time or 0) + int(stream.duration)) * stream.time_base)
    elif container.duration:
        import av

        end = container.duration / av.time_base
    else:
        return None
    return max(0.0, end - LAST_FRAME_LEAD_SECONDS)
