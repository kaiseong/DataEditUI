"""Video codec probing, encoder selection and exact frame-range slicing."""

from __future__ import annotations

import os
import stat
import threading
from bisect import bisect_right
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

from datasetui.config import _enabled
from datasetui.dataset_io.files import copy_open_regular_file
from datasetui.job_progress import ProgressCallback, report_progress
from datasetui.transform_errors import CurationTransformError


class SeekMismatch(Exception):
    """Decoding from a keyframe did not give the frames the stream's
    timestamps promised; the caller decodes from frame 0 instead."""


@dataclass(frozen=True)
class FrameIndex:
    """A video stream's frames, read from its packets without decoding.

    ``packets`` counts the non-empty packets; ``flagged`` is set when one has
    no timestamp, repeats one, or is marked discard or corrupt. ``pts[i]`` is
    the timestamp of frame i for every frame below ``len(pts)``: the first
    packet is a keyframe and those frames' timestamps are exactly 0, 1, 2, ...
    frame durations, so the frame with timestamp index i is the i-th decoded
    frame. ``keyframes`` are the indices of those frames stored as keyframes.
    """

    packets: int
    flagged: bool
    pts: tuple[int, ...]
    keyframes: tuple[int, ...]


def frame_index(container: Any, stream: Any) -> FrameIndex:
    """Demux every packet of ``stream`` (no decoding) into a FrameIndex."""
    rate = float(stream.average_rate or stream.base_rate or 0)
    time_base = float(stream.time_base or 0)
    start_pts = int(stream.start_time or 0)
    packets = 0
    flagged = False
    first_is_keyframe: bool | None = None
    index_of: dict[int, int] = {}
    keyframe_pts: list[int] = []
    for packet in container.demux(stream):
        if packet.size == 0:
            continue
        packets += 1
        if (
            packet.pts is None
            or packet.is_discard
            or packet.is_corrupt
            or int(packet.pts) in index_of
        ):
            flagged = True
            continue
        pts = int(packet.pts)
        if first_is_keyframe is None:
            first_is_keyframe = bool(packet.is_keyframe)
        index_of[pts] = (
            round((pts - start_pts) * time_base * rate)
            if rate > 0 and time_base > 0
            else -1
        )
        if packet.is_keyframe:
            keyframe_pts.append(pts)
    if flagged or not first_is_keyframe:
        return FrameIndex(packets, flagged, (), ())
    numbered: list[int] = []
    for expected, (pts, index) in enumerate(
        sorted(index_of.items(), key=lambda item: item[1])
    ):
        if index != expected:
            break
        numbered.append(pts)
    keyframes = sorted(
        index_of[pts] for pts in keyframe_pts if 0 <= index_of[pts] < len(numbered)
    )
    return FrameIndex(packets, False, tuple(numbered), tuple(keyframes))


def decode_frames_at(
    container: Any,
    stream: Any,
    index: FrameIndex,
    wanted: Iterable[int],
    on_skip: Callable[[], None] | None = None,
) -> Iterator[tuple[int, Any]]:
    """(i, frame) for every wanted frame index (ascending, below ``len(index.pts)``).

    Decoding starts at the keyframe at or before the first wanted frame and
    seeks again only when a keyframe lies between the decoder's position and
    the next wanted frame, so the frames between samples are not decoded.
    Every decoded frame must carry the timestamp of the next frame in that
    numbering; anything else raises SeekMismatch. ``on_skip`` runs for every
    decoded frame that is not wanted (a progress or cancellation check).
    """
    index_of = {pts: frame for frame, pts in enumerate(index.pts)}
    keyframes = index.keyframes
    frames: Iterator[Any] | None = None
    position = 0  # the frame the decoder yields next
    for target in wanted:
        if target < position or target >= len(index.pts):
            raise ValueError("wanted frames must ascend within the numbered frames")
        nearest = bisect_right(keyframes, target) - 1
        if nearest < 0:
            raise SeekMismatch
        keyframe = keyframes[nearest]
        seeking = frames is None or keyframe > position
        if seeking:
            container.seek(
                index.pts[keyframe], stream=stream, backward=True, any_frame=False
            )
            frames = container.decode(stream)
            position = keyframe
        assert frames is not None
        for frame in frames:
            current = index_of.get(int(frame.pts)) if frame.pts is not None else None
            if current is None:
                raise SeekMismatch
            if seeking and current < position:
                if on_skip is not None:
                    on_skip()
                continue  # a frame before the keyframe the seek returned to
            seeking = False
            if current != position:
                raise SeekMismatch
            position += 1
            if current == target:
                yield current, frame
                break
            if on_skip is not None:
                on_skip()
        else:
            raise SeekMismatch


