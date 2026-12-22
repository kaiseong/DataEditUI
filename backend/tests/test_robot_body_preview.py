from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from datasetui.robot_body import calibration, profiles  # noqa: E402
from datasetui.robot_body.detect import DetectionResult  # noqa: E402
from datasetui.robot_body.fuse import Detection  # noqa: E402
from datasetui.robot_body.urdf import Robot  # noqa: E402
from datasetui.segmentation.export import export_preview  # noqa: E402
from datasetui.segmentation.preview import create_preview  # noqa: E402
from robot_body_fixtures import (  # noqa: E402
    FakeCalibrationRenderer,
    register_robot_dataset,
    toy_profile,
    write_synthetic_urdf,
)

W, H = 48, 64  # wrist stream of the fixture


class FakeSamEngine:
    """Writes one SAM-style track (instances + candidate) covering the top-right corner."""

    def __init__(self):
        self.calls = 0

    def propagate(self, *, video_path, prompts, frame_count, output_dir, check_lease, on_progress=None):
        self.calls += 1
        import av

        with av.open(str(video_path)) as container:
            frame = next(container.decode(video=0))
            width, height = frame.width, frame.height
        cid = f"{prompts[0]['object_id']}-1"
        (output_dir / "instances" / cid).mkdir(parents=True)
        for target in ("replace", "protect"):
            (output_dir / target).mkdir(exist_ok=True)
        mask = np.zeros((height, width), dtype=np.uint8)
        mask[:8, width - 8 :] = 255
        for index in range(frame_count):
            Image.fromarray(mask, mode="L").save(output_dir / "instances" / cid / f"{index:06d}.png")
            Image.fromarray(mask, mode="L").save(output_dir / "protect" / f"{index:06d}.png")
            Image.fromarray(np.zeros_like(mask), mode="L").save(output_dir / "replace" / f"{index:06d}.png")
            check_lease()
        Image.fromarray(mask, mode="L").save(output_dir / f"candidate-{cid}.png")
        (output_dir / "scores.json").write_text(json.dumps({"frame_count": frame_count, "candidates": {cid: [0.9] * frame_count}}))
        return {
            "engine": "fake-sam",
            "checkpoint_sha256": "a" * 64,
            "frame_count": frame_count,
            "prompt_count": len(prompts),
            "session_count": 1,
            "dimensions": {"width": width, "height": height},
            "mask_values": [0, 255],
            "targets": ["replace", "protect"],
            "candidate_fallbacks": [],
            "anchor_checks": [],
            "candidates": [{
                "candidate_id": cid, "object_id": prompts[0]["object_id"], "sam_object_id": 1, "target": "protect",
                "frame_index": 0, "area_pixels": 64, "artifact_name": f"candidate-{cid}.png",
                "requires_selection": False, "visible_ranges": [[0, frame_count - 1]], "detection_score": 0.9,
                "score_source": "text_detection", "detection_frame_index": 0, "manually_refined": False,
            }],
        }


class FakeImageDetector:
    """Stands in for Sam3ImageDetector: one instance in the top-left on every frame."""

    opened = 0
    released: list[bool] = []

    def __init__(self, settings, threshold=0.3):
        self.checkpoint_sha256 = "b" * 64

    def open(self, check_lease):
        type(self).opened += 1
        return self

    def detect(self, rgb, prompt="robotic arm"):
        height, width = rgb.shape[:2]
        label = np.zeros((height, width), dtype=np.uint8)
        label[4:24, 10:38] = 1
        return DetectionResult(label=label, detections=[Detection(1, 0.9, int(label.sum()))])

    def release(self, *, succeeded):
        type(self).released.append(succeeded)


class TrackRenderer(FakeCalibrationRenderer):
    """Rendered other arm (label 2) at the top-centre; torso (3) along the right edge."""

    def label(self, q, T_cam_from_base, *, poses=None):
        label = np.zeros((self.intrinsics.height, self.intrinsics.width), dtype=np.uint8)
        label[2:26, 8:40] = 2
        label[30:, 44:] = 3
        return label


