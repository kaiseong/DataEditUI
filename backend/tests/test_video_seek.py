"""Keyframe seeking and packet counting when slicing episode videos."""

from __future__ import annotations

import hashlib
from fractions import Fraction
from pathlib import Path

import av
import numpy as np
import pytest

import datasetui.dataset_io.video as video
from datasetui.transform_errors import CurationTransformError


@pytest.fixture(autouse=True)
def _fresh_frame_indexes():
    video._frame_indexes.clear()
    yield
    video._frame_indexes.clear()


def _image(index: int, width: int = 48, height: int = 32) -> np.ndarray:
    image = np.full((height, width, 3), (index * 7) % 256, dtype=np.uint8)
    image[:, (index * 3) % width] = 255 - image[0, 0]
    return image


def _write(
    path: Path,
    count: int,
    *,
    codec: str = "h264",
    gop: int = 8,
    timestamps: list[int] | None = None,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with av.open(str(path), "w") as container:
        stream = container.add_stream(
            "libaom-av1" if codec == "av1" else "libx264", rate=10
        )
        stream.width, stream.height = 48, 32
        stream.pix_fmt = "yuv420p"
        stream.codec_context.gop_size = gop
        stream.options = (
            {"cpu-used": "8", "crf": "30"} if codec == "av1" else {"bf": "2", "crf": "18"}
        )
        for index in range(count):
            frame = av.VideoFrame.from_ndarray(_image(index), format="rgb24")
            if timestamps is not None:
                frame.pts = timestamps[index]
                frame.time_base = Fraction(1, 10)
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)


def _decoded(path: Path) -> list[bytes]:
    with av.open(str(path)) as container:
        return [
            frame.to_ndarray(format="rgb24").tobytes()
            for frame in container.decode(video=0)
        ]


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _slice(monkeypatch, source, destination, start, end, *, seek, **kwargs):
    monkeypatch.setenv("DATASETUI_CURATION_VIDEO_SEEK", "1" if seek else "0")
    video.slice_video(source, destination, start, end, 10, end - start, **kwargs)


@pytest.mark.parametrize("codec", ["h264", "av1"])
@pytest.mark.parametrize(("start", "end"), [(0, 5), (13, 29), (40, 60), (59, 60)])
def test_seek_gives_the_same_clip_as_decoding_from_frame_zero(
    tmp_path: Path, monkeypatch, codec: str, start: int, end: int
) -> None:
    source = tmp_path / "source.mp4"
    _write(source, 60, codec=codec)
    from_zero = tmp_path / "from-zero.mp4"
    seeked = tmp_path / "seeked.mp4"
    _slice(monkeypatch, source, from_zero, start, end, seek=False, codec=codec)

    def must_not_decode_from_zero(*args, **kwargs):
        raise AssertionError("a numbered stream must start at a keyframe")

    monkeypatch.setattr(video, "_frames_from_start", must_not_decode_from_zero)
    _slice(monkeypatch, source, seeked, start, end, seek=True, codec=codec)

    assert _sha256(seeked) == _sha256(from_zero)
    assert len(_decoded(seeked)) == end - start


