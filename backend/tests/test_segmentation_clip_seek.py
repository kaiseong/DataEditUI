"""Preview clips decoded from the keyframe before the episode."""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path

import av
import numpy as np
import pytest

from datasetui.segmentation import media


def _video(path: Path, count: int, *, skip: int | None = None, gop: int = 8) -> Path:
    """x264 with B-frames and a short GOP; ``skip`` leaves out one timestamp
    (a variable frame rate stream whose decode order and timestamps disagree)."""
    with av.open(str(path), "w") as container:
        stream = container.add_stream("libx264", rate=10)
        stream.width = stream.height = 32
        stream.pix_fmt = "yuv420p"
        stream.options = {"g": str(gop), "bf": "3", "crf": "20"}
        stream.codec_context.time_base = Fraction(1, 10)
        pts = 0
        for index in range(count):
            array = np.full((32, 32, 3), (index * 7) % 256, dtype=np.uint8)
            array[:4, : index % 32] = 255
            frame = av.VideoFrame.from_ndarray(array, format="rgb24")
            if skip is not None and index == skip:
                pts += 1
            frame.pts = pts
            frame.time_base = Fraction(1, 10)
            pts += 1
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    return path


def _frames(iterator) -> list[np.ndarray]:
    return [np.array(frame) for frame in iterator]


@pytest.mark.parametrize("start", [1, 9, 40, 63])
def test_seeked_clip_equals_the_clip_decoded_from_frame_zero(tmp_path, start):
    path = _video(tmp_path / "cfr.mp4", 80)
    count = min(12, 80 - start)
    expected = _frames(media._frames_from_start(path, start, count))
    assert len(expected) == count
    seeked = _frames(media._frames_from_keyframe(path, start, count))
    assert len(seeked) == count
    assert all(np.array_equal(a, b) for a, b in zip(seeked, expected))
    assert media.stored_frame_count(path) == media.video_frame_count(path) == 80


def test_timestamp_gaps_fall_back_to_decoding_from_frame_zero(tmp_path):
    path = _video(tmp_path / "vfr.mp4", 60, skip=20)
    with pytest.raises(media._SeekMismatch):
        list(media._frames_from_keyframe(path, 30, 10))
    seeked = tmp_path / "seeked.mp4"
    plain = tmp_path / "plain.mp4"
    media.write_episode_clip(path, 30, 10, 10, seeked, lambda: None, seek=True)
    media.write_episode_clip(path, 30, 10, 10, plain, lambda: None, seek=False)
    assert all(
        np.array_equal(a, b)
        for a, b in zip(
            media.iter_video_arrays(seeked), media.iter_video_arrays(plain), strict=True
        )
    )
    # Frame 30 of the decode order, not the frame stamped 30.
    first = next(media.iter_video_arrays(plain))
    source = list(media.iter_video_arrays(path))
    assert np.abs(first.astype(int) - source[30].astype(int)).mean() < 3


def test_a_stream_that_starts_without_a_keyframe_is_decoded_from_frame_zero(tmp_path):
    """A decoder drops the frames before the first keyframe, so timestamps no
    longer number the decoded frames."""
    path = tmp_path / "cut.mp4"
    with av.open(str(path), "w") as container:
        stream = container.add_stream("libx264", rate=10)
        stream.width = stream.height = 32
        stream.pix_fmt = "yuv420p"
        stream.options = {"x264-params": "keyint=8:scenecut=0:bframes=0", "crf": "20"}
        packets = 0
        for index in range(40):
            array = np.full((32, 32, 3), (index * 7) % 256, dtype=np.uint8)
            for packet in stream.encode(av.VideoFrame.from_ndarray(array, format="rgb24")):
                packets += 1
                if packets > 1:  # leave out the opening keyframe
                    container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    with pytest.raises(media._SeekMismatch):
        list(media._frames_from_keyframe(path, 20, 5))
    outputs = []
    for seek in (True, False):
        output = tmp_path / f"clip-{seek}.mp4"
        media.write_episode_clip(path, 20, 5, 10, output, lambda: None, seek=seek)
        outputs.append(output.read_bytes())
    assert outputs[0] == outputs[1]


def test_clip_writer_output_is_the_same_with_and_without_seek(tmp_path):
    path = _video(tmp_path / "source.mp4", 70)
    outputs = {}
    for seek in (True, False):
        output = tmp_path / f"clip-{seek}.mp4"
        events = []
        size = media.write_episode_clip(
            path, 50, 15, 10, output, lambda: None, on_progress=events.append, seek=seek
        )
        assert size == (32, 32)
        assert events[-1]["completed"] == events[-1]["total"] == 15
        outputs[seek] = output.read_bytes()
    assert outputs[True] == outputs[False]
    with pytest.raises(media.SegmentationError, match="cover"):
        media.write_episode_clip(path, 65, 10, 10, tmp_path / "short.mp4", lambda: None, seek=True)


