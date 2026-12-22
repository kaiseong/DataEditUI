from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from datasetui.queueing import RecordingDispatcher  # noqa: E402
from datasetui.robot_body import calibration, profiles  # noqa: E402
from datasetui.robot_body.errors import RobotBodyError  # noqa: E402
from datasetui.api.robot_body import create_robot_body_router  # noqa: E402
from datasetui.robot_body.fuse import Detection  # noqa: E402
from datasetui.robot_body.urdf import Robot  # noqa: E402
from robot_body_fixtures import (  # noqa: E402
    FakeCalibrationRenderer,
    FakeDetector,
    register_robot_dataset,
    toy_profile,
    write_synthetic_urdf,
)


@pytest.fixture
def toy(monkeypatch, tmp_path):
    urdf = write_synthetic_urdf(tmp_path / "assets")
    profile = toy_profile()
    monkeypatch.setitem(profiles.ROBOT_PROFILES, profile.id, profile)
    return profile, urdf


def _payload(dataset, profile_id: str, robot_profile_id="toy", **overrides):
    payload = {
        "profile_id": profile_id,
        "idempotency_key": "cal-1",
        "dataset_id": dataset["id"],
        "fingerprint": dataset["fingerprint"],
        "robot_profile_id": robot_profile_id,
        "torso_deg": [0.0],
        "head_deg": [],
        "cameras": {
            "head": "observation.images.top",
            "left_wrist": "observation.images.left",
            "right_wrist": "observation.images.right",
        },
        "sampling": {"max_lut_frames": 600, "lut_stride": 1, "refine_frames": 6, "dense_bin_frames": 10},
    }
    payload.update(overrides)
    return payload


def _detector(width=48, height=64):
    label = np.zeros((height, width), dtype=np.uint8)
    label[4:24, 10:38] = 1
    return FakeDetector(results=[(type("R", (), {"label": label, "detections": [Detection(1, 0.9, int(label.sum()))]})(), None)])


class _Detector(FakeDetector):
    def detect(self, rgb, prompt="robotic arm"):
        from datasetui.robot_body.detect import DetectionResult

        self.calls += 1
        height, width = rgb.shape[:2]
        label = np.zeros((height, width), dtype=np.uint8)
        label[4:24, 10:38] = 1
        return DetectionResult(label=label, detections=[Detection(1, 0.9, int(label.sum()))])


def _run(tmp_path, toy, payload_overrides=None, settings_changes=None):
    import dataclasses

    profile, urdf = toy
    settings, database, root, dataset = register_robot_dataset(tmp_path)
    if settings_changes:
        settings = dataclasses.replace(settings, **settings_changes)
    user = database.create_profile("Robot")
    payload = _payload(dataset, user["id"], **(payload_overrides or {}))
    job, _ = database.create_job(
        kind=calibration.CALIBRATION_KIND, queue_name="gpu", profile_id=user["id"], payload=payload, idempotency_key="cal-1"
    )
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    detector = _Detector(results=[])
    result = calibration.run_calibration(
        database,
        settings,
        job_id=job["id"],
        worker_id="gpu",
        payload=payload,
        detector=detector,
        renderer_factory=lambda robot, profile, intrinsics, hull=False: FakeCalibrationRenderer(intrinsics, hull=hull),
        robot_loader=lambda settings_, profile_: Robot(urdf),
    )
    database.succeed_job(job["id"], result, worker_id="gpu")
    return settings, database, dataset, user, job, result, detector


def test_calibration_job_writes_record_lut_and_sheet(tmp_path, toy):
    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    directory = calibration.calibration_dir(settings, job["id"])
    record = json.loads((directory / "record.json").read_text(encoding="utf-8"))
    assert result["calibration_id"] == job["id"]
    assert record["robot_profile_id"] == "toy"
    assert record["angles"] == {"torso_deg": [0.0], "head_deg": []}
    assert record["head"]["width"] == 64 and record["head"]["height"] == 48
    assert record["head"]["episode_index"] == 0 and record["head"]["fit_frames"]
    assert 0.0 <= record["head"]["score_iou_moved"] <= 1.0
    for role in ("left_wrist", "right_wrist"):
        wrist = record["wrists"][role]
        assert wrist["width"] == 48 and wrist["height"] == 64
        assert len(wrist["T_ee_cam"]) == 4
        assert wrist["lut"]["bins"] == list(range(11)) and wrist["lut"]["source"] == "render"
        assert wrist["lut"]["target_bins"] and wrist["lut"]["dilate_px"] >= 1
        assert wrist["finger_stroke_m"] > 0 and "finger_offset_m" in wrist
        assert (directory / "lut" / role / "lut.json").is_file()
        assert wrist["refine_frames"] > 0
        assert wrist["score_iou_other_arm"] is not None
    assert (directory / "sheet.jpg").is_file()
    assert record["files"]["sheet.jpg"]
    assert detector.calls > 0
    # the DB row carries the scores and the record digest the previews will verify
    rows = calibration.list_calibrations(database, profile_id=user["id"], dataset_id=dataset["id"])
    assert len(rows) == 1 and rows[0]["status"] == "succeeded"
    assert rows[0]["record_sha256"] == result["record_sha256"]
    assert rows[0]["scores"]["head_iou_moved"] == record["head"]["score_iou_moved"]
    row, verified = calibration.verify_calibration(database, settings, job["id"])
    assert verified["calibration_id"] == job["id"]
    # the lookup is the rendered fingers (the fake renderer's bottom corners), with a 1 px margin at 48x64
    from datasetui.robot_body.lut import load_lut

    lut = load_lut(directory / "lut" / "left_wrist")
    assert lut.source == "render"
    mask = lut(1.0)
    assert mask[50:, 4:12].mean() > 0.8
    assert not mask[:40].any()