def test_frames_after_a_timestamp_gap_are_decoded_from_frame_zero(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "gap.mp4"
    # Two seconds pass between frames 19 and 20: the frames' timestamps no
    # longer step one frame duration at the stream's rate.
    _write(source, 40, timestamps=[i if i < 20 else i + 20 for i in range(40)])
    with av.open(str(source)) as container:
        numbering = video.frame_index(container, container.streams.video[0])
    assert len(numbering.pts) < 22

    from_zero = tmp_path / "from-zero.mp4"
    seeked = tmp_path / "seeked.mp4"
    _slice(monkeypatch, source, from_zero, 22, 30, seek=False)
    _slice(monkeypatch, source, seeked, 22, 30, seek=True)
    assert _sha256(seeked) == _sha256(from_zero)
    assert _decoded(seeked)[0] == _decoded(from_zero)[0]


def test_decoding_from_a_keyframe_checks_every_frame(tmp_path: Path) -> None:
    source = tmp_path / "source.mp4"
    _write(source, 30)
    with av.open(str(source)) as container:
        stream = container.streams.video[0]
        numbering = video.frame_index(container, stream)
        wrong = video.FrameIndex(
            numbering.packets,
            False,
            numbering.pts[:5] + numbering.pts[6:] + numbering.pts[5:6],
            numbering.keyframes,
        )
        with pytest.raises(video.SeekMismatch):
            list(video.decode_frames_at(container, stream, wrong, range(3, 9)))


def test_whole_file_copy_counts_packets_instead_of_decoding(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "episode.mp4"
    _write(source, 24)
    for seek in (True, False):
        events: list[dict] = []
        output = tmp_path / f"copy-{seek}.mp4"
        _slice(
            monkeypatch,
            source,
            output,
            0,
            24,
            seek=seek,
            codec="h264",
            expected_source_codec="h264",
            on_progress=events.append,
        )
        assert _sha256(output) == _sha256(source)
        decoding = [e for e in events if e["current_item"] == "디코딩"]
        assert (len(decoding) == 0) is seek
        assert events[-1]["current_item"] == "원본 영상 복사 (재인코딩 없음)"


def _drop_leading_packets(source: Path, target: Path, count: int) -> None:
    """``source`` remuxed without its first ``count`` packets (no decoding)."""
    with av.open(str(source)) as src, av.open(str(target), "w") as dst:
        stream = src.streams.video[0]
        output = dst.add_stream_from_template(template=stream, opaque=True)
        output.time_base = stream.time_base
        seen = 0
        for packet in src.demux(stream):
            if packet.dts is None:
                continue
            seen += 1
            if seen > count:
                packet.stream = output
                dst.mux(packet)


@pytest.mark.parametrize("suffix", [".mp4", ".mkv"])
def test_a_file_starting_on_a_non_keyframe_is_counted_by_decoding(
    tmp_path: Path, monkeypatch, suffix: str
) -> None:
    full = tmp_path / "full.mp4"
    _write(full, 24)
    cut = tmp_path / f"cut{suffix}"
    _drop_leading_packets(full, cut, 1)  # the leading keyframe
    with av.open(str(cut)) as container:
        numbering = video.frame_index(container, container.streams.video[0])
    packets = numbering.packets
    assert not numbering.flagged and numbering.pts == ()
    # The decoder drops the frames that referred to the missing keyframe.
    assert len(_decoded(cut)) < packets
    for seek in (True, False):
        video._frame_indexes.clear()
        output = tmp_path / f"copy-{seek}.mp4"
        with pytest.raises(CurationTransformError, match="frame counts"):
            _slice(
                monkeypatch,
                cut,
                output,
                0,
                packets,
                seek=seek,
                codec="h264",
                expected_source_codec="h264",
            )
        assert not output.exists()


def test_a_shard_holding_more_frames_is_reencoded_not_copied(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "shard.mp4"
    _write(source, 30)
    for seek in (True, False):
        output = tmp_path / f"first-episode-{seek}.mp4"
        _slice(
            monkeypatch,
            source,
            output,
            0,
            12,
            seek=seek,
            codec="h264",
            expected_source_codec="h264",
        )
        assert _sha256(output) != _sha256(source)
        assert len(_decoded(output)) == 12


def test_short_video_fails_and_leaves_no_partial_clip(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "short.mp4"
    _write(source, 10)
    for seek in (True, False):
        output = tmp_path / f"clip-{seek}.mp4"
        with pytest.raises(CurationTransformError, match="frame counts"):
            _slice(monkeypatch, source, output, 4, 14, seek=seek)
        assert not output.exists()


def test_one_shard_is_indexed_once_while_its_episodes_are_sliced(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "shard.mp4"
    _write(source, 60)
    calls = []
    original = video.frame_index

    def counting(container, stream):
        calls.append(1)
        return original(container, stream)

    monkeypatch.setattr(video, "frame_index", counting)
    _slice(monkeypatch, source, tmp_path / "a.mp4", 2, 18, seek=True)
    _slice(monkeypatch, source, tmp_path / "b.mp4", 20, 41, seek=True)
    assert len(calls) == 1

    _write(source, 60, gop=4)  # the same path, rewritten: a new identity
    _slice(monkeypatch, source, tmp_path / "c.mp4", 20, 41, seek=True)
    assert len(calls) == 2


def test_progress_counts_one_decode_and_one_encode_per_frame(
    tmp_path: Path, monkeypatch
) -> None:
    source = tmp_path / "source.mp4"
    _write(source, 30)
    events: list[dict] = []
    _slice(monkeypatch, source, tmp_path / "out.mp4", 10, 20, seek=True,
           on_progress=events.append)
    assert [e["completed"] for e in events] == list(range(2, 21, 2))
    assert {e["total"] for e in events} == {20}
