"""Video decoding/encoding and frame I/O shared by sample, preview and export."""

from __future__ import annotations

from collections.abc import Callable
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.job_progress import report_progress
from datasetui.segmentation.errors import SegmentationError


MAX_IMAGE_PIXELS = 16_000_000


# x264/x265 reorder at most 16 frames: past that many packets after the clip,
# no frame of the clip can still appear in decode order.
_REORDER_PACKETS = 16


class _SeekMismatch(Exception):
    """The stream's timestamps do not number its frames 0, 1, 2, ...; the
    clip is decoded from frame 0 instead."""


def write_episode_clip(
    source_path: Path,
    start: int,
    count: int,
    fps: float,
    output_path: Path,
    check_lease: Callable[[], None],
    *,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    current_item: str | None = None,
    seek: bool = False,
) -> tuple[int, int]:
    """Re-encode frames start..start+count-1 of ``source_path``.

    Frame i is the i-th decoded frame. ``seek`` (DATASETUI_SEGMENTATION_CLIP_SEEK)
    starts decoding at the keyframe before ``start`` when the timestamps
    number the frames exactly that way, and decodes from frame 0 otherwise.
    """
    if seek and start > 0:
        try:
            return _write_clip(
                _frames_from_keyframe(source_path, start, count),
                count, fps, output_path, check_lease, on_progress, current_item,
            )
        except _SeekMismatch:
            output_path.unlink(missing_ok=True)
    return _write_clip(
        _frames_from_start(source_path, start, count),
        count, fps, output_path, check_lease, on_progress, current_item,
    )


def _frames_from_start(path: Path, start: int, count: int):
    """Frames start..start+count-1, decoding from frame 0 and converting only
    the frames of the clip."""
    for _, frame in _range_frames_from_start(path, [(start, start + count)]):
        yield frame


def _frames_from_keyframe(path: Path, start: int, count: int):
    """Frames start..start+count-1, decoding from the keyframe before start
    (_range_frames_from_keyframes). Raises _SeekMismatch when a check fails."""
    for _, frame in _range_frames_from_keyframes(path, [(start, start + count)]):
        yield frame


def iter_range_arrays(
    path: Path,
    ranges: list[tuple[int, int]],
    *,
    seek: bool = False,
    restart: Callable[[], None] | None = None,
):
    """``(index, frame)`` of every frame inside ``ranges`` (sorted, disjoint
    ``(start, end)`` pairs, end excluded); frame i is the i-th decoded frame
    and only these frames are converted to RGB.

    ``seek`` (DATASETUI_SEGMENTATION_EXPORT_SEEK) decodes each range from the
    keyframe before it under the checks of the preview clip's seek, and from
    frame 0 when they fail. A check can fail after frames were given: then
    ``restart()`` is called (the caller drops what it made from them) and
    every frame is given again, decoded from frame 0.
    """
    if any(start < 0 or start >= end for start, end in ranges) or any(
        left[1] > right[0] for left, right in zip(ranges, ranges[1:])
    ):
        raise ValueError("Frame ranges must be sorted, disjoint and not empty")
    if seek and ranges:
        if restart is None:
            raise ValueError("A seeking range decode needs restart")
        given = False
        try:
            for item in _range_frames_from_keyframes(path, ranges):
                given = True
                yield item
            return
        except _SeekMismatch:
            if given:
                restart()
    yield from _range_frames_from_start(path, ranges)


def _range_frames_from_start(path: Path, ranges: list[tuple[int, int]]):
    """(index, frame) inside ``ranges``, decoding from frame 0."""
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    if not ranges:
        return
    import av

    end = ranges[-1][1]
    position = 0
    container = av.open(str(path))
    try:
        for index, frame in enumerate(container.decode(video=0)):
            if index >= end:
                break
            while ranges[position][1] <= index:
                position += 1
            if index >= ranges[position][0]:
                yield index, frame.to_ndarray(format="rgb24")
    finally:
        container.close()