def test_calibration_checks_the_rendered_torso_against_sam3(tmp_path, toy):
    """The fake head render puts the torso on rows 0-5 across the frame; SAM 3 marks robot only at
    x 10-37 from row 4 on. The rest of the rendered torso is stored as hidden and dropped at fusion."""
    from datasetui.robot_body.episode import RoleAssets

    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    directory = calibration.calibration_dir(settings, job["id"])
    record = json.loads((directory / "record.json").read_text(encoding="utf-8"))
    check = record["head"]["body_check"]
    assert check["episodes"] == [0] and check["frames"] == 3
    assert check["prompts"] == ["robotic arm", "robot"]
    assert check["rendered_px"] == 6 * 64 and check["kept_px"] == 2 * 28
    assert check["hidden_mask"] == "head/body_hidden.png" and record["files"]["head/body_hidden.png"]
    assert check["consistent"] is True
    assert record["scores"]["head_body_kept"] == check["kept_share"] and record["scores"]["head_body_consistent"] == 1.0
    from PIL import Image

    hidden = np.asarray(Image.open(directory / "head/body_hidden.png").convert("L")) > 0
    assert hidden[:4].all() and hidden[4:6, :10].all() and hidden[4:6, 38:].all()
    assert not hidden[4:6, 10:38].any() and not hidden[6:].any()
    assets = RoleAssets(settings, job["id"], record, "head", 64, 48)
    assert np.array_equal(assets.body_hidden, hidden)
    assert RoleAssets(settings, job["id"], record, "head", 128, 96).body_hidden.shape == (96, 128)
    assert RoleAssets(settings, job["id"], record, "left_wrist", 48, 64).body_hidden is None
    # a changed mask file is rejected like every other calibration asset
    Image.fromarray(np.zeros((48, 64), dtype=np.uint8), mode="L").save(directory / "head/body_hidden.png")
    with pytest.raises(ValueError, match="바뀌었습니다"):
        RoleAssets(settings, job["id"], record, "head", 64, 48)


def test_calibration_body_check_can_be_turned_off(tmp_path, toy):
    sampling = {"max_lut_frames": 600, "lut_stride": 1, "refine_frames": 6, "dense_bin_frames": 10, "body_check": False}
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy, {"sampling": sampling})
    record = calibration.get_record(settings, job["id"])
    assert "body_check" not in record["head"] and "head_body_kept" not in record["scores"]
    from datasetui.robot_body.episode import RoleAssets

    assert RoleAssets(settings, job["id"], record, "head", 64, 48).body_hidden is None


def test_calibration_record_is_rejected_when_changed(tmp_path, toy):
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    path = calibration.calibration_dir(settings, job["id"]) / "record.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["angles"]["torso_deg"] = [5.0]
    path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="바뀌었습니다"):
        calibration.verify_calibration(database, settings, job["id"])


def test_calibration_failure_marks_the_row(tmp_path, toy):
    profile, urdf = toy
    settings, database, root, dataset = register_robot_dataset(tmp_path)
    user = database.create_profile("Robot")
    payload = _payload(dataset, user["id"], cameras={"head": "observation.images.missing"})
    job, _ = database.create_job(
        kind=calibration.CALIBRATION_KIND, queue_name="gpu", profile_id=user["id"], payload=payload, idempotency_key="cal-1"
    )
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    with pytest.raises(Exception, match="데이터셋에 없습니다"):
        calibration.run_calibration(
            database, settings, job_id=job["id"], worker_id="gpu", payload=payload,
            renderer_factory=lambda robot, profile, intrinsics, hull=False: FakeCalibrationRenderer(intrinsics),
            robot_loader=lambda s, p: Robot(urdf),
        )
    rows = calibration.list_calibrations(database, profile_id=user["id"])
    assert rows[0]["status"] == "failed" and "없습니다" in rows[0]["error"]
    assert not list(calibration.calibration_root(settings).glob(".*"))


def test_calibration_payload_validation(toy):
    with pytest.raises(ValueError, match="몸통 각도"):
        calibration.CalibrationCreate.model_validate(
            {"profile_id": "6e5c1d2a-1111-4e9b-9c1c-3b5f1d2e4a11", "idempotency_key": "k", "dataset_id": "6e5c1d2a-1111-4e9b-9c1c-3b5f1d2e4a11",
             "robot_profile_id": "toy", "torso_deg": [0.0, 1.0], "head_deg": [], "cameras": {"head": "a"}}
        )
    with pytest.raises(ValueError, match="다른 영상"):
        calibration.CalibrationCameras.model_validate({"head": "a", "left_wrist": "a"})
    with pytest.raises(ValueError, match="알 수 없는 로봇 프로필"):
        calibration.CalibrationCreate.model_validate(
            {"profile_id": "6e5c1d2a-1111-4e9b-9c1c-3b5f1d2e4a11", "idempotency_key": "k", "dataset_id": "6e5c1d2a-1111-4e9b-9c1c-3b5f1d2e4a11",
             "robot_profile_id": "nope", "torso_deg": [], "head_deg": [], "cameras": {"head": "a"}}
        )