@pytest.fixture
def environment(tmp_path, monkeypatch):
    urdf = write_synthetic_urdf(tmp_path / "assets")
    profile = toy_profile()
    monkeypatch.setitem(profiles.ROBOT_PROFILES, profile.id, profile)
    monkeypatch.setattr("datasetui.robot_body.urdf.load_robot", lambda settings, profile: Robot(urdf))
    monkeypatch.setattr("datasetui.robot_body.episode._default_renderer", lambda robot, profile, intrinsics: TrackRenderer(intrinsics))
    monkeypatch.setattr("datasetui.robot_body.detect.Sam3ImageDetector", FakeImageDetector)
    # in-process detection by default so the fake's open/release counters are observable;
    # the child-process path is covered by test_robot_track_detects_in_a_child_process
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "0")
    monkeypatch.setenv("DATASETUI_ROBOT_DETECTOR", "robot_body_fixtures:SpawnFakeDetector")
    FakeImageDetector.opened = 0
    FakeImageDetector.released = []
    settings, database, root, dataset = register_robot_dataset(tmp_path)
    user = database.create_profile("Robot")
    payload = {
        "profile_id": user["id"], "idempotency_key": "cal", "dataset_id": dataset["id"], "fingerprint": dataset["fingerprint"],
        "robot_profile_id": "toy", "torso_deg": [0.0], "head_deg": [],
        "cameras": {"head": "observation.images.top", "left_wrist": "observation.images.left", "right_wrist": "observation.images.right"},
        "sampling": {"max_lut_frames": 600, "lut_stride": 1, "refine_frames": 6, "dense_bin_frames": 10},
    }
    job, _ = database.create_job(kind=calibration.CALIBRATION_KIND, queue_name="gpu", profile_id=user["id"], payload=payload, idempotency_key="cal")
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    result = calibration.run_calibration(
        database, settings, job_id=job["id"], worker_id="gpu", payload=payload,
        detector=FakeImageDetector(settings),
        renderer_factory=lambda robot, profile, intrinsics, hull=False: FakeCalibrationRenderer(intrinsics, hull=hull),
        robot_loader=lambda s, p: Robot(urdf),
    )
    database.succeed_job(job["id"], result, worker_id="gpu")
    return settings, database, root, dataset, user, job["id"]


def _spec(dataset, calibration_id, with_sam=True):
    prompts = [{"object_id": 1, "frame_index": 0, "target": "protect", "source": "robot_body",
                "robot": {"profile_id": "toy", "role": "left_wrist", "calibration_id": calibration_id}}]
    if with_sam:
        prompts.append({"object_id": 2, "frame_index": 0, "target": "protect", "text": "board"})
    return {"dataset_id": dataset["id"], "fingerprint": dataset["fingerprint"], "episode_index": 0,
            "video_key": "observation.images.left", "mode": "object_selection", "prompts": prompts}


def _preview(settings, database, user, spec, key, engine):
    job, _ = database.create_job(kind="segmentation.preview", queue_name="gpu", profile_id=user["id"], payload={"spec": spec}, idempotency_key=key)
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    result = create_preview(database, settings, job_id=job["id"], worker_id="gpu", spec=spec, engine=engine)
    database.succeed_job(job["id"], result, worker_id="gpu")
    return job, result