_FRAME_INDEX_ENTRIES = 8
_frame_indexes: OrderedDict[tuple[Any, ...], FrameIndex] = OrderedDict()
_frame_indexes_lock = threading.Lock()


def _cached_frame_index(
    container: Any, stream: Any, path: Path, metadata: os.stat_result
) -> FrameIndex:
    """frame_index, kept for the few files a job slices one episode after
    another (a v3 shard holds many episodes), keyed on the file's identity."""
    key = (
        str(path),
        metadata.st_dev,
        metadata.st_ino,
        metadata.st_size,
        metadata.st_mtime_ns,
        metadata.st_ctime_ns,
    )
    with _frame_indexes_lock:
        cached = _frame_indexes.get(key)
        if cached is not None:
            _frame_indexes.move_to_end(key)
            return cached
    built = frame_index(container, stream)
    with _frame_indexes_lock:
        _frame_indexes[key] = built
        while len(_frame_indexes) > _FRAME_INDEX_ENTRIES:
            _frame_indexes.popitem(last=False)
    return built


def curation_video_seek() -> bool:
    """DATASETUI_CURATION_VIDEO_SEEK (on by default)."""
    return _enabled("DATASETUI_CURATION_VIDEO_SEEK")


class _ClipEncoder:
    """Encodes decoded frames into ``destination`` as they arrive (pts 0, 1,
    2, ...), with an encoder opened for the first frame's size and pixel
    format; a failed or short clip leaves no file behind."""

    def __init__(
        self,
        destination: Path,
        codec: str,
        fps: float,
        expected_frames: int,
        report: Callable[..., None],
    ) -> None:
        self.destination = destination
        self.codec = codec
        self.frame_rate = Fraction(str(fps)).limit_denominator(1_000_000)
        self.expected_frames = expected_frames
        self.report = report

    def __call__(self, frames: Iterable[tuple[int, Any]]) -> None:
        import av

        output = None
        stream = None
        written = 0
        time_base = 1 / self.frame_rate
        try:
            for _, frame in frames:
                if output is None:
                    source_format = frame.format.name
                    encoder = video_encoder(
                        self.codec,
                        width=frame.width,
                        height=frame.height,
                        pixel_format=source_format,
                    )
                    output = av.open(str(self.destination), mode="w")
                    stream = output.add_stream(encoder, rate=self.frame_rate)
                    stream.width = frame.width
                    stream.height = frame.height
                    stream.pix_fmt = compatible_pixel_format(encoder, source_format)
                    stream.options = video_encoder_options(encoder)
                    stream.thread_count = max(1, min(4, os.cpu_count() or 1))
                    stream.time_base = time_base
                frame.pts = written
                frame.time_base = time_base
                for packet in stream.encode(frame):
                    output.mux(packet)
                written += 1
                self.report(written * 2, "인코딩")
            if written != self.expected_frames:
                raise CurationTransformError("Video and data frame counts do not match")
            for packet in stream.encode():
                output.mux(packet)
        except BaseException:
            if output is not None:
                output.close()
                output = None
            self.destination.unlink(missing_ok=True)
            raise
        finally:
            if output is not None:
                output.close()