def test_robot_body_api(tmp_path, toy, monkeypatch):
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"weights")
    import dataclasses
    configured = dataclasses.replace(settings, sam3_checkpoint=checkpoint, sam3_checkpoint_sha256="a" * 64)
    dispatcher = RecordingDispatcher()
    app = FastAPI()
    app.include_router(create_robot_body_router(database, dispatcher, configured))
    client = TestClient(app)

    listed = client.get("/api/v1/segmentation/robot-body/profiles").json()["profiles"]
    assert any(item["id"] == "rby1m-v1.2-high-speed" for item in listed)
    toy_item = next(item for item in listed if item["id"] == "toy")
    assert toy_item["roles"] == ["head", "left_wrist", "right_wrist"]

    rows = client.get(
        "/api/v1/segmentation/robot-body/calibrations", params={"profile_id": user["id"], "dataset_id": dataset["id"]}
    ).json()["calibrations"]
    assert rows[0]["id"] == job["id"] and rows[0]["job_status"] == "succeeded" and rows[0]["dataset_name"]

    detail = client.get(f"/api/v1/segmentation/robot-body/calibrations/{job['id']}", params={"profile_id": user["id"]}).json()
    assert detail["record"]["robot_profile_id"] == "toy" and "files" not in detail["record"]
    other = database.create_profile("Other")
    assert client.get(f"/api/v1/segmentation/robot-body/calibrations/{job['id']}", params={"profile_id": other["id"]}).status_code == 409

    sheet = client.get(f"/api/v1/segmentation/robot-body/calibrations/{job['id']}/sheet.jpg", params={"profile_id": user["id"]})
    assert sheet.status_code == 200 and sheet.headers["content-type"] == "image/jpeg"

    created = client.post(
        "/api/v1/segmentation/robot-body/calibrations", json=_payload(dataset, user["id"], idempotency_key="cal-2")
    )
    assert created.status_code == 202, created.text
    body = created.json()
    assert body["kind"] == calibration.CALIBRATION_KIND and body["queue_name"] == "gpu"
    assert dispatcher.enqueued[-1][1] == "gpu"
    # unconfigured SAM -> 503
    plain = FastAPI()
    plain.include_router(create_robot_body_router(database, dispatcher, settings))
    assert TestClient(plain).post(
        "/api/v1/segmentation/robot-body/calibrations", json=_payload(dataset, user["id"], idempotency_key="cal-3")
    ).status_code == 503
    # Another dataset being moved to the trash (a few seconds) holds every new
    # job: the real reason, not "the queue is unavailable". (The other dataset
    # is only its trash row here.)
    with database.connect() as connection:
        connection.execute("PRAGMA foreign_keys = OFF")
        connection.execute(
            "INSERT INTO dataset_trash(dataset_id, storage_area, original_relative_path, trash_relative_path, state,"
            " requested_by_profile_id, requested_at, updated_at) VALUES (?, 'raw', 'x', '.trash/x', 'moving', ?,"
            " '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')",
            ("6e5c1d2a-2222-4e9b-9c1c-3b5f1d2e4a11", user["id"]),
        )
    held = client.post(
        "/api/v1/segmentation/robot-body/calibrations", json=_payload(dataset, user["id"], idempotency_key="cal-4")
    )
    assert held.status_code == 409
    assert held.json()["detail"] == {
        "code": "trash_operation_in_progress",
        "message": "다른 데이터셋을 휴지통으로 옮기거나 복구하는 중입니다. 잠시 후 다시 시도하세요.",
    }


def test_head_fit_picks_the_episode_whose_arms_move_over_time():
    still = np.tile(np.array([[0.0, 1.5, -1.5, 0.8]]), (40, 1))  # bent pose, never moves
    moving = np.zeros((40, 4))
    moving[:, 0] = np.linspace(0.0, 0.6, 40)
    moving[:, 2] = np.sin(np.linspace(0.0, 3.0, 40)) * 0.5
    chosen = calibration.most_moving_episode({3: still, 7: moving}, [0, 1, 2, 3])
    assert chosen == 7
    assert float(np.var(still)) > float(np.var(moving))  # the variance over the whole array would pick 3


# --------------------------------------------------------------------------- wrist finger fit v2


def _leaning_accumulator(held_lean_deg: float = 10.0):
    """Dark-finger statistics of a level gripper: closed (0.0), holding (0.1-0.3) and open (0.5). In the holding
    bins the held part is dark along the fingers but leans to one side, as a held part with its cable can."""
    from datasetui.robot_body.lut import LutAccumulator
    from robot_body_fixtures import leaning_fingers

    accumulator = LutAccumulator(240, 320)
    for opening in (0.0, 0.1, 0.2, 0.3, 0.5):
        s = 0.05 * (1.0 - opening)
        mask = leaning_fingers(0.0, s)
        if 0.05 < opening < 0.45:
            mask = leaning_fingers(held_lean_deg, s) | (mask & (np.arange(320)[:, None] > 290))
        gray = np.where(mask, 20.0, 200.0)
        for _ in range(5):
            accumulator.add(gray, opening)
    return accumulator


def _open_tilt(renderer, robot, profile, spec, fit):
    from datasetui.robot_body.lut import finger_tops, tops_tilt_deg

    return tops_tilt_deg(finger_tops(calibration._finger_renderer(renderer, robot, profile, spec, fit)(0.5)))


def test_wrist_fit_stays_level_when_the_holding_bins_lean(toy):
    """A fit to all dense bins (fit v1) pulls the camera ~10 deg about its view axis toward the
    leaning held part; v2 fits the closed and the open bin only and the open fingers' tops stay level."""
    from datasetui.robot_body.fit import fit_wrist_from_lut
    from datasetui.robot_body.lut import finger_targets
    from robot_body_fixtures import RotatingFingerRenderer

    profile, urdf = toy
    robot = Robot(urdf)
    spec = profile.roles["left_wrist"]
    renderer = RotatingFingerRenderer(robot, spec.link, spec.starts[0][0])
    accumulator = _leaning_accumulator()
    targets = finger_targets(accumulator, dense_frames=4)
    assert sorted(targets) == [0, 1, 2, 3, 5]
    old = fit_wrist_from_lut(renderer, robot, profile, spec,
                             {calibration._bin_opening(accumulator.edges, i): m for i, m in targets.items()})
    assert abs(_open_tilt(renderer, robot, profile, spec, old)) > 5.0
    fit, goals, dense = calibration._fit_wrist_fingers(renderer, robot, profile, spec, accumulator, 4, 1.0)
    assert sorted(goals) == [0, 5] and dense == [0, 1, 2, 3, 5]
    assert abs(_open_tilt(renderer, robot, profile, spec, fit)) <= 1.0
    check = calibration._open_check(calibration._finger_renderer(renderer, robot, profile, spec, fit), accumulator, goals, 1.0)
    assert check["ok"] and check["bin"] == 5 and max(map(abs, check["top_offset_px"])) <= 2


