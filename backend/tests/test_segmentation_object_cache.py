"""Per-object track cache: same result as one engine run, only changed objects re-tracked."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from PIL import Image

from datasetui.segmentation import engine as sam3_engine
from datasetui.segmentation.contract import RegionPrompt
from datasetui.segmentation import object_cache as sam_object_cache
from datasetui.segmentation.object_cache import propagate_objects

H = W = 16
FRAMES = 3


class _Video:
    """Each object id tracks its own box that moves one pixel per frame."""

    def __init__(self):
        self.calls = 0

    def _mask(self, obj, frame):
        mask = np.zeros((H, W), dtype=bool)
        mask[obj * 3:obj * 3 + 2, frame:frame + 4] = True
        return mask

    def handle_request(self, request):
        if request["type"] == "start_session":
            self.calls += 1
            return {"session_id": f"s{self.calls}"}
        if request["type"] == "close_session":
            return {"is_success": True}
        self.obj = request["obj_id"]
        return {"frame_index": request["frame_index"], "outputs": {
            "out_obj_ids": np.array([self.obj]), "out_probs": np.array([0.9]),
            "out_binary_masks": np.array([self._mask(self.obj_key, request["frame_index"])])}}

    def handle_stream_request(self, request):
        for frame in range(FRAMES):
            yield {"frame_index": frame, "outputs": {
                "out_obj_ids": np.array([self.obj]), "out_probs": np.array([0.5 + frame / 10]),
                "out_binary_masks": np.array([self._mask(self.obj_key, frame)])}}


class _Engine:
    """Minimal engine around _propagate_masks, counting SAM sessions."""

    def __init__(self):
        self.video = _Video()
        self.runs = []

    def propagate(self, *, video_path, prompts, frame_count, output_dir, check_lease):
        parsed = [RegionPrompt.model_validate(item) for item in prompts]
        self.runs.append(sorted({p.object_id for p in parsed}))
        video = self.video
        original = video.handle_request

        def handle(request):
            if request["type"] == "add_prompt":
                x = request["points"][0][0]
                video.obj_key = next(p.object_id for p in parsed if p.points and p.points[0].x == x)
            return original(request)

        predictor = SimpleNamespace(handle_request=handle, handle_stream_request=video.handle_stream_request)
        return sam3_engine._propagate_masks(
            predictor=predictor, video_path=video_path, prompts=parsed, frame_count=frame_count,
            target_directories=sam3_engine._prepare_output_directories(output_dir),
            checkpoint_sha256="a" * 64, check_lease=check_lease, mixed_spatial=True,
        )


def _prompts(shift=0.0):
    return [
        {"object_id": 1, "frame_index": 0, "target": "protect", "points": [{"x": 0.2 + shift, "y": 0.2, "label": 1}]},
        {"object_id": 2, "frame_index": 0, "target": "protect", "points": [{"x": 0.5, "y": 0.5, "label": 1}]},
        {"object_id": 3, "frame_index": 0, "target": "replace", "points": [{"x": 0.8, "y": 0.8, "label": 1}]},
    ]


def _masks(root: Path):
    return {
        (target, frame): np.asarray(Image.open(root / target / f"{frame:06d}.png")) > 0
        for target in ("protect", "replace") for frame in range(FRAMES)
    }


def _run(tmp_path, settings, engine, prompts, name):
    out = tmp_path / name
    out.mkdir()
    provenance = propagate_objects(
        settings, engine, identity={"dataset_fingerprint": "f" * 64, "episode_index": 0},
        video_path=tmp_path / "v.mp4", prompts=prompts, frame_count=FRAMES, output_dir=out,
        check_lease=lambda: None,
    )
    return out, provenance


def test_cached_objects_union_equals_one_engine_run(tmp_path):
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    engine = _Engine()
    whole = tmp_path / "whole"
    whole.mkdir()
    reference = engine.propagate(video_path=tmp_path / "v.mp4", prompts=_prompts(), frame_count=FRAMES,
                                 output_dir=whole, check_lease=lambda: None)
    out, provenance = _run(tmp_path, settings, engine, _prompts(), "cached")
    expected, actual = _masks(whole), _masks(out)
    assert all(np.array_equal(expected[key], actual[key]) for key in expected)
    assert {c["candidate_id"] for c in provenance["candidates"]} == {c["candidate_id"] for c in reference["candidates"]}
    assert provenance["object_cache"] == {"policy": sam_object_cache.POLICY, "tracked": [1, 2, 3], "reused": []}
    scores = json.loads((out / "scores.json").read_text())["candidates"]
    assert set(scores) == {c["candidate_id"] for c in reference["candidates"]}


def test_only_the_changed_object_is_tracked_again(tmp_path):
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    engine = _Engine()
    _run(tmp_path, settings, engine, _prompts(), "first")
    engine.runs.clear()
    _, provenance = _run(tmp_path, settings, engine, _prompts(shift=0.1), "second")
    assert engine.runs == [[1]]
    assert provenance["object_cache"]["tracked"] == [1] and provenance["object_cache"]["reused"] == [2, 3]
    engine.runs.clear()
    _run(tmp_path, settings, engine, _prompts(shift=0.1), "third")
    assert engine.runs == []  # nothing changed: no SAM at all


def test_prompts_without_object_ids_fall_back_to_one_run(tmp_path):
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    calls = []

    class Plain:
        def propagate(self, **kwargs):
            calls.append(kwargs["prompts"])
            return {"candidates": []}

    prompts = [{"frame_index": 0, "target": "protect", "text": "board"}]
    _run(tmp_path, settings, Plain(), prompts, "plain")
    assert calls == [prompts]
    assert not (tmp_path / "cache" / "segmentation-tracks").exists()


def test_auto_select_does_not_change_the_track_key(tmp_path):
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    engine = _Engine()
    _run(tmp_path, settings, engine, _prompts(), "first")
    engine.runs.clear()
    policies = [{**item, "auto_select": "best"} for item in _prompts()]
    _, provenance = _run(tmp_path, settings, engine, policies, "second")
    assert engine.runs == []
    assert provenance["object_cache"]["reused"] == [1, 2, 3]
    identity = {"dataset_fingerprint": "f" * 64, "episode_index": 0, "video_key": "cam", "frame_count": FRAMES}
    plain = sam_object_cache.object_keys(settings, identity, _prompts())
    with_policy = sam_object_cache.object_keys(settings, identity, policies)
    assert [entry[2] for entry in plain] == [entry[2] for entry in with_policy]


_VIDEO = {"video_sha256": "c" * 64, "source_start": 0, "frame_count": FRAMES, "fps": 10.0, "mixed_spatial": True}


def _run_video(tmp_path, settings, engine, prompts, name, *, fingerprint="f" * 64, video=_VIDEO):
    out = tmp_path / name
    out.mkdir()
    return propagate_objects(
        settings, engine, identity={"dataset_fingerprint": fingerprint, "episode_index": 0},
        video_path=tmp_path / "v.mp4", prompts=prompts, frame_count=FRAMES, output_dir=out,
        check_lease=lambda: None, video_identity=video,
    )


def _entries(settings):
    return sorted(path.name for path in (settings.cache_root / "segmentation-tracks").iterdir())


def test_video_keyed_tracks_survive_a_change_elsewhere_in_the_dataset(tmp_path):
    """SAM sees the clip, so another file of the dataset changing (a new
    dataset fingerprint) keeps the tracks; another source video does not."""
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    engine = _Engine()
    first = _run_video(tmp_path, settings, engine, _prompts(), "first")
    assert first["object_cache"] == {"policy": sam_object_cache.VIDEO_POLICY, "tracked": [1, 2, 3], "reused": []}
    engine.runs.clear()
    again = _run_video(tmp_path, settings, engine, _prompts(), "again", fingerprint="e" * 64)
    assert engine.runs == [] and again["object_cache"]["reused"] == [1, 2, 3]
    _run_video(tmp_path, settings, engine, _prompts(), "other", video={**_VIDEO, "video_sha256": "d" * 64})
    assert engine.runs == [[1], [2], [3]]


def test_tracks_stored_under_the_dataset_key_are_still_reused(tmp_path):
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    engine = _Engine()
    _run(tmp_path, settings, engine, _prompts(), "legacy")  # object-track-cache-v2 keys
    stored = _entries(settings)
    engine.runs.clear()
    reused = _run_video(tmp_path, settings, engine, _prompts(), "reused")
    assert engine.runs == [] and reused["object_cache"]["reused"] == [1, 2, 3]
    assert _entries(settings) == stored  # read, not moved or removed
    changed = _run_video(tmp_path, settings, engine, _prompts(shift=0.1), "changed")
    assert engine.runs == [[1]] and changed["object_cache"]["reused"] == [2, 3]
    assert set(stored) < set(_entries(settings))


def test_robot_keys_keep_the_dataset_identity():
    settings = SimpleNamespace(cache_root=Path("unused"), sam3_checkpoint_sha256="a" * 64)
    identity = {"dataset_fingerprint": "f" * 64, "episode_index": 0}
    prompts = [
        *_prompts(),
        {"object_id": 4, "frame_index": 0, "target": "protect", "source": "robot_body", "robot": {"role": "left"}},
    ]
    plain = sam_object_cache.object_keys(settings, identity, prompts, lambda items: {"urdf": "x"})
    video = sam_object_cache.object_keys(settings, identity, prompts, lambda items: {"urdf": "x"}, _VIDEO)
    robot = [entry[2] for entry in plain if entry[3] == "robot_body"]
    assert robot == [entry[2] for entry in video if entry[3] == "robot_body"]
    sam = {entry[2] for entry in plain if entry[3] == "sam"}
    assert sam.isdisjoint(entry[2] for entry in video if entry[3] == "sam")


def test_track_cache_entry_limit_comes_from_settings(tmp_path, monkeypatch):
    settings = SimpleNamespace(
        cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64, segmentation_track_cache_entries=2
    )
    _run_video(tmp_path, settings, _Engine(), _prompts(), "limited")
    assert len(_entries(settings)) == 2
    from datasetui.config import Settings

    monkeypatch.setenv("DATASETUI_SEGMENTATION_TRACK_CACHE_ENTRIES", "5000")
    assert Settings.from_env().segmentation_track_cache_entries == 5000


def test_sample_cache_keeps_its_own_root_and_grounding_masks(tmp_path):
    """Single-frame sample tracks live apart from the episode tracks and
    bring back the grounding masks later candidate choices are read from."""

    class Grounding(_Engine):
        def propagate(self, **kwargs):
            result = super().propagate(**kwargs)
            for object_id in self.runs[-1]:
                mask = np.zeros((H, W), dtype=np.uint8)
                mask[object_id, :] = 255
                Image.fromarray(mask, mode="L").save(kwargs["output_dir"] / f"grounding-{object_id}-{object_id}.png")
            return result

    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    root = tmp_path / "cache" / "segmentation-sample-tracks"
    engine = Grounding()

    def run(name, keep=10):
        out = tmp_path / name
        out.mkdir()
        propagate_objects(
            settings, engine, identity={"frame_sha256": "b" * 64}, video_path=tmp_path / "v.mp4",
            prompts=_prompts(), frame_count=FRAMES, output_dir=out, check_lease=lambda: None,
            root=root, keep=keep, grounding_masks=True,
        )
        return out

    first = run("first")
    engine.runs.clear()
    again = run("again")
    assert engine.runs == []
    names = sorted(path.name for path in first.glob("grounding-*.png"))
    assert names == ["grounding-1-1.png", "grounding-2-2.png", "grounding-3-3.png"]
    assert all((first / name).read_bytes() == (again / name).read_bytes() for name in names)
    assert not (settings.cache_root / "segmentation-tracks").exists()
    run("pruned", keep=1)
    assert len(list(root.iterdir())) == 1


def test_track_cache_usage_is_recorded_and_only_warned_about(tmp_path, monkeypatch, caplog):
    """Each new entry records its bytes; older entries and preview folders
    are measured by a stat-only walk (nothing is written into them). The size of
    the caches and previews is logged, a warning above the level, and nothing is
    deleted for it."""
    import logging
    import os

    monkeypatch.setattr(sam_object_cache, "_usage_reported", {})
    monkeypatch.setattr(sam_object_cache, "_walked_bytes", {})
    settings = SimpleNamespace(
        cache_root=tmp_path / "cache",
        jobs_root=tmp_path / "jobs",
        sam3_checkpoint_sha256="a" * 64,
        segmentation_track_cache_warn_bytes=1,
    )
    root = settings.cache_root / "segmentation-tracks"
    older = root / "older"  # stored before usage records: walked, kept as it was
    (older / "protect").mkdir(parents=True)
    (older / "protect" / "000000.png").write_bytes(b"o" * 1000)
    os.utime(older, (1_000_000, 1_000_000))
    previews = settings.jobs_root / "segmentation"
    (previews / "p1" / "instances").mkdir(parents=True)
    (previews / "p1" / "manifest.json").write_bytes(b"m" * 300)
    (previews / "p1" / "instances" / "000000.png").write_bytes(b"i" * 200)
    (previews / ".p2-staging").mkdir()  # an unpublished preview: not counted
    with caplog.at_level(logging.INFO, logger=sam_object_cache.__name__):
        _run_video(tmp_path, settings, _Engine(), _prompts(), "first")
    entries = [path for path in root.iterdir() if path.name != "older"]
    assert len(entries) == 3
    total = 0
    for entry in entries:
        record = json.loads((entry / sam_object_cache.USAGE_FILE).read_text())
        files = [path for path in entry.rglob("*") if path.is_file() and path.name != sam_object_cache.USAGE_FILE]
        assert record == {"bytes": sum(path.stat().st_size for path in files), "files": len(files)}
        total += record["bytes"]
    assert sam_object_cache.folder_usage(root) == {"entries": 4, "measured_entries": 4, "measured_bytes": total + 1000}
    assert sam_object_cache.folder_usage(previews) == {"entries": 1, "measured_entries": 1, "measured_bytes": 500}
    [warning] = [record for record in caplog.records if record.levelno == logging.WARNING]
    message = warning.getMessage()
    assert message.startswith("segmentation disk usage: track cache 4 entries")
    assert "previews 1 folders" in message and "not yet measured" not in message
    assert "TRACK_CACHE_WARN_GIB" in message and "nothing was deleted" in message
    assert older.is_dir() and not (older / sam_object_cache.USAGE_FILE).exists()
    assert older.stat().st_mtime == 1_000_000  # least-recently-used order kept

    caplog.clear()
    with caplog.at_level(logging.INFO, logger=sam_object_cache.__name__):
        _run_video(tmp_path, settings, _Engine(), _prompts(shift=0.1), "second")
    assert not caplog.records  # reported at most every USAGE_REPORT_SECONDS


def test_usage_walk_is_bounded_and_done_once_per_process(tmp_path, monkeypatch):
    """Folders without a usage record are walked only while the report's walking
    time lasts; the rest stay unmeasured until a later report. A walked size is
    kept for the process; dot folders and links to folders are not counted."""
    import os

    monkeypatch.setattr(sam_object_cache, "_walked_bytes", {})
    for name in ("a", "b"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "000000.png").write_bytes(b"x" * 10)
    (tmp_path / ".staging").mkdir()
    os.symlink(tmp_path / "a", tmp_path / "link")
    expired = sam_object_cache.time.monotonic() - 1
    assert sam_object_cache.folder_usage(tmp_path, expired) == {
        "entries": 2, "measured_entries": 0, "measured_bytes": 0
    }
    later = sam_object_cache.time.monotonic() + 60
    assert sam_object_cache.folder_usage(tmp_path, later)["measured_bytes"] == 20
    (tmp_path / "a" / "000001.png").write_bytes(b"y" * 10)  # not walked again
    assert sam_object_cache.folder_usage(tmp_path) == {"entries": 2, "measured_entries": 2, "measured_bytes": 20}


def test_usage_report_warns_on_low_free_space_and_is_info_otherwise(tmp_path, monkeypatch, caplog):
    import logging
    from collections import namedtuple

    monkeypatch.setattr(sam_object_cache, "_usage_reported", {})
    settings = SimpleNamespace(
        cache_root=tmp_path / "cache",
        sam3_checkpoint_sha256="a" * 64,
        segmentation_track_cache_warn_bytes=0,
        segmentation_min_free_bytes=10 * 1024**3,
    )
    root = settings.cache_root / "segmentation-tracks"
    root.mkdir(parents=True)
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(sam_object_cache.shutil, "disk_usage", lambda _: usage(0, 0, 9 * 1024**3))
    with caplog.at_level(logging.INFO, logger=sam_object_cache.__name__):
        sam_object_cache._report_usage(settings, root)
    [record] = caplog.records
    assert record.levelno == logging.WARNING
    assert "9.0 GiB on the disk of" in record.getMessage()
    assert "less than 10 GiB free (DATASETUI_SEGMENTATION_MIN_FREE_GIB)" in record.getMessage()

    caplog.clear()
    monkeypatch.setattr(sam_object_cache, "_usage_reported", {})
    monkeypatch.setattr(sam_object_cache.shutil, "disk_usage", lambda _: usage(0, 0, 11 * 1024**3))
    with caplog.at_level(logging.INFO, logger=sam_object_cache.__name__):
        sam_object_cache._report_usage(settings, root)
    [record] = caplog.records
    assert record.levelno == logging.INFO and "nothing was deleted" not in record.getMessage()


def test_samples_do_not_wait_for_the_usage_report(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(sam_object_cache, "_report_usage", lambda *args: calls.append(args))
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    out = tmp_path / "sample"
    out.mkdir()
    propagate_objects(
        settings, _Engine(), identity={"frame_sha256": "b" * 64}, video_path=tmp_path / "v.mp4",
        prompts=_prompts(), frame_count=FRAMES, output_dir=out, check_lease=lambda: None,
        root=sam_object_cache.sample_cache_root(settings), keep=sam_object_cache.SAMPLE_MAX_ENTRIES,
    )
    assert calls == []
    _run_video(tmp_path, settings, _Engine(), _prompts(), "episode")
    assert len(calls) == 1


def test_usage_record_counts_hard_links_once(tmp_path):
    import os

    (tmp_path / "protect").mkdir()
    (tmp_path / "protect" / "000000.png").write_bytes(b"x" * 100)
    os.link(tmp_path / "protect" / "000000.png", tmp_path / "protect" / "000001.png")
    sam_object_cache._record_usage(tmp_path)
    record = json.loads((tmp_path / sam_object_cache.USAGE_FILE).read_text())
    assert record == {"bytes": 100, "files": 1}


def test_track_cache_warning_level_comes_from_settings(monkeypatch):
    from datasetui.config import Settings

    assert Settings.from_env().segmentation_track_cache_warn_bytes == 100 * 1024**3
    monkeypatch.setenv("DATASETUI_SEGMENTATION_TRACK_CACHE_WARN_GIB", "0.5")
    assert Settings.from_env().segmentation_track_cache_warn_bytes == 512 * 1024**2
    monkeypatch.setenv("DATASETUI_SEGMENTATION_TRACK_CACHE_WARN_GIB", "0")
    assert Settings.from_env().segmentation_track_cache_warn_bytes == 0
    assert Settings.from_env().segmentation_min_free_bytes == 50 * 1024**3
    monkeypatch.setenv("DATASETUI_SEGMENTATION_MIN_FREE_GIB", "0")
    assert Settings.from_env().segmentation_min_free_bytes == 0