def slice_video(
    source: Path,
    destination: Path,
    start_frame: int,
    end_frame: int,
    fps: float,
    expected_frames: int,
    *,
    codec: str = "h264",
    expected_source_codec: str | None = None,
    on_progress: ProgressCallback | None = None,
    progress_base: int = 0,
    progress_total: int | None = None,
    current_item: str | None = None,
) -> None:
    """Write frames start_frame..end_frame-1 of ``source`` (frame i is the i-th
    decoded frame) to ``destination``, re-encoded with ``codec``.

    With a source codec (``expected_source_codec``) a file that holds exactly
    the requested frames is copied unchanged instead. Frames go to the encoder
    as they are decoded. DATASETUI_CURATION_VIDEO_SEEK (on by default) starts
    decoding at the keyframe before start_frame when the timestamps number the
    frames exactly (FrameIndex), and counts a whole-file copy's frames from its
    packets instead of decoding them when every packet is such a frame;
    otherwise every frame from frame 0 is decoded.
    """
    try:
        import av  # noqa: F401
    except ImportError as exc:
        raise CurationTransformError("Video transform support is unavailable") from exc
    try:
        descriptor = os.open(
            source, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
        )
    except OSError as exc:
        raise CurationTransformError("Source episode video is unavailable") from exc
    total = progress_total or expected_frames * 2

    def report(completed: int, label: str, *, force: bool = False) -> None:
        report_progress(
            on_progress,
            stage="video",
            completed=progress_base + completed,
            total=total,
            unit="frame_operations",
            current_item=f"{current_item} · {label}" if current_item else label,
            force=force,
        )

    try:
        source_metadata = os.fstat(descriptor)
        if not stat.S_ISREG(source_metadata.st_mode):
            raise CurationTransformError("Source episode video is unavailable")
        with os.fdopen(descriptor, "rb", closefd=False) as file:
            index = None
            if curation_video_seek():
                with _source_video(file, expected_source_codec) as (container, stream):
                    index = _cached_frame_index(
                        container, stream, source, source_metadata
                    )
            if (
                expected_source_codec is not None
                and start_frame == 0
                and end_frame == expected_frames
                and _holds_exactly(file, expected_source_codec, index, end_frame, report)
            ):
                copy_open_regular_file(
                    descriptor, destination, source_metadata=source_metadata
                )
                report(expected_frames * 2, "원본 영상 복사 (재인코딩 없음)", force=True)
                return
            encode = _ClipEncoder(destination, codec, fps, expected_frames, report)
            if index is not None and end_frame <= len(index.pts):
                try:
                    with _source_video(file, expected_source_codec) as (
                        container,
                        stream,
                    ):
                        encode(
                            decode_frames_at(
                                container, stream, index, range(start_frame, end_frame)
                            )
                        )
                    return
                except SeekMismatch:
                    pass
            with _source_video(file, expected_source_codec) as (container, stream):
                encode(_frames_from_start(container, stream, start_frame, end_frame))
    finally:
        os.close(descriptor)


@contextmanager
def _source_video(
    file: Any, expected_source_codec: str | None
) -> Iterator[tuple[Any, Any]]:
    """The source's video stream, read from the start of ``file``."""
    import av

    file.seek(0)
    container = av.open(file)
    try:
        if not container.streams.video:
            raise CurationTransformError("Source episode video has no video stream")
        stream = container.streams.video[0]
        if (
            expected_source_codec is not None
            and normalize_video_codec(stream.name) != expected_source_codec
        ):
            raise CurationTransformError(
                "Source video codec changed while the trim was running"
            )
        yield container, stream
    finally:
        container.close()


def _holds_exactly(
    file: Any,
    expected_source_codec: str,
    index: FrameIndex | None,
    frames: int,
    report: Callable[..., None],
) -> bool:
    """Whether the file holds exactly ``frames`` frames: counted from its
    packets when every packet is a numbered frame from a leading keyframe
    (FrameIndex), else by decoding up to one frame more. A file that starts
    on a non-keyframe has packets the decoder drops, so only decoding counts
    its frames."""
    if index is not None and not index.flagged and len(index.pts) == index.packets:
        return index.packets == frames
    count = 0
    with _source_video(file, expected_source_codec) as (container, stream):
        for _ in container.decode(stream):
            count += 1
            if count > frames:
                return False
            report(count, "디코딩")
    return count == frames


def _frames_from_start(
    container: Any, stream: Any, start_frame: int, end_frame: int
) -> Iterator[tuple[int, Any]]:
    for index, frame in enumerate(container.decode(stream)):
        if index >= end_frame:
            return
        if index >= start_frame:
            yield index, frame