def test_fit_bins_take_a_closed_bin_below_the_dense_count():
    from datasetui.robot_body.lut import LutAccumulator, finger_targets
    from robot_body_fixtures import leaning_fingers

    accumulator = LutAccumulator(240, 320)
    for opening, frames in ((0.0, 3), (0.1, 8), (0.2, 8), (0.5, 8)):
        gray = np.where(leaning_fingers(0.0, 0.05 * (1.0 - opening)), 20.0, 200.0)
        for _ in range(frames):
            accumulator.add(gray, opening)
    targets = finger_targets(accumulator, dense_frames=8)
    assert sorted(targets) == [1, 2, 5]
    # the most closed and the most open dense bin; a closed bin joins from min(CLOSED_BIN_MIN_FRAMES, dense_frames) frames
    assert sorted(calibration._fit_bins(accumulator, targets, 8)) == [1, 5]
    assert sorted(calibration._fit_bins(accumulator, targets, 3)) == [0, 5]
    assert calibration._fit_bins(accumulator, {5: targets[5]}, 8).keys() == {5}


def _shaped_fit(toy, openings, half_width=8.0, finger_shape_scale=(8.2 / 12.0, 1.0)):
    from dataclasses import replace

    from datasetui.robot_body.lut import LutAccumulator
    from robot_body_fixtures import ShapedFingerRenderer, leaning_fingers

    profile, urdf = toy
    profile = replace(profile, finger_shape_scale=finger_shape_scale)
    robot = Robot(urdf)
    spec = profile.roles["left_wrist"]
    renderer = ShapedFingerRenderer(robot, spec.link, spec.starts[0][0], robot.joints["f_l1"]["child"])
    accumulator = LutAccumulator(240, 320)
    real = {opening: leaning_fingers(0.0, 0.05 * (1.0 - opening), half_width=half_width) for opening in openings}
    for opening, mask in real.items():
        for _ in range(5):
            accumulator.add(np.where(mask, 20.0, 200.0), opening)
    fit, goals, dense = calibration._fit_wrist_fingers(renderer, robot, profile, spec, accumulator, 4, 1.0)
    return profile, robot, spec, renderer, accumulator, real, fit, goals


def test_finger_fit_v3_renders_with_the_profiles_finger_shape(toy):
    """The camera's fingers are 16 px wide, the mesh draws 24 px: the v3 stage renders with the profile's fixed
    finger thickness (8.2/12, not searched) and the render then covers the fingers closed and open. The closed target
    sits at its frames' opening (0.0), not at the bin centre (0.025)."""
    from datasetui.robot_body.fit import iou

    profile, robot, spec, renderer, accumulator, real, fit, goals = _shaped_fit(toy, (0.0, 0.5))
    assert accumulator.mean_opening(0) == 0.0 and calibration._bin_opening(accumulator.edges, 0) == 0.025
    assert sorted(goals) == [0, 5] and calibration._open_bin(accumulator, goals) is not None
    assert fit.finger_scale == pytest.approx([8.2 / 12.0, 1.0])
    render = calibration._finger_renderer(renderer, robot, profile, spec, fit)
    for opening, mask in real.items():
        drawn = render(opening)
        assert iou(drawn, mask) > 0.93                                  # within a pixel column per finger edge
        assert abs(int(drawn[300].sum()) - int(mask[300].sum())) <= 2   # the drawn fingers are as thick as the real ones


def test_finger_fit_without_an_open_bin_skips_the_last_stage(toy, monkeypatch):
    """When the most open target is no open gripper (here 0.2 open: a holding bin, frames under
    OPEN_BIN_MIN_OPENING), the last stage does not run (it is never called): the fingers stay the mesh as modelled,
    and there is no open bin for the still lookup."""
    def last_stage(*args, **kwargs):
        raise AssertionError("the last stage ran without an open bin")

    monkeypatch.setattr(calibration, "_fit_finger_shape", last_stage)
    profile, robot, spec, renderer, accumulator, real, fit, goals = _shaped_fit(toy, (0.0, 0.2))
    assert sorted(goals) == [0, 2] and calibration._open_tops(goals) is not None
    assert accumulator.mean_opening(2) < calibration.OPEN_BIN_MIN_OPENING
    assert calibration._open_bin(accumulator, goals) is None and fit.finger_scale is None


def test_tops_penalty_is_zero_for_level_tops_and_grows_with_the_tilt():
    from datasetui.robot_body.fit import TOPS_TILT_PENALTY, tops_penalty
    from datasetui.robot_body.lut import finger_tops, tops_tilt_deg
    from robot_body_fixtures import leaning_fingers

    goal = finger_tops(leaning_fingers(0.0, 0.025))
    assert tops_tilt_deg(goal) == 0.0 and goal[0][0] == goal[1][0] == 200
    assert tops_penalty(leaning_fingers(0.0, 0.025), goal) == 0.0
    tilted = finger_tops(leaning_fingers(8.0, 0.025))
    assert tops_tilt_deg(tilted) > 5.0           # image y grows downward: here the left top is higher
    assert tops_penalty(leaning_fingers(8.0, 0.025), goal) > TOPS_TILT_PENALTY * 5
    assert tops_penalty(np.zeros((320, 240), dtype=bool), goal) > 0.05