def _range_frames_from_keyframes(path: Path, ranges: list[tuple[int, int]]):
    """(index, frame) inside ``ranges``, each range decoded from the keyframe
    before its start (a range that starts where the last one ended continues
    the decode instead).

    The packets up to the last range's end are read once, without decoding:
    the first must be a keyframe (a decoder drops frames before one) and their
    timestamps must be exactly 0, 1, 2, ... frame durations, none discarded
    or corrupt, so that the frame with timestamp index i is the i-th decoded
    frame. Every decoded frame is checked against that numbering again.
    Raises _SeekMismatch when a check fails.
    """
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    end = ranges[-1][1]
    container = av.open(str(path))
    try:
        stream = container.streams.video[0]
        rate = float(stream.average_rate or stream.base_rate or 0)
        time_base = float(stream.time_base)
        if rate <= 0 or time_base <= 0:
            raise _SeekMismatch
        start_pts = int(stream.start_time or 0)
        index_of: dict[int, int] = {}
        for packet in container.demux(stream):
            if packet.size == 0:
                continue
            if (
                packet.pts is None
                or packet.is_discard
                or packet.is_corrupt
                or int(packet.pts) in index_of
                or (not index_of and not packet.is_keyframe)
            ):
                raise _SeekMismatch
            index_of[int(packet.pts)] = round(
                (int(packet.pts) - start_pts) * time_base * rate
            )
            if len(index_of) >= end + _REORDER_PACKETS:
                break
        if sorted(index_of.values())[:end] != list(range(end)):
            raise _SeekMismatch
        pts_of = {index: pts for pts, index in index_of.items()}
        frames = None
        expected = None
        for start, stop in ranges:
            if expected != start:
                if frames is not None:
                    frames.close()
                container.seek(
                    pts_of[start], stream=stream, backward=True, any_frame=False
                )
                frames = container.decode(stream)
                expected = start
            for frame in frames:
                index = index_of.get(int(frame.pts)) if frame.pts is not None else None
                if index is None:
                    raise _SeekMismatch
                if index < start:
                    continue
                if index != expected:
                    raise _SeekMismatch
                yield index, frame.to_ndarray(format="rgb24")
                expected += 1
                if expected == stop:
                    break
            else:
                raise _SeekMismatch
    finally:
        container.close()


def _write_clip(
    frames,
    count: int,
    fps: float,
    output_path: Path,
    check_lease: Callable[[], None],
    on_progress: Callable[[dict[str, Any]], None] | None,
    current_item: str | None,
) -> tuple[int, int]:
    output = None
    stream = None
    written = 0
    width = height = 0
    report_progress(
        on_progress,
        stage="read",
        completed=0,
        total=count,
        unit="frames",
        current_item=current_item,
        force=True,
    )
    try:
        for array in frames:
            if output is None:
                height, width = array.shape[:2]
                if width * height > MAX_IMAGE_PIXELS:
                    raise SegmentationError("Video frame exceeds the image pixel limit")
                output, stream = open_video_writer(output_path, fps, width, height)
            encode_frame(output, stream, array)
            written += 1
            report_progress(
                on_progress,
                stage="read",
                completed=written,
                total=count,
                unit="frames",
                current_item=current_item,
            )
            if written % 32 == 0:
                check_lease()
    finally:
        if output is not None and stream is not None:
            close_video_writer(output, stream)
    if written != count:
        raise SegmentationError("Source video does not cover the full episode")
    return width, height


def iter_video_arrays(path: Path):
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    container = av.open(str(path))
    try:
        for frame in container.decode(video=0):
            yield frame.to_ndarray(format="rgb24")
    finally:
        container.close()


def decode_frame(path: Path, index: int) -> np.ndarray:
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    container = av.open(str(path))
    try:
        stream = container.streams.video[0]
        rate = float(stream.average_rate or stream.base_rate or 0)
        time_base = float(stream.time_base)
        if rate <= 0 or time_base <= 0:
            raise SegmentationError("Video timing metadata is unavailable")
        start_pts = int(stream.start_time or 0)
        target_pts = start_pts + int((index / rate) / time_base)
        container.seek(target_pts, stream=stream, backward=True, any_frame=False)
        for frame in container.decode(stream):
            if frame.pts is None:
                continue
            frame_index = round((int(frame.pts) - start_pts) * time_base * rate)
            if frame_index == index:
                return frame.to_ndarray(format="rgb24")
            if frame_index > index:
                break
    finally:
        container.close()
    raise SegmentationError("Video frame is unavailable")


def video_frame_count(path: Path) -> int:
    """Frames that decode from ``path``. Every frame is decoded, so a frame
    that does not decode still fails the count, but none is converted to RGB
    (a container or packet count would not check that the frames decode)."""
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    with av.open(str(path)) as container:
        return sum(1 for _ in container.decode(video=0))


def stored_frame_count(path: Path) -> int:
    """Frames the container stores (MP4 sample count), else its video packets
    counted without decoding; only the decoded frames are checked elsewhere."""
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    with av.open(str(path)) as container:
        stream = container.streams.video[0]
        if stream.frames > 0:
            return int(stream.frames)
        return sum(
            1
            for packet in container.demux(stream)
            if packet.size > 0 and not packet.is_discard
        )


def open_video_writer(path: Path, fps: float, width: int, height: int):
    import av

    path.parent.mkdir(parents=True, exist_ok=True)
    container = av.open(str(path), mode="w")
    stream = container.add_stream("libx264", rate=Fraction(str(fps)))
    stream.width = width
    stream.height = height
    stream.pix_fmt = "yuv420p"
    return container, stream


def encode_frame(container: Any, stream: Any, array: np.ndarray) -> None:
    import av

    frame = av.VideoFrame.from_ndarray(
        np.asarray(array, dtype=np.uint8), format="rgb24"
    )
    for packet in stream.encode(frame):
        container.mux(packet)


def close_video_writer(container: Any, stream: Any) -> None:
    for packet in stream.encode():
        container.mux(packet)
    container.close()


def png_bytes(image: Image.Image) -> bytes:
    from io import BytesIO

    output = BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()
