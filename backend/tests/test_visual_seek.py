"""RGB statistics decode only around their sampled frames."""

from __future__ import annotations

import json
from pathlib import Path

import av
import numpy as np
import pytest

import datasetui.statistics.visual as visual
from test_episode_statistics import _write_v21_with_videos


def _rewrite(path: Path, count: int, offset: int, *, gop: int) -> None:
    path.unlink()
    with av.open(str(path), mode="w") as container:
        stream = container.add_stream("libx264", rate=10)
        stream.width, stream.height = 16, 16
        stream.pix_fmt = "yuv420p"
        stream.codec_context.gop_size = gop
        stream.options = {"bf": "2"}
        for index in range(count):
            image = np.full((16, 16, 3), (offset + index * 13) % 256, dtype=np.uint8)
            image[:, index % 16, 0] = 255
            frame = av.VideoFrame.from_ndarray(image, format="rgb24")
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)


def _dataset(tmp_path: Path, *, gop: int) -> Path:
    root = tmp_path / f"dataset-{gop}"
    # 400 frames per episode: 100 of them are sampled, about every 4th.
    _write_v21_with_videos(root, episodes=2, frames=400)
    for index, path in enumerate(sorted(root.rglob("*.mp4"))):
        _rewrite(path, 400, index * 50, gop=gop)
    return root


def _statistics(root: Path, monkeypatch, *, seek: bool):
    monkeypatch.setenv("DATASETUI_STATS_SEEK_SAMPLES", "1" if seek else "0")
    return json.dumps(
        [
            visual.recompute_visual_statistics_with_episodes(root),
            visual.recompute_visual_statistics(root),
        ],
        sort_keys=True,
    )


@pytest.mark.parametrize("gop", [2, 5, 250])
def test_seeking_to_samples_gives_the_same_statistics(
    tmp_path: Path, monkeypatch, gop: int
) -> None:
    root = _dataset(tmp_path, gop=gop)
    full = _statistics(root, monkeypatch, seek=False)

    def must_not_decode_from_zero(*args, **kwargs):
        raise AssertionError("numbered videos are decoded from keyframes")

    monkeypatch.setattr(visual, "_sampled_from_start", must_not_decode_from_zero)
    assert _statistics(root, monkeypatch, seek=True) == full


def test_short_gops_decode_far_fewer_frames(tmp_path: Path, monkeypatch) -> None:
    root = _dataset(tmp_path, gop=2)
    skipped: list[int] = []
    original = visual.decode_frames_at

    def counting(container, stream, index, wanted, on_skip=None):
        def skip():
            skipped.append(1)
            if on_skip is not None:
                on_skip()

        return original(container, stream, index, wanted, skip)

    monkeypatch.setattr(visual, "decode_frames_at", counting)
    _statistics(root, monkeypatch, seek=True)
    # Both calls measure 2 videos x 100 samples; decoding every frame up to
    # the last sample would skip 2 x 2 x 300 frames.
    assert len(skipped) < 2 * 2 * 300 / 2


def test_unnumbered_video_falls_back_to_decoding_every_frame(
    tmp_path: Path, monkeypatch
) -> None:
    root = _dataset(tmp_path, gop=5)
    full = _statistics(root, monkeypatch, seek=False)

    calls: list[str] = []
    original = visual._measure_frames

    def recording(path, indices, use_official, tick, stop, *, seek):
        calls.append("seek" if seek else "full")
        if seek:
            raise visual.SeekMismatch
        return original(path, indices, use_official, tick, stop, seek=seek)

    monkeypatch.setattr(visual, "_measure_frames", recording)
    assert _statistics(root, monkeypatch, seek=True) == full
    assert calls.count("seek") == calls.count("full") > 0


@pytest.mark.parametrize(("pinned", "workers"), [(1, 2), (2, 4), (4, 8), (12, 8)])
def test_workers_follow_the_cpus_this_process_may_use(
    monkeypatch, pinned: int, workers: int
) -> None:
    monkeypatch.delenv("DATASETUI_STATS_DECODE_WORKERS", raising=False)
    monkeypatch.setattr(
        visual.os, "sched_getaffinity", lambda pid: set(range(pinned))
    )
    monkeypatch.setattr(visual.os, "cpu_count", lambda: 64)
    assert visual._decode_workers() == workers