def test_calibration_records_the_finger_fit_and_the_refinement(tmp_path, toy, monkeypatch):
    monkeypatch.setattr(calibration, "CHECK_MIN_FRAMES", 4)   # the left gripper of the 40-frame toy: 11 steady frames per bin
    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    for role in ("left_wrist", "right_wrist"):
        wrist = record["wrists"][role]
        assert wrist["finger_fit"]["version"] == calibration.FINGER_FIT_VERSION == 3
        # v3: the profile's finger thickness / width scales and the openings the targets were placed at
        assert wrist["finger_fit"]["finger_scale"] == [1.0, 1.0]
        assert set(wrist["finger_fit"]["fit_openings"]) == {str(i) for i in wrist["finger_fit"]["fit_bins"]}
        assert wrist["finger_fit"]["fit_bins"] and set(wrist["finger_fit"]["fit_bins"]) <= set(wrist["finger_fit"]["dense_bins"])
        assert "open_check" in wrist["finger_fit"]
        # only the holding bins (not fitted) take their dark pixels into the lookup
        assert set(wrist["finger_fit"]["dark_bins"]).isdisjoint(wrist["finger_fit"]["fit_bins"])
        assert set(wrist["finger_fit"]["dark_bins"]) <= set(wrist["finger_fit"]["dense_bins"])
        assert wrist["refine"]["status"] in {"refined", "rejected_open_check"}
        assert wrist["refine"]["samples"] == wrist["refine_frames"] > 0
        assert wrist["refine"]["candidates"] >= wrist["refine"]["samples"]
    # the episode check: the right gripper never stays still (no evidence, no still lookup); the left one's dark
    # fingers reach 2 px (at 48x64, 20 px at 480x640) out of the toy render (no still lookup either)
    right, left = (record["wrists"][role]["finger_fit"] for role in ("right_wrist", "left_wrist"))
    assert right["episode_check"]["episodes"] == [] and right["warnings"] == ["episode_check_empty"]
    assert "still_lut" not in right and "still_lut" not in left
    rows = left["episode_check"]["episodes"]
    assert rows and {row["bin"] for row in rows} == set(left["fit_bins"]) and left["episode_check"]["still_ok"] is False
    assert all(row["short_px"] == 20.0 for row in rows) and left["episode_check"]["short_share"] == 1.0
    assert "episode_fingers_outside" in left["warnings"]
    assert "episode_render_wide" in left["warnings"]
    assert not any(name.startswith("lut/left_wrist/still/") for name in record["files"])


def test_calibration_without_an_open_bin_warns_and_makes_no_still_lookup(tmp_path, toy, monkeypatch, caplog):
    import logging

    monkeypatch.setattr(calibration, "OPEN_BIN_MIN_OPENING", 1.5)   # no bin counts as open
    with caplog.at_level(logging.WARNING, logger="datasetui.robot_body.calibration"):
        settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    for role in ("left_wrist", "right_wrist"):
        fit = record["wrists"][role]["finger_fit"]
        assert fit["warnings"] == ["no_open_bin"] and fit["episode_check"] is None and "still_lut" not in fit
        assert fit["finger_scale"] is None
        # the most open fitted bin is no open gripper: it keeps its dark pixels like a holding bin, the closed one not
        assert max(fit["fit_bins"]) in fit["dark_bins"] and min(fit["fit_bins"]) not in fit["dark_bins"]
    assert sum("has no open bin" in message for message in caplog.messages) == 2


class _NoArmDetector(FakeDetector):
    def detect(self, rgb, prompt="robotic arm"):
        from datasetui.robot_body.detect import DetectionResult

        self.calls += 1
        return DetectionResult(label=np.zeros(rgb.shape[:2], dtype=np.uint8), detections=[])


def test_calibration_says_when_the_sam3_refinement_found_no_sample(tmp_path, toy, monkeypatch, caplog):
    import logging

    monkeypatch.setattr(sys.modules[__name__], "_Detector", _NoArmDetector)
    with caplog.at_level(logging.WARNING, logger="datasetui.robot_body.calibration"):
        settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    for role in ("left_wrist", "right_wrist"):
        wrist = record["wrists"][role]
        assert wrist["refine"]["status"] == "no_samples" and wrist["refine"]["samples"] == 0
        assert wrist["refine"]["candidates"] > 0 and wrist["refine"]["detected"] == 0
        assert wrist["refine_frames"] == 0 and wrist["score_iou_other_arm"] is None
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING and "no usable other-arm sample" in r.getMessage()]
    assert len(warnings) == 2 and "left_wrist" in warnings[0].getMessage() + warnings[1].getMessage()


def test_the_sheet_shows_each_wrist_lookup_without_sam3_samples(tmp_path, toy, monkeypatch):
    monkeypatch.setattr(sys.modules[__name__], "_Detector", _NoArmDetector)
    written = []
    original = calibration._write_sheet

    def capture(path, tiles):
        written.append([title for title, *_ in tiles])
        original(path, tiles)

    monkeypatch.setattr(calibration, "_write_sheet", capture)
    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    assert (calibration.calibration_dir(settings, job["id"]) / "sheet.jpg").is_file() and record["files"]["sheet.jpg"]
    titles = written[0]
    assert any(title.startswith("head ") for title in titles)
    for role in ("left_wrist", "right_wrist"):
        wrist = record["wrists"][role]
        assert wrist["refine"]["status"] == "no_samples"
        own = [title for title in titles if title.startswith(role)]
        expected = 3 if wrist["finger_fit"]["dark_bins"] else 2
        assert len(own) == expected - len(wrist["sheet"]["missing"]) and own == wrist["sheet"]["tiles"]
        assert [title.split()[1] for title in own][:2] == ["open", "closed"]
        assert all(0.0 <= float(title.split()[2]) <= 1.0 for title in own)