def test_robot_object_and_sam_object_merge_into_one_preview(environment):
    settings, database, root, dataset, user, calibration_id = environment
    engine = FakeSamEngine()
    job, result = _preview(settings, database, user, _spec(dataset, calibration_id), "p1", engine)
    preview = settings.jobs_root / "segmentation" / job["id"]
    manifest = json.loads((preview / "manifest.json").read_text(encoding="utf-8"))
    ids = sorted(c["candidate_id"] for c in manifest["model"]["candidates"])
    assert ids == ["1-9998", "2-1"]
    robot = next(c for c in manifest["model"]["candidates"] if c["candidate_id"] == "1-9998")
    assert robot["source"] == "robot_body" and robot["role"] == "left_wrist" and robot["visible_ranges"] == [[0, 39]]
    assert manifest["model"]["robot_body"]["calibrations"] == [calibration_id]
    assert manifest["model"]["object_cache"]["robot_objects"] == [1]
    assert sorted(manifest["model"]["object_cache"]["tracked"]) == [1, 2]
    assert engine.calls == 1 and FakeImageDetector.opened == 1 and FakeImageDetector.released == [True]
    protect = np.asarray(Image.open(preview / "protect/000005.png")) > 0
    assert protect[:8, W - 8 :].all()                 # SAM object
    assert protect[10:20, 12:36].all()                # other arm (render + SAM 3)
    assert protect[50:, 4:12].all()                   # own gripper from the LUT
    assert protect[30:, 44:].all()                    # rendered torso kept
    assert not protect[28:40, 20:30].any()            # background stays background
    overlay = json.loads((preview / "overlay.json").read_text(encoding="utf-8"))
    assert sorted(t["candidate_id"] for t in overlay["tracks"]) == ["1-9998", "2-1"]
    robot_track = next(t for t in overlay["tracks"] if t["candidate_id"] == "1-9998")
    assert robot_track["boxes"][0] is not None and robot_track["scores"][0] is not None
    assert manifest["selection_required"] is False
    assert not [s for s in manifest["review_signals"] if s["reason"] == "object_not_found"]
    # robot-parts labels are kept in the cache entry only
    cache = settings.cache_root / "segmentation-tracks"
    parts = list(cache.glob("*/robot-parts/000000.png"))
    assert len(parts) == 1 and not (preview / "robot-parts").exists()
    label = np.asarray(Image.open(parts[0]))
    assert set(np.unique(label)) <= {0, 1, 2, 3} and (label == 2).any() and (label == 3).any()