def test_clip_seek_switch(monkeypatch):
    from datasetui.config import Settings

    monkeypatch.delenv("DATASETUI_SEGMENTATION_CLIP_SEEK", raising=False)
    assert Settings.from_env().segmentation_clip_seek is True
    monkeypatch.setenv("DATASETUI_SEGMENTATION_CLIP_SEEK", "0")
    assert Settings.from_env().segmentation_clip_seek is False


@pytest.mark.parametrize(
    "name",
    [
        "DATASETUI_SEGMENTATION_EXPORT_DIRECT_DECODE",
        "DATASETUI_SEGMENTATION_EXPORT_SEEK",
        "DATASETUI_SEGMENTATION_CLIP_REUSE",
    ],
)
def test_export_and_clip_reuse_switches(monkeypatch, name):
    from datasetui.config import Settings

    field = name.removeprefix("DATASETUI_").lower()
    monkeypatch.delenv(name, raising=False)
    assert getattr(Settings.from_env(), field) is True
    monkeypatch.setenv(name, "0")
    assert getattr(Settings.from_env(), field) is False


def _indexed(iterator) -> list[tuple[int, np.ndarray]]:
    return [(index, np.array(frame)) for index, frame in iterator]


@pytest.mark.parametrize(
    "ranges",
    [
        [(0, 6)],
        [(3, 9), (9, 15)],  # contiguous: one decode goes on
        [(2, 5), (40, 52), (63, 70)],  # each range from its own keyframe
        [(75, 80)],
    ],
)
def test_range_frames_seeked_equal_the_frames_decoded_from_frame_zero(tmp_path, ranges):
    """An export decodes each approved range from the keyframe before it
    and gets the frames a decode from frame 0 gives (B-frames, GOP 8)."""
    path = _video(tmp_path / "cfr.mp4", 80)
    expected = _indexed(media.iter_range_arrays(path, ranges))
    assert [index for index, _ in expected] == [
        index for start, end in ranges for index in range(start, end)
    ]
    restarts = []
    seeked = _indexed(
        media.iter_range_arrays(path, ranges, seek=True, restart=lambda: restarts.append(1))
    )
    assert [index for index, _ in seeked] == [index for index, _ in expected]
    assert all(np.array_equal(a, b) for (_, a), (_, b) in zip(seeked, expected))
    assert restarts == []
    # The seek itself succeeded (no silent fallback to frame 0).
    direct = _indexed(media._range_frames_from_keyframes(path, ranges))
    assert [index for index, _ in direct] == [index for index, _ in expected]


def test_range_frames_fall_back_to_frame_zero_on_timestamp_gaps(tmp_path):
    path = _video(tmp_path / "vfr.mp4", 60, skip=20)
    ranges = [(5, 10), (30, 40)]
    restarts = []
    seeked = _indexed(
        media.iter_range_arrays(path, ranges, seek=True, restart=lambda: restarts.append(1))
    )
    plain = _indexed(media.iter_range_arrays(path, ranges))
    # The packet check fails before any frame is given: nothing to start over.
    assert restarts == []
    assert [index for index, _ in seeked] == [index for index, _ in plain]
    assert all(np.array_equal(a, b) for (_, a), (_, b) in zip(seeked, plain))
    with pytest.raises(ValueError, match="restart"):
        list(media.iter_range_arrays(path, ranges, seek=True))
    for invalid in ([(5, 5)], [(5, 10), (8, 12)], [(10, 12), (2, 4)], [(-1, 3)]):
        with pytest.raises(ValueError, match="sorted"):
            list(media.iter_range_arrays(path, invalid))


def test_frame_count_decodes_every_frame_without_converting_it(tmp_path):
    """The export's check of a written video still decodes every frame
    (a packet count would not), only the RGB conversion is gone."""
    from datasetui.segmentation.errors import SegmentationError

    path = _video(tmp_path / "count.mp4", 37)
    assert media.video_frame_count(path) == len(list(media.iter_video_arrays(path))) == 37
    damaged = tmp_path / "damaged.mp4"
    damaged.write_bytes(path.read_bytes()[: path.stat().st_size // 2])
    with pytest.raises(av.error.FFmpegError):
        list(media.iter_video_arrays(damaged))
    with pytest.raises(av.error.FFmpegError):
        media.video_frame_count(damaged)
    link = tmp_path / "link.mp4"
    link.symlink_to(path)
    with pytest.raises(SegmentationError):
        media.video_frame_count(link)