def test_keep_bin_frame_thins_evenly_and_keeps_at_most_the_cap():
    store: dict[int, list] = {}
    for number in range(100):
        calibration._keep_bin_frame(store, 3, number, cap=4)
    seen, step, frames = store[3]
    assert seen == 100 and len(frames) <= 4 and frames == list(range(0, 100, step))[: len(frames)]


def test_a_record_without_the_new_fields_applies_the_same_lookup(tmp_path, toy):
    """Records of finger fit v1 have no finger_fit / refine; the apply path reads neither."""
    from datasetui.robot_body.episode import RoleAssets

    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    old = json.loads(json.dumps(record))
    for wrist in old["wrists"].values():
        wrist.pop("finger_fit"), wrist.pop("refine")
    for role in ("left_wrist", "right_wrist"):
        new_assets = RoleAssets(settings, job["id"], record, role, 48, 64)
        old_assets = RoleAssets(settings, job["id"], old, role, 48, 64)
        assert old_assets.finger_fit == new_assets.finger_fit
        for opening in (0.0, 0.12, 0.5, 1.0):
            state = np.zeros(4)
            state[new_assets.gripper_column] = opening
            assert np.array_equal(old_assets.own_mask(state, 48, 64), new_assets.own_mask(state, 48, 64))


def test_v2_wrist_lookup_takes_the_bins_a_moving_opening_passed_through(tmp_path, toy):
    """Steady opening (+-3 frames within 0.01): one bin. Moving opening: the union of the bins
    it spans. Older records ignore the window and keep the v1 fusion policy."""
    from datasetui.robot_body.episode import RoleAssets
    from datasetui.robot_body.fuse import FUSION_POLICY, FUSION_POLICY_WRIST_V2
    from datasetui.robot_body.lut import window_mask

    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    v3 = calibration.get_record(settings, job["id"])
    # a finger fit v2 record: no still lookup
    record = json.loads(json.dumps(v3))
    record["wrists"]["left_wrist"]["finger_fit"].pop("still_lut", None)
    record["wrists"]["left_wrist"]["finger_fit"]["version"] = 2
    old = json.loads(json.dumps(record))
    old["wrists"]["left_wrist"].pop("finger_fit")
    assets = RoleAssets(settings, job["id"], record, "left_wrist", 48, 64)
    old_assets = RoleAssets(settings, job["id"], old, "left_wrist", 48, 64)
    assert assets.still is None and old_assets.still is None
    assert assets.opening_window == 3 and assets.fusion_policy == FUSION_POLICY_WRIST_V2
    assert old_assets.opening_window == 0 and old_assets.fusion_policy == FUSION_POLICY
    assert RoleAssets(settings, job["id"], record, "head", 64, 48).fusion_policy == FUSION_POLICY
    # a lookup whose bins differ, to see which bins a frame gets
    for index in assets.lut.masks:
        mask = np.zeros((64, 48), dtype=bool)
        mask[60:, index * 4 : index * 4 + 4] = True
        assets.lut.masks[index] = old_assets.lut.masks[index] = mask
    states = np.zeros((10, 4))
    column = assets.gripper_column
    states[:, column] = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.1, 0.2, 0.3, 0.3]
    steady, moving = assets.opening_range(states, 1), assets.opening_range(states, 6)
    assert steady == (0.0, 0.0) and moving == (0.0, 0.3)
    assert old_assets.opening_range(states, 6) is None
    assert np.array_equal(assets.own_mask(states[1], 48, 64, steady), assets.lut(0.0))
    union = assets.own_mask(states[6], 48, 64, moving)
    assert np.array_equal(union, window_mask(assets.lut, 0.0, 0.3))
    assert all(union[60:, i * 4].all() for i in (0, 1, 2, 3)) and not union[60:, 16:].any()
    assert np.array_equal(old_assets.own_mask(states[6], 48, 64, old_assets.opening_range(states, 6)), old_assets.lut(0.1))