def probe_video_codec(path: Path) -> str:
    try:
        import av
    except ImportError as exc:
        raise CurationTransformError("Video transform support is unavailable") from exc
    try:
        descriptor = os.open(
            path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
        )
    except OSError as exc:
        raise CurationTransformError("Source episode video is unavailable") from exc
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            raise CurationTransformError("Source episode video is unavailable")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            container = av.open(stream)
            try:
                if not container.streams.video:
                    raise CurationTransformError(
                        "Source episode video has no video stream"
                    )
                return normalize_video_codec(container.streams.video[0].name)
            finally:
                container.close()
    finally:
        os.close(descriptor)


def normalize_video_codec(name: str) -> str:
    normalized = name.lower().replace("_", "-")
    aliases = {
        "av1": "av1",
        "libdav1d": "av1",
        "libaom-av1": "av1",
        "libsvtav1": "av1",
        "h264": "h264",
        "avc1": "h264",
        "libx264": "h264",
        "hevc": "hevc",
        "h265": "hevc",
        "hev1": "hevc",
        "hvc1": "hevc",
        "libx265": "hevc",
        "vp9": "vp9",
        "libvpx-vp9": "vp9",
    }
    try:
        return aliases[normalized]
    except KeyError as exc:
        raise CurationTransformError(
            f"Source video codec is not supported for trimming: {name}"
        ) from exc


def video_encoder(
    codec: str,
    *,
    width: int | None = None,
    height: int | None = None,
    pixel_format: str | None = None,
) -> str:
    try:
        import av
    except ImportError as exc:
        raise CurationTransformError("Video transform support is unavailable") from exc
    candidates = {
        "av1": ("libsvtav1", "libaom-av1"),
        "h264": ("libx264",),
        "hevc": ("libx265",),
        "vp9": ("libvpx-vp9",),
    }.get(codec, ())
    for candidate in candidates:
        if candidate == "libsvtav1" and (
            (width is not None and width < 64)
            or (height is not None and height < 64)
            or (pixel_format is not None and not pixel_format.startswith("yuv420p"))
        ):
            continue
        try:
            encoder = av.codec.Codec(candidate, "w")
        except (ValueError, av.error.FFmpegError):
            continue
        if pixel_format is not None and pixel_format not in {
            item.name for item in (encoder.video_formats or [])
        }:
            continue
        return candidate
    raise CurationTransformError(
        f"No encoder is available to preserve source video codec: {codec}"
    )


def compatible_pixel_format(encoder: str, source_format: str) -> str:
    import av

    codec = av.codec.Codec(encoder, "w")
    supported = {item.name for item in (codec.video_formats or [])}
    if source_format in supported:
        return source_format
    raise CurationTransformError(
        f"Encoder cannot preserve source pixel format {source_format}: {encoder}"
    )


def update_video_feature_codec(feature: dict[str, Any], codec: str) -> None:
    dotted_settings = {
        "video.crf",
        "video.encoder",
        "video.fast_decode",
        "video.g",
        "video.preset",
    }
    plain_settings = {"crf", "encoder", "fast_decode", "g", "preset"}
    for location in ("info", "video_info"):
        details = feature.get(location)
        if details is None and location == "info":
            details = feature.setdefault(location, {})
        if isinstance(details, dict):
            for name in dotted_settings:
                details.pop(name, None)
            details["video.codec"] = codec
    video = feature.get("video")
    if isinstance(video, dict):
        for name in plain_settings:
            video.pop(name, None)
        video["codec"] = codec
    for name in dotted_settings:
        feature.pop(name, None)
    feature["video.codec"] = codec


def video_encoder_options(encoder: str) -> dict[str, str]:
    if encoder == "libsvtav1":
        return {"preset": "8", "crf": "30"}
    if encoder == "libaom-av1":
        return {"cpu-used": "8", "crf": "30", "row-mt": "1"}
    if encoder == "libx265":
        return {"preset": "medium", "crf": "28"}
    if encoder == "libvpx-vp9":
        return {"cpu-used": "4", "crf": "30", "b": "0"}
    return {}
