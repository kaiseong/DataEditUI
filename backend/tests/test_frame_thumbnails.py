"""Server JPEG thumbnails for the viewer's frame overview."""

from __future__ import annotations

import json
import os
from dataclasses import replace
from fractions import Fraction
from io import BytesIO
from pathlib import Path

import av
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from datasetui.api import create_router
from datasetui.config import Settings
from datasetui.database import Database
from datasetui.datasets import scan_storage_area
from datasetui.frame_thumbnails import (
    FrameThumbnailError,
    render_frame_thumbnail,
)
from datasetui.queueing import RecordingDispatcher

VIDEO = "videos/observation.images.top/chunk-000/file-000.mp4"
FPS = 10
FRAMES = 20  # two episodes of 10 frames in one v3 shard


def _level(index: int) -> int:
    return 10 + index * 12


def _write_video(
    path: Path, *, frames: int = FRAMES, first_pts: int = 0, size=(400, 300)
) -> None:
    """x264 with B-frames and a short GOP; frame i is a flat grey of _level(i)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    width, height = size
    with av.open(str(path), "w") as container:
        stream = container.add_stream("libx264", rate=FPS)
        stream.width, stream.height = width, height
        stream.pix_fmt = "yuv420p"
        stream.options = {"g": "4", "bf": "2", "crf": "18"}
        stream.codec_context.time_base = Fraction(1, FPS)
        for index in range(frames):
            array = np.full((height, width, 3), _level(index), dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(array, format="rgb24")
            frame.pts = first_pts + index
            frame.time_base = Fraction(1, FPS)
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)


def _grey(content: bytes) -> tuple[float, tuple[int, int]]:
    with Image.open(BytesIO(content)) as image:
        assert image.format == "JPEG"
        return float(np.asarray(image.convert("L")).mean()), image.size


def _shown(content: bytes) -> int:
    """The frame index whose grey level the thumbnail shows."""
    grey, _ = _grey(content)
    return min(range(FRAMES), key=lambda index: abs(_level(index) - grey))


def _dataset(nas_root: Path, *, ready: bool = True) -> Path:
    root = nas_root / "raw" / "lab" / "pick-cup"
    (root / "meta").mkdir(parents=True)
    (root / "meta" / "info.json").write_text(
        json.dumps(
            {
                "codebase_version": "v3.0",
                "robot_type": "rby1",
                "total_episodes": 2,
                "total_frames": FRAMES,
                "total_tasks": 1,
                "fps": FPS,
                "features": {
                    "observation.images.top": {"dtype": "video", "shape": [300, 400, 3]}
                },
            }
        ),
        encoding="utf-8",
    )
    if ready:
        (root / "data" / "chunk-000").mkdir(parents=True)
        (root / "data" / "chunk-000" / "file-000.parquet").write_bytes(b"0123")
        _write_video(root / VIDEO)
    return root


def _client(
    database: Database,
    dispatcher: RecordingDispatcher,
    nas_root: Path,
    **overrides: object,
) -> tuple[TestClient, str]:
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(nas_root, "raw", max_depth=6),
        scan_generation=generation,
    )
    dataset_id = database.list_datasets(include_missing=True)[0]["id"]
    settings = replace(Settings.from_env(), nas_root=nas_root, **overrides)
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    return TestClient(app), f"/api/v1/datasets/{dataset_id}/frame-thumbnails/{VIDEO}"


@pytest.fixture
def served(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> tuple[TestClient, str, Path]:
    nas_root = tmp_path / "nas"
    root = _dataset(nas_root)
    client, url = _client(database, dispatcher, nas_root)
    return client, url, root


def test_thumbnails_show_the_frame_a_player_shows_at_the_time(served) -> None:
    client, url, _ = served
    # Episode 1 of the shard runs from 1.0 s to 2.0 s: its first frame, the
    # frame 0.05 s before its end (what the overview asked the video for) and
    # the shard's last frame.
    expected = {"t=0": 0, "t=1.0": 10, "t=0.95": 9, "t=1.95": 19, "t=1.45": 14}
    for query, frame in expected.items():
        response = client.get(f"{url}?{query}")
        assert response.status_code == 200, query
        assert response.headers["content-type"] == "image/jpeg"
        assert _shown(response.content) == frame, query
    last = client.get(f"{url}?last=true")
    assert last.status_code == 200
    assert _shown(last.content) == FRAMES - 1
    # Scaled to fit 320 px, keeping the 4:3 picture.
    assert _grey(last.content)[1] == (320, 240)


def test_unchanged_video_revalidates_without_decoding(served, monkeypatch) -> None:
    client, url, root = served
    first = client.get(f"{url}?t=1.0")
    etag = first.headers["etag"]
    assert first.headers["cache-control"] == "private, no-cache"
    # Another frame of the same file is another thumbnail.
    assert client.get(f"{url}?t=1.1").headers["etag"] != etag
    assert client.get(f"{url}?last=true").headers["etag"] != etag

    import datasetui.frame_thumbnails as thumbnails

    def no_decode(*args, **kwargs):
        raise AssertionError("a 304 must not decode")

    monkeypatch.setattr(thumbnails, "render_frame_thumbnail", no_decode)
    unchanged = client.get(f"{url}?t=1.0", headers={"If-None-Match": etag})
    assert unchanged.status_code == 304
    assert unchanged.content == b""
    assert unchanged.headers["etag"] == etag

    # A rewritten file is another version: its thumbnail is drawn again.
    monkeypatch.undo()
    _write_video(root / VIDEO, frames=FRAMES)
    os.utime(root / VIDEO, ns=(1, 1))
    changed = client.get(f"{url}?t=1.0", headers={"If-None-Match": etag})
    assert changed.status_code == 200
    assert changed.headers["etag"] != etag


def test_requests_outside_dataset_videos_are_refused(served) -> None:
    client, url, _ = served
    base = url.removesuffix(VIDEO)
    assert client.get(url).status_code == 422  # neither t nor last
    assert client.get(f"{url}?t=1&last=true").status_code == 422
    assert client.get(f"{url}?t=-1").status_code == 422
    assert client.get(f"{base}data/chunk-000/file-000.parquet?t=0").status_code == 400
    assert client.get(f"{base}videos/missing.mp4?t=0").status_code == 404
    assert client.get(f"{base}../outside.mp4?t=0").status_code in {400, 404}
    # A time past the end shows the last frame, as a player would.
    assert _shown(client.get(f"{url}?t=60").content) == FRAMES - 1


def test_undecodable_video_answers_422_and_logs_why(served, caplog) -> None:
    client, url, root = served
    broken = root / "videos/observation.images.top/chunk-000/file-001.mp4"
    broken.write_bytes(b"not a video")
    with caplog.at_level("WARNING", logger="datasetui.api"):
        response = client.get(url.replace("file-000.mp4", "file-001.mp4") + "?t=0")
    # The overview then opens the video itself.
    assert response.status_code == 422
    assert "frame thumbnail of videos/observation.images.top/chunk-000/file-001.mp4" in caplog.text


def test_switch_off_answers_404(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    _dataset(nas_root)
    client, url = _client(database, dispatcher, nas_root, frame_thumbnails=False)
    assert client.get(f"{url}?t=0").status_code == 404


def test_dataset_not_ready_is_refused(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    _dataset(nas_root, ready=False)
    client, url = _client(database, dispatcher, nas_root)
    assert client.get(f"{url}?t=0").status_code == 409


def test_a_time_before_the_first_frame_shows_the_first_frame(tmp_path: Path) -> None:
    path = tmp_path / "late.mp4"
    _write_video(path, frames=6, first_pts=5)  # the first frame is at 0.5 s
    descriptor = os.open(path, os.O_RDONLY)
    try:
        assert _shown(render_frame_thumbnail(descriptor, 0.0)) == 0
        assert _shown(render_frame_thumbnail(descriptor, None)) == 5
    finally:
        os.close(descriptor)


def test_a_file_that_is_not_a_video_is_an_error(tmp_path: Path) -> None:
    path = tmp_path / "broken.mp4"
    path.write_bytes(b"not a video")
    descriptor = os.open(path, os.O_RDONLY)
    try:
        with pytest.raises(FrameThumbnailError):
            render_frame_thumbnail(descriptor, 0.0)
    finally:
        os.close(descriptor)