def test_v3_wrist_lookup_takes_the_still_lookup_for_a_steady_frame(tmp_path, toy, monkeypatch):
    """Finger fit v3 records carry a still lookup (0.01-wide bins of the rendered fingers): a steady frame takes it
    at its own opening, a moving frame still takes the coarse bins it spans, and the policy string is v3."""
    from datasetui.robot_body.episode import RoleAssets
    from datasetui.robot_body.fuse import FUSION_POLICY_WRIST_V3
    from datasetui.robot_body.lut import STILL_STEP, window_mask

    # the toy render is 2 px (at 48x64, 20 px at 480x640) off the toy video's fingers: let the episode check pass
    monkeypatch.setattr(calibration, "CHECK_SHORT_PX", 25.0)
    monkeypatch.setattr(calibration, "CHECK_WIDE_PX", 25.0)
    monkeypatch.setattr(calibration, "CHECK_MIN_FRAMES", 4)
    # the settings switch of finger fit v4 off: the v3 still lookup
    settings, database, dataset, user, job, result, detector = _run(
        tmp_path, toy, settings_changes={"robot_body_wrist_fine_lut": False})
    record = calibration.get_record(settings, job["id"])
    assert record["wrists"]["left_wrist"]["finger_fit"]["episode_check"]["still_ok"] is True
    assert record["wrists"]["left_wrist"]["finger_fit"]["version"] == 3
    assert "fine_lut" not in record["wrists"]["left_wrist"]["finger_fit"]
    assert "fine" not in record["wrists"]["left_wrist"]["finger_fit"]["episode_check"]
    assert "still_lut" not in record["wrists"]["right_wrist"]["finger_fit"]   # never steady: no evidence
    still = record["wrists"]["left_wrist"]["finger_fit"]["still_lut"]
    assert still["dir"] == "lut/left_wrist/still" and still["step"] == STILL_STEP and len(still["bins"]) == 100
    assert all(f"lut/left_wrist/still/bin{index:02d}_mask.png" in record["files"] for index in still["bins"])
    assets = RoleAssets(settings, job["id"], record, "left_wrist", 48, 64)
    assert assets.fusion_policy == FUSION_POLICY_WRIST_V3 and assets.opening_window == 3
    assert assets.still is not None and np.allclose(assets.still.edges[:3], [0.0, 0.01, 0.02])
    states = np.zeros((10, 4))
    column = assets.gripper_column
    states[:, column] = [0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.4, 0.5, 0.6, 0.6]
    steady, moving = assets.opening_range(states, 1), assets.opening_range(states, 6)
    assert np.array_equal(assets.own_mask(states[1], 48, 64, steady), assets.still(0.3))
    assert np.array_equal(assets.own_mask(states[6], 48, 64, moving), window_mask(assets.lut, 0.3, 0.6))
    # the fingers around one opening lie inside the coarse bin's union
    assert not (assets.still(0.3) & ~assets.lut(0.3)).any()
    # a changed still mask is refused
    path = calibration.calibration_dir(settings, job["id"]) / "lut/left_wrist/still/bin30_mask.png"
    path.write_bytes(path.read_bytes() + b"x")
    with pytest.raises(ValueError):
        RoleAssets(settings, job["id"], record, "left_wrist", 48, 64)


def test_v4_wrist_lookup_draws_every_frame_from_the_fine_lookup(tmp_path, toy, monkeypatch):
    """Finger fit v4 (the settings switch on, the default): the record carries a fine lookup over the whole opening
    range (no still lookup, no dark targets used), a frame takes the fine bins of the openings 3 frames before to 1
    after it, the policy string is v4 and the episode check reports holding and moving frames."""
    from datasetui.robot_body.episode import RoleAssets
    from datasetui.robot_body.fuse import FUSION_POLICY_WRIST_V4, fusion_policy
    from datasetui.robot_body.lut import FINE_STEP, FINE_WINDOW

    monkeypatch.setattr(calibration, "CHECK_SHORT_PX", 25.0)
    monkeypatch.setattr(calibration, "CHECK_WIDE_PX", 25.0)
    monkeypatch.setattr(calibration, "CHECK_MIN_FRAMES", 4)
    settings, database, dataset, user, job, result, detector = _run(tmp_path, toy)
    record = calibration.get_record(settings, job["id"])
    fit = record["wrists"]["left_wrist"]["finger_fit"]
    assert fit["version"] == calibration.FINGER_FIT_VERSION_FINE == 4 and "still_lut" not in fit
    fine = fit["fine_lut"]
    assert fine["dir"] == "lut/left_wrist/fine" and fine["step"] == FINE_STEP and len(fine["bins"]) == 100
    assert fine["window_frames"] == list(FINE_WINDOW) == [3, 1] and fine["image_check"]["min_step"] > 0
    # the record keeps everything the apply's image check uses, and the hold_bins the episode check measured
    check = fine["image_check"]
    assert set(check) == {"min_step", "ratio", "below_bins", "near", "hold_bins", "hold_near"}
    assert check["hold_near"] is calibration.HOLD_NEAR and check["hold_bins"] == fit["episode_check"]["fine"]["hold_bins"]
    assert "lut/left_wrist/fine/edges.json" in record["files"]
    assert all(f"lut/left_wrist/fine/bin{index:02d}_mask.png" in record["files"] for index in fine["bins"])
    assert set(fit["episode_check"]["fine"]) == {"holding", "moving", "hold_bins"}
    for kind in ("holding", "moving"):
        assert {"unseen_frames", "unseen_share"} <= set(fit["episode_check"]["fine"][kind])
    # the right gripper of the toy never stays still: the episode check has no evidence, no fine lookup (v2 bins)
    right = record["wrists"]["right_wrist"]["finger_fit"]
    assert right["version"] == 3 and "fine_lut" not in right and "still_lut" not in right
    assert not any(name.startswith("lut/right_wrist/fine/") for name in record["files"])
    assets = RoleAssets(settings, job["id"], record, "left_wrist", 48, 64)
    assert assets.fusion_policy == fusion_policy(record, "left_wrist") == FUSION_POLICY_WRIST_V4
    assert assets.fine is not None and assets.still is None and assets.fine_window == (3, 1)
    assert assets.fine.image_check() == check and assets.fit_bins == set(fit["fit_bins"])
    column = assets.gripper_column
    states = np.zeros((10, 4))
    states[:, column] = [0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.4, 0.5, 0.6, 0.6]
    # window: 3 frames before, 1 after
    assert assets.opening_range(states, 1) == (0.3, 0.3)
    assert assets.opening_range(states, 5) == (0.3, 0.4)
    assert assets.opening_range(states, 9) == (0.4, 0.6)
    fine_lut = assets.fine
    assert np.array_equal(assets.own_mask(states[1], 48, 64, (0.3, 0.3)), fine_lut.union(30, 30))
    assert np.array_equal(assets.own_mask(states[9], 48, 64, (0.4, 0.6)), fine_lut.union(40, 60))
    assert np.array_equal(assets.own_mask(states[1], 48, 64), fine_lut.union(30, 30))   # one state row (a sample)
    assert assets.image_frames == 0
    # the frame's picture at another size is brought to the lookup's size; a flat picture shows no fingers: a frame
    # in a fitted bin keeps its own bins, a frame outside them adds the hold_bins (if measured)
    flat = np.full((128, 96), 200.0)
    assert 3 not in assets.fit_bins
    hold = check["hold_bins"]
    wide = fine_lut.union(30, 30) if hold is None else fine_lut.union(30 + min(hold[0], 0), 30 + max(hold[1], 0))
    assert np.array_equal(assets.own_mask(states[1], 48, 64, (0.3, 0.3), flat), wide)
    assert assets.image_frames == 0 and assets.unseen_frames == (0 if hold is None else 1)
    fitted = sorted(assets.fit_bins)[0]
    opening = float(assets.lut.opening_of(fitted))
    states[1, column] = opening
    assert np.array_equal(assets.own_mask(states[1], 48, 64, (opening, opening), flat),
                          fine_lut.union(fine_lut.bin(opening), fine_lut.bin(opening)))
    # a v4 record without the image check settings is refused (the apply never falls back to the code's constants)
    broken = json.loads(json.dumps(record))
    del broken["wrists"]["left_wrist"]["finger_fit"]["fine_lut"]["image_check"]
    with pytest.raises(RobotBodyError):
        RoleAssets(settings, job["id"], broken, "left_wrist", 48, 64)
    # a v3 record of the same calibration applies its still lookup, unchanged by the v4 code
    v3 = json.loads(json.dumps(record))
    v3["wrists"]["left_wrist"]["finger_fit"]["version"] = 3
    assert fusion_policy(v3, "left_wrist") != FUSION_POLICY_WRIST_V4
    # changed fine files are refused
    root = calibration.calibration_dir(settings, job["id"]) / "lut/left_wrist/fine"
    for name in ("bin30_mask.png", "edges.json"):
        path = root / name
        original = path.read_bytes()
        path.write_bytes(original + b"x")
        with pytest.raises(ValueError):
            RoleAssets(settings, job["id"], record, "left_wrist", 48, 64)
        path.write_bytes(original)