def test_second_preview_reuses_the_robot_track(environment):
    settings, database, root, dataset, user, calibration_id = environment
    first_job, _ = _preview(settings, database, user, _spec(dataset, calibration_id), "p1", FakeSamEngine())
    engine = FakeSamEngine()
    second_job, _ = _preview(settings, database, user, _spec(dataset, calibration_id), "p2", engine)
    manifest = json.loads((settings.jobs_root / "segmentation" / second_job["id"] / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["model"]["object_cache"]["tracked"] == []
    assert sorted(manifest["model"]["object_cache"]["reused"]) == [1, 2]
    assert engine.calls == 0 and FakeImageDetector.opened == 1  # only the first preview opened the detector


def test_track_cache_video_key_switch_keeps_the_dataset_keys(environment, monkeypatch):
    """SAM tracks use the source-video key by default; with
    DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY=0 they are stored and looked
    up under the dataset-fingerprint key. Robot keys never change."""
    from dataclasses import replace

    from datasetui.config import Settings
    from datasetui.segmentation import object_cache

    settings, database, root, dataset, user, calibration_id = environment
    spec = _spec(dataset, calibration_id)

    def model(job):
        path = settings.jobs_root / "segmentation" / job["id"] / "manifest.json"
        return json.loads(path.read_text(encoding="utf-8"))["model"]

    job, _ = _preview(settings, database, user, spec, "p1", FakeSamEngine())
    assert model(job)["object_cache"]["policy"] == object_cache.VIDEO_POLICY
    off = replace(settings, segmentation_track_cache_video_key=False)
    engine = FakeSamEngine()
    job, _ = _preview(off, database, user, spec, "p2", engine)
    cache = model(job)["object_cache"]
    assert cache["policy"] == object_cache.POLICY
    assert (cache["tracked"], cache["reused"], engine.calls) == ([2], [1], 1)
    engine = FakeSamEngine()
    job, _ = _preview(off, database, user, spec, "p3", engine)
    assert engine.calls == 0 and sorted(model(job)["object_cache"]["reused"]) == [1, 2]

    monkeypatch.delenv("DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY", raising=False)
    assert Settings.from_env().segmentation_track_cache_video_key is True
    monkeypatch.setenv("DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY", "0")
    assert Settings.from_env().segmentation_track_cache_video_key is False


def test_robot_only_preview_never_touches_the_sam_engine(environment):
    settings, database, root, dataset, user, calibration_id = environment
    engine = FakeSamEngine()
    job, result = _preview(settings, database, user, _spec(dataset, calibration_id, with_sam=False), "p1", engine)
    assert engine.calls == 0
    manifest = json.loads((settings.jobs_root / "segmentation" / job["id"] / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["model"]["engine"] == "robot-body-v1"
    assert [c["candidate_id"] for c in manifest["model"]["candidates"]] == ["1-9998"]


def test_robot_preview_exports_a_dataset(environment):
    settings, database, root, dataset, user, calibration_id = environment
    job, result = _preview(settings, database, user, _spec(dataset, calibration_id), "p1", FakeSamEngine())
    export_job, _ = database.create_job(kind="segmentation.export", queue_name="cpu", profile_id=user["id"],
                                        payload={"preview_id": job["id"], "output_name": "robot-seg"}, idempotency_key="e")
    database.claim_job(export_job["id"], worker_id="cpu", lease_seconds=120)
    exported = export_preview(database, settings, job_id=export_job["id"], worker_id="cpu", preview_id=job["id"],
                              output_name="robot-seg", recompute_statistics=False)
    output = settings.nas_root / "derived/robot-seg"
    assert exported["relative_path"] == "robot-seg"
    assert (output / "videos/chunk-000/observation.images.left/episode_000000.mp4").is_file()
    import av

    with av.open(str(output / "videos/chunk-000/observation.images.left/episode_000000.mp4")) as container:
        frame = next(container.decode(video=0)).to_ndarray(format="rgb24")
    # background (not protected) is black, the own gripper region keeps its dark pixels
    assert frame[30:40, 20:30].max() < 40
    assert frame[:8, W - 8 :].mean() > 60


def test_preview_rejects_a_missing_calibration(environment):
    settings, database, root, dataset, user, calibration_id = environment
    spec = _spec(dataset, "6e5c1d2a-9999-4e9b-9c1c-3b5f1d2e4a11", with_sam=False)
    job, _ = database.create_job(kind="segmentation.preview", queue_name="gpu", profile_id=user["id"], payload={"spec": spec}, idempotency_key="bad")
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    with pytest.raises(FileNotFoundError):
        create_preview(database, settings, job_id=job["id"], worker_id="gpu", spec=spec, engine=FakeSamEngine())


def test_sample_renders_the_robot_mask_for_the_viewed_frame(environment, monkeypatch):
    """A current-frame sample shows the robot body like the episode result will, next to SAM objects."""
    from datasetui.segmentation.catalog import selected_scope
    from datasetui.segmentation.sample import create_sample

    settings, database, root, dataset, user, calibration_id = environment
    scope = selected_scope(database, settings, dataset["id"], 0, "observation.images.left")
    spec = {**_spec(dataset, calibration_id), "fingerprint": None, "frame_token": scope["frame_token"], "frame_index": 3}
    job, _ = database.create_job(kind="segmentation.sample", queue_name="gpu", profile_id=user["id"], payload={"spec": spec}, idempotency_key="s1")
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    engine = FakeSamEngine()
    result = create_sample(database, settings, job_id=job["id"], worker_id="gpu", spec=spec, engine=engine)
    assert engine.calls == 1  # the SAM object is still sampled by SAM
    [robot] = result["robot_objects"]
    assert robot["object_id"] == 1 and robot["role"] == "left_wrist" and robot["calibration_id"] == calibration_id
    assert robot["area_pixels"] > 0 and result["object_masks"]["1"] == robot["area_pixels"]
    out = settings.jobs_root / "segmentation-samples" / job["id"]
    robot_mask = np.asarray(Image.open(out / "object-1.png").convert("L")) > 0
    final = np.asarray(Image.open(out / "mask.png").convert("L")) > 0
    assert robot_mask.sum() == robot["area_pixels"]
    assert robot_mask[2:26, 8:40].mean() > 0.5  # the rendered other arm (gated by SAM support)
    assert (final & robot_mask).sum() == robot_mask.sum()  # kept in the retained mask
    assert final[:8, W - 8:].all()  # together with the SAM object
    assert "object-1.png" in result["artifacts"] and "object-2.png" in result["artifacts"]

    # a robot-only sample needs no SAM prompt at all
    only = {**spec, "prompts": spec["prompts"][:1]}
    job2, _ = database.create_job(kind="segmentation.sample", queue_name="gpu", profile_id=user["id"], payload={"spec": only}, idempotency_key="s2")
    database.claim_job(job2["id"], worker_id="gpu", lease_seconds=120)
    result2 = create_sample(database, settings, job_id=job2["id"], worker_id="gpu", spec=only, engine=engine)
    assert engine.calls == 1 and result2["robot_objects"][0]["area_pixels"] == robot["area_pixels"]


def test_robot_track_detects_in_a_child_process(environment, monkeypatch):
    """Default mode: decode + SAM 3 run in a spawned process; the result equals the in-process run."""
    settings, database, root, dataset, user, calibration_id = environment
    spec = _spec(dataset, calibration_id, with_sam=False)
    _, in_process = _preview(settings, database, user, spec, "p-thread", FakeSamEngine())
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "1")
    # a different episode cache key is not needed: drop the cached track so it is recomputed
    import shutil
    shutil.rmtree(settings.cache_root / "segmentation-tracks")
    FakeImageDetector.opened = 0
    job, spawned = _preview(settings, database, user, spec, "p-process", FakeSamEngine())
    assert FakeImageDetector.opened == 0  # the parent never loads a detector
    manifest = json.loads((settings.jobs_root / "segmentation" / job["id"] / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["model"]["checkpoint_sha256"] == "c" * 64  # reported by the child
    first = settings.jobs_root / "segmentation" / in_process["preview_id"] / "protect"
    second = settings.jobs_root / "segmentation" / spawned["preview_id"] / "protect"
    files = sorted(p.name for p in first.glob("*.png"))
    assert files and files == sorted(p.name for p in second.glob("*.png"))
    for name in files:
        assert np.array_equal(np.asarray(Image.open(first / name)), np.asarray(Image.open(second / name))), name


def test_head_robot_track_decodes_only_in_the_child(environment, monkeypatch):
    """The head fusion reads no pixels, so the parent leaves decoding to
    the detection child; the masks equal the in-process run."""
    import shutil

    import datasetui.segmentation.media as media

    settings, database, root, dataset, user, calibration_id = environment
    spec = _spec(dataset, calibration_id, with_sam=False)
    spec["video_key"] = "observation.images.top"
    spec["prompts"][0]["robot"]["role"] = "head"
    _, in_process = _preview(settings, database, user, spec, "head-thread", FakeSamEngine())
    shutil.rmtree(settings.cache_root / "segmentation-tracks")
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "1")
    callers: list[str] = []
    original = media.iter_video_arrays

    def recorded(path):
        callers.append(sys._getframe(1).f_code.co_name)
        return original(path)

    monkeypatch.setattr(media, "iter_video_arrays", recorded)
    job, spawned = _preview(settings, database, user, spec, "head-process", FakeSamEngine())
    assert "_detected_frames_process" not in callers
    assert spawned["candidates"][0]["role"] == "head"
    first = settings.jobs_root / "segmentation" / in_process["preview_id"] / "protect"
    second = settings.jobs_root / "segmentation" / spawned["preview_id"] / "protect"
    files = sorted(p.name for p in first.glob("*.png"))
    assert files and files == sorted(p.name for p in second.glob("*.png"))
    for name in files:
        assert np.array_equal(np.asarray(Image.open(first / name)), np.asarray(Image.open(second / name))), name


def test_child_detection_of_a_short_video_reports_the_missing_frames(environment, monkeypatch):
    """Without the parent's decode, a video shorter than the episode still ends
    the frames early (the tracker then reports the missing frames)."""
    from datasetui.robot_body.episode import _detected_frames_process
    from datasetui.segmentation.media import iter_video_arrays

    settings, _, root, _, _, _ = environment
    video = root / "videos/chunk-000/observation.images.top/episode_000000.mp4"
    decoded = list(iter_video_arrays(video))
    height, width = decoded[0].shape[:2]
    monkeypatch.setenv("DATASETUI_ROBOT_DETECTOR", "robot_body_fixtures:SpawnFakeDetector")
    checkpoint = {"sha256": None}
    writes = lambda *args: None  # noqa: E731
    writes.finish = lambda: None
    yielded = [
        (index, rgb)
        for index, rgb, _, _ in _detected_frames_process(
            settings, video, len(decoded) + 5, width, height, writes, checkpoint,
            need_rgb=False,
        )
    ]
    assert [index for index, _ in yielded] == list(range(len(decoded)))
    assert all(rgb is None for _, rgb in yielded)
    assert checkpoint["sha256"] == "c" * 64


@pytest.fixture
def kept_detection(environment, monkeypatch):
    """The environment with robot detection in a child process kept between tracks."""
    from dataclasses import replace

    from datasetui.robot_body.episode import stop_detection_process

    settings, *rest = environment
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "1")
    try:
        yield (replace(settings, robot_detect_keep_process=True), *rest)
    finally:
        stop_detection_process()


def _kept_worker():
    from datasetui.robot_body import episode

    with episode._KEPT_LOCK:
        kept = list(episode._KEPT_PROCESSES.values())
    assert len(kept) <= 1
    return kept[0][1] if kept else None


def _same_protect_masks(settings, first_preview, second_preview):
    first = settings.jobs_root / "segmentation" / first_preview / "protect"
    second = settings.jobs_root / "segmentation" / second_preview / "protect"
    files = sorted(p.name for p in first.glob("*.png"))
    assert files and files == sorted(p.name for p in second.glob("*.png"))
    for name in files:
        assert np.array_equal(np.asarray(Image.open(first / name)), np.asarray(Image.open(second / name))), name


def test_kept_detection_process_serves_the_next_track(kept_detection, monkeypatch):
    """With robot_detect_keep_process the detection child of one robot
    track serves the next one (one process start and model load per batch
    instead of per track); the masks equal the in-process run."""
    import shutil

    from datasetui.config import Settings
    from datasetui.robot_body.episode import stop_detection_process

    settings, database, root, dataset, user, calibration_id = kept_detection
    spec = _spec(dataset, calibration_id, with_sam=False)
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "0")
    _, in_process = _preview(settings, database, user, spec, "keep-thread", FakeSamEngine())
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_PROCESS", "1")
    workers = []
    for key in ("keep-1", "keep-2"):
        shutil.rmtree(settings.cache_root / "segmentation-tracks")  # track the robot object again
        job, spawned = _preview(settings, database, user, spec, key, FakeSamEngine())
        manifest = json.loads((settings.jobs_root / "segmentation" / job["id"] / "manifest.json").read_text(encoding="utf-8"))
        assert manifest["model"]["checkpoint_sha256"] == "c" * 64  # reported by the child for every track
        _same_protect_masks(settings, in_process["preview_id"], spawned["preview_id"])
        worker = _kept_worker()
        assert worker is not None and worker.is_alive()
        workers.append(worker)
    assert workers[0] is workers[1]
    assert stop_detection_process() is True
    assert not workers[0].is_alive() and _kept_worker() is None
    assert stop_detection_process() is False

    monkeypatch.delenv("DATASETUI_ROBOT_DETECT_KEEP_PROCESS", raising=False)
    assert Settings.from_env().robot_detect_keep_process is False
    monkeypatch.setenv("DATASETUI_ROBOT_DETECT_KEEP_PROCESS", "1")
    assert Settings.from_env().robot_detect_keep_process is True


def test_detection_process_is_kept_only_after_a_whole_clip(kept_detection, monkeypatch):
    """An unfinished clip (the track stopped early) stops its child, which may
    still be sending frames; a kept child is not reused with other settings,
    and it is never kept when the switch is off."""
    from dataclasses import replace

    from datasetui.robot_body import episode
    from datasetui.segmentation.media import iter_video_arrays

    settings, _, root, _, _, _ = kept_detection
    video = root / "videos/chunk-000/observation.images.left/episode_000000.mp4"
    frame_count = sum(1 for _ in iter_video_arrays(video))
    monkeypatch.setenv("DATASETUI_ROBOT_DETECTOR", "robot_body_fixtures:SpawnFakeDetector")
    started = []
    original = episode._detection_process

    def recorded(settings, spec):
        worker, conn = original(settings, spec)
        started.append(worker)
        return worker, conn

    monkeypatch.setattr(episode, "_detection_process", recorded)

    def run(run_settings, *, stop_after=None):
        writes = lambda *args: None  # noqa: E731
        writes.finish = lambda: None
        checkpoint = {"sha256": None}
        frames = episode._detected_frames_process(run_settings, video, frame_count, W, H, writes, checkpoint)
        for count, _ in enumerate(frames, start=1):
            if count == stop_after:
                frames.close()
                break
        return checkpoint["sha256"]

    assert run(settings, stop_after=2) is None
    assert _kept_worker() is None and not started[0].is_alive()
    assert run(settings) == "c" * 64 and _kept_worker() is started[1]
    assert run(settings) == "c" * 64 and started[2] is started[1]  # the same process again
    other = replace(settings, sam3_checkpoint_sha256="d" * 64)
    assert run(other) == "c" * 64 and started[3] is not started[1]
    assert not started[1].is_alive() and _kept_worker() is started[3]
    assert run(replace(other, robot_detect_keep_process=False)) == "c" * 64
    assert _kept_worker() is None and not started[3].is_alive() and not started[4].is_alive()


def test_in_process_detector_stops_the_kept_detection_process(kept_detection):
    """One SAM 3 image model at a time: a sample or calibration that loads the
    detector here first stops the kept detection child."""
    from datasetui.robot_body.detect import DetectorSession
    from datasetui.robot_body.episode import _detected_frames_process
    from datasetui.segmentation.media import iter_video_arrays

    settings, _, root, _, _, _ = kept_detection
    video = root / "videos/chunk-000/observation.images.left/episode_000000.mp4"
    frame_count = sum(1 for _ in iter_video_arrays(video))
    writes = lambda *args: None  # noqa: E731
    writes.finish = lambda: None
    for _ in _detected_frames_process(settings, video, frame_count, W, H, writes, {"sha256": None}):
        pass
    worker = _kept_worker()
    assert worker is not None and worker.is_alive()
    with DetectorSession(settings, lambda: None) as detector:
        assert isinstance(detector, FakeImageDetector)
        assert _kept_worker() is None and not worker.is_alive()


def test_out_of_memory_retry_stops_the_kept_detection_process(kept_detection):
    """A CUDA out-of-memory SAM track is retried once after the kept detection
    child (holding the image model) is stopped, also in a preview without a
    robot object; without a kept child such a preview fails."""
    import shutil

    from datasetui.segmentation.engine import Sam3Engine

    settings, database, root, dataset, user, calibration_id = kept_detection

    class OutOfMemoryError(RuntimeError):
        pass

    class OomOnceEngine(FakeSamEngine, Sam3Engine):
        """A SAM engine whose first track runs out of GPU memory."""

        def __init__(self):
            super().__init__()
            self.failed = False

        def propagate(self, **kwargs):
            if not self.failed:
                self.failed = True
                raise OutOfMemoryError("CUDA out of memory")
            return super().propagate(**kwargs)

    engine = OomOnceEngine()
    _, mixed = _preview(settings, database, user, _spec(dataset, calibration_id), "oom-mixed", engine)
    assert engine.failed and engine.calls == 1 and _kept_worker() is None
    assert sorted(c["candidate_id"] for c in mixed["candidates"]) == ["1-9998", "2-1"]

    sam_only = _spec(dataset, calibration_id)
    sam_only["prompts"] = sam_only["prompts"][1:]
    shutil.rmtree(settings.cache_root / "segmentation-tracks")
    with pytest.raises(OutOfMemoryError):
        _preview(settings, database, user, sam_only, "oom-sam", OomOnceEngine())

    _preview(settings, database, user, _spec(dataset, calibration_id, with_sam=False), "keep", FakeSamEngine())
    worker = _kept_worker()
    assert worker is not None
    engine = OomOnceEngine()
    _, retried = _preview(settings, database, user, sam_only, "oom-sam-kept", engine)
    assert engine.failed and engine.calls == 1 and [c["candidate_id"] for c in retried["candidates"]] == ["2-1"]
    assert _kept_worker() is None and not worker.is_alive()