def test_v4_episode_check_counts_frames_whose_fingers_leave_the_applied_bins(monkeypatch):
    """The fingers stopped at 0.3 on a part while the state says 0.1: with the image check the frame is applied at the
    picture's opening (not outside) and gives the picture's bins minus the state's (-> hold_bins); without it
    (ratio 0: the state always wins) it counts as outside; a picture without fingers counts as unseen."""
    from datasetui.robot_body import lut as lut_module
    from datasetui.robot_body.lut import FINE_WINDOW, fine_lut, to_gray

    def fingers(opening):
        mask = np.zeros((160, 120), dtype=bool)
        left = int(round(45 - 40 * opening))
        mask[110:, left: left + 10] = True
        mask[110:, 120 - left - 10: 120 - left] = True
        return mask

    fine = fine_lut(fingers, dilate_px=2)
    rgb = np.full((160, 120, 3), 200, dtype=np.uint8)
    rgb[fingers(0.3)] = 20
    openings = np.full(20, 0.1)
    edges, goals = np.asarray(lut_module.DEFAULT_EDGES), {0, 5}
    kinds = {"holding": [0, 0, 0, 0], "moving": [0, 0, 0, 0], "offsets": []}
    calibration._check_fine_frame(fine, rgb, openings, 10, True, kinds, FINE_WINDOW, to_gray, edges, goals)
    assert kinds["holding"] == [1, 0, 1, 0]
    near_low, near_high = fine.seen(to_gray(rgb), 0.1)[1:]
    assert kinds["offsets"] == [(near_low - 10, near_high - 10)] and near_low - 10 > 10   # the picture: 0.3, the state 0.1
    fine.ratio = 0.0   # the state always wins (the lookup's own setting, as a record keeps it)
    calibration._check_fine_frame(fine, rgb, openings, 10, True, kinds, FINE_WINDOW, to_gray, edges, goals)
    assert kinds["holding"] == [2, 1, 1, 0]
    # no fingers to see: no verdict, counted as unseen
    calibration._check_fine_frame(fine, np.full((160, 120, 3), 30, dtype=np.uint8), openings, 10, False, kinds,
                                  FINE_WINDOW, to_gray, edges, goals)
    assert kinds["moving"] == [0, 0, 0, 1] and len(kinds["offsets"]) == 2


def test_v4_fine_summary_gives_hold_bins_and_warns_when_the_fingers_are_not_seen():
    """hold_bins = 5th / 95th percentile of the picture's bins minus the state's bin over the steady holding frames
    (none with fewer than CHECK_KIND_MIN_FRAMES); unseen holding frames over 10 % or unseen moving frames over 50 %
    give episode_<kind>_unseen."""
    offsets = [(12, 13)] * 15 + [(0, 1)] * 5
    summary, warnings = calibration._fine_summary(
        {"holding": [20, 0, 15, 1], "moving": [10, 0, 3, 9], "offsets": offsets})
    assert summary["hold_bins"] == [0, 13] and warnings == []
    assert summary["holding"]["unseen_frames"] == 1 and summary["holding"]["unseen_share"] == round(1 / 21, 3)
    assert summary["moving"]["unseen_share"] == round(9 / 19, 3)
    summary, warnings = calibration._fine_summary(
        {"holding": [20, 0, 15, 3], "moving": [10, 0, 3, 11], "offsets": offsets[:9]})
    assert summary["hold_bins"] is None
    assert warnings == ["episode_holding_unseen", "episode_moving_unseen"]
    # few frames: no verdict; a part never seen at all still warns
    assert calibration._fine_summary({"holding": [0, 0, 0, 5], "moving": [0, 0, 0, 0], "offsets": []})[1] == []
    assert calibration._fine_summary({"holding": [0, 0, 0, 12], "moving": [0, 0, 0, 0], "offsets": []})[1] == ["episode_holding_unseen"]
