"""The episode viewer's 3D view: which calibration an episode's cameras come from, and the model files."""

from __future__ import annotations

import dataclasses
import json
import re
import shutil
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from datasetui.api.robot_body import create_robot_body_router  # noqa: E402
from datasetui.datasets import inspect_dataset  # noqa: E402
from datasetui.queueing import RecordingDispatcher  # noqa: E402
from datasetui.robot_body import calibration, profiles, view  # noqa: E402
from test_robot_body_calibration import _run, toy  # noqa: E402,F401


def _register(database, settings, area: str, relative: str, source_root: Path) -> dict:
    """Copy a dataset folder to nas/<area>/<relative> and register it."""
    target = settings.nas_root / area / relative
    shutil.copytree(source_root, target)
    candidate = inspect_dataset(area_root=settings.nas_root / area, storage_area=area, relative_path=relative)
    generation = database.begin_dataset_scan(area)
    database.synchronize_datasets(storage_area=area, records=[candidate.as_record()], scan_generation=generation)
    return next(item for item in database.list_datasets() if item["relative_path"] == relative)


def _manifest(settings, kind: str, name: str, body: dict) -> None:
    folder = settings.nas_root / "manifests" / kind
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{name}.json").write_text(json.dumps({"schema_version": 1, **body}), encoding="utf-8")


def test_an_episode_takes_its_datasets_newest_calibration_whoever_ran_it(tmp_path, toy):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    seen = view.dataset_view(database, settings, dataset["id"], 0)
    assert seen["robot_profile_id"] == "toy" and seen["reason"] is None and seen["via"] == []
    cal = seen["calibration"]
    assert cal["id"] == job["id"] and cal["dataset_id"] == dataset["id"] and cal["episode_index"] == 0
    assert cal["angles"] == {"torso_deg": [0.0], "head_deg": []}
    assert set(cal["cameras"]) == {"head", "left_wrist", "right_wrist"}
    record = json.loads((settings.jobs_root / "robot-body-calibrations" / job["id"] / "record.json").read_text())
    head = cal["cameras"]["head"]
    assert head["video_key"] == "observation.images.top" and head["link"] == "head_link"
    assert head["R_link_cam"] == record["head"]["R_link_cam"] and head["t_link_cam_m"] == record["head"]["t_link_cam_m"]
    assert (head["width"], head["height"]) == (64, 48)
    wrist = cal["cameras"]["left_wrist"]
    T = record["wrists"]["left_wrist"]["T_ee_cam"]
    assert wrist["R_link_cam"] == [row[:3] for row in T[:3]] and wrist["t_link_cam_m"] == [row[3] for row in T[:3]]
    assert wrist["fx"] == wrist["fy"] == record["wrists"]["left_wrist"]["f_px"]
    assert wrist["finger_stroke_m"] == record["wrists"]["left_wrist"]["finger_stroke_m"]


def test_a_changed_record_is_not_used(tmp_path, toy, monkeypatch):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    path = settings.jobs_root / "robot-body-calibrations" / job["id"] / "record.json"
    path.write_text(path.read_text().replace('"toy"', '"toy" '), encoding="utf-8")
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy", dataclasses.replace(toy[0], robot_types=("toy",)))
    seen = view.dataset_view(database, settings, dataset["id"], 0)
    assert seen["calibration"] is None and seen["robot_profile_id"] == "toy" and seen["reason"] == "카메라 보정이 없습니다."


def test_without_a_calibration_the_robot_type_picks_the_profile(tmp_path, toy, monkeypatch):  # noqa: F811
    from robot_body_fixtures import register_robot_dataset

    settings, database, root, dataset = register_robot_dataset(tmp_path)
    calibration.initialize(database)
    seen = view.dataset_view(database, settings, dataset["id"], 0)
    assert seen["robot_profile_id"] is None and seen["calibration"] is None and "로봇 프로필이 없습니다" in seen["reason"]
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy", dataclasses.replace(toy[0], robot_types=("toy",)))
    seen = view.dataset_view(database, settings, dataset["id"], 0)
    assert seen["robot_profile_id"] == "toy" and seen["calibration"] is None and seen["reason"] == "카메라 보정이 없습니다."
    # two profiles claiming the same robot_type: none is guessed
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy2", dataclasses.replace(toy[0], id="toy2", robot_types=("toy",)))
    assert view.dataset_view(database, settings, dataset["id"], 0)["robot_profile_id"] is None


def test_a_merged_episode_follows_its_source_recordings_calibration(tmp_path, toy):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    source_root = settings.nas_root / dataset["storage_area"] / dataset["relative_path"]
    other = _register(database, settings, "raw", "lab/other", source_root)
    merged = _register(database, settings, "derived", "merged", source_root)
    lineage = [
        {"source_dataset_id": other["id"], "source_episode_index": 0},
        {"source_dataset_id": dataset["id"], "source_episode_index": 0},
    ]
    _manifest(settings, "merge", "job-1", {"output": {"relative_path": "merged", "lineage": lineage}})

    from_calibrated = view.dataset_view(database, settings, merged["id"], 1)
    assert from_calibrated["calibration"]["id"] == job["id"]
    assert from_calibrated["calibration"]["dataset_id"] == dataset["id"]
    assert from_calibrated["via"] == [{"dataset_id": dataset["id"], "dataset_name": dataset["name"], "episode_index": 0}]
    # the other recording has no calibration of its own: no cameras are borrowed from its neighbour
    from_other = view.dataset_view(database, settings, merged["id"], 0)
    assert from_other["calibration"] is None and from_other["via"][0]["dataset_id"] == other["id"]
    # an episode the manifest does not list
    assert view.dataset_view(database, settings, merged["id"], 5)["calibration"] is None


def test_a_curated_dataset_follows_its_source_through_a_merge(tmp_path, toy):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    source_root = settings.nas_root / dataset["storage_area"] / dataset["relative_path"]
    merged = _register(database, settings, "derived", "merged", source_root)
    curated = _register(database, settings, "derived", "curated_train", source_root)
    _manifest(settings, "merge", "job-1", {
        "output": {"relative_path": "merged", "lineage": [{"source_dataset_id": dataset["id"], "source_episode_index": 0}]},
    })
    _manifest(settings, "curation", "job-2", {
        "source_dataset_id": merged["id"],
        "outputs": [{"relative_path": "curated_train", "lineage": [{"source_episode_index": 0}]}],
    })
    seen = view.dataset_view(database, settings, curated["id"], 0)
    assert seen["calibration"]["id"] == job["id"]
    assert [step["dataset_id"] for step in seen["via"]] == [merged["id"], dataset["id"]]
    # a derived dataset's own calibration wins over its sources'
    own = view.dataset_view(database, settings, dataset["id"], 0)["calibration"]
    assert own["dataset_id"] == dataset["id"]


def test_the_newest_manifest_that_wrote_a_path_decides(tmp_path, toy):  # noqa: F811
    import os

    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    source_root = settings.nas_root / dataset["storage_area"] / dataset["relative_path"]
    merged = _register(database, settings, "derived", "merged", source_root)
    _manifest(settings, "merge", "old", {
        "output": {"relative_path": "merged", "lineage": [{"source_dataset_id": "6e5c1d2a-0000-4e9b-9c1c-3b5f1d2e4a11", "source_episode_index": 0}]},
    })
    _manifest(settings, "merge", "new", {
        "output": {"relative_path": "merged", "lineage": [{"source_dataset_id": dataset["id"], "source_episode_index": 0}]},
    })
    folder = settings.nas_root / "manifests" / "merge"
    os.utime(folder / "old.json", ns=(1_000_000_000, 1_000_000_000))
    assert view.dataset_view(database, settings, merged["id"], 0)["calibration"]["id"] == job["id"]


def test_model_files_stay_inside_the_profile_folder(tmp_path, toy):  # noqa: F811
    profile, urdf = toy
    settings = type("S", (), {"robot_assets_root": urdf.parent})()
    path, media = view.asset_file(settings, profile, "meshes/box.obj")
    assert path == urdf.parent / "meshes/box.obj" and media == "text/plain"
    assert view.asset_file(settings, profile, "toy.urdf")[1] == "text/xml"
    for bad in ("../toy.urdf", "/etc/passwd", "meshes/../toy.urdf", ""):
        with pytest.raises(ValueError):
            view.asset_file(settings, profile, bad)
    (urdf.parent / "secret.txt").write_text("x")
    with pytest.raises(ValueError):
        view.asset_file(settings, profile, "secret.txt")
    (urdf.parent / "meshes/link.obj").symlink_to(urdf.parent / "meshes/box.obj")
    with pytest.raises(FileNotFoundError):
        view.asset_file(settings, profile, "meshes/link.obj")
    with pytest.raises(FileNotFoundError):
        view.asset_file(settings, profile, "meshes/none.obj")


def test_view_routes(tmp_path, toy):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    settings = dataclasses.replace(settings, robot_assets_root=toy[1].parent)
    app = FastAPI()
    app.include_router(create_robot_body_router(database, RecordingDispatcher(), settings))
    client = TestClient(app)
    base = "/api/v1/segmentation/robot-body"

    profile = client.get(f"{base}/profiles/toy/view").json()
    assert profile["urdf"] == "toy.urdf" and profile["arm_joints"] == {"j_right": 0, "j_left": 1}
    assert profile["roles"]["left_wrist"] == {"link": "left_tool", "side": "left"}
    assert client.get(f"{base}/profiles/none/view").status_code == 409

    first = client.get(f"{base}/profiles/toy/assets/meshes/box.obj")
    assert first.status_code == 200 and first.text.startswith("v ")
    etag = first.headers["etag"]
    assert first.headers["cache-control"] == "private, no-cache"
    again = client.get(f"{base}/profiles/toy/assets/meshes/box.obj", headers={"If-None-Match": etag})
    assert again.status_code == 304 and again.content == b""
    assert client.get(f"{base}/profiles/toy/assets/meshes/none.obj").status_code == 404
    assert client.get(f"{base}/profiles/toy/assets/secret.txt").status_code == 409

    seen = client.get(f"{base}/dataset-view", params={"dataset_id": dataset["id"], "episode_index": 0}).json()
    assert seen["calibration"]["id"] == job["id"]
    missing = client.get(f"{base}/dataset-view", params={"dataset_id": "6e5c1d2a-0000-4e9b-9c1c-3b5f1d2e4a11"})
    assert missing.status_code == 404
    assert client.get(f"{base}/dataset-view", params={"dataset_id": dataset["id"], "episode_index": -1}).status_code == 422


def test_a_profile_gives_the_cameras_a_calibration_starts_from(toy):  # noqa: F811
    import numpy as np

    from datasetui.robot_body.kinematics import pose_matrix

    # the rby1 profiles write mounts for the view: the v1.2 one on top of its roles, the v1.3 one has no roles
    for profile in (toy[0], profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"], profiles.ROBOT_PROFILES["rby1m-v1.3"]):
        cameras = view.profile_view(profile)["default_cameras"]
        specs = profile.roles | profile.view_cameras
        assert set(cameras) == set(specs) and len(cameras) == 3
        for role, camera in cameras.items():
            spec = specs[role]
            assert camera["link"] == spec.link and camera["side"] == spec.side and "video_key" not in camera
            assert {key: camera[key] for key in ("fx", "fy", "cx", "cy", "width", "height")} == spec.intrinsics.as_dict()
            R, t = np.asarray(camera["R_link_cam"]), np.asarray(camera["t_link_cam_m"])
            assert np.allclose(R @ R.T, np.eye(3), atol=1e-9) and np.isclose(np.linalg.det(R), 1.0)
            if spec.rotation is not None:   # head: the profile's axes and measured offset as they are
                assert np.allclose(R, spec.rotation) and np.allclose(t, spec.translation_m)
            else:                           # wrist: the first (best known) fit start, as the fit builds it
                assert np.allclose(np.column_stack([R, t]), pose_matrix(*spec.starts[0])[:3])
    json.dumps(cameras)   # plain lists, not arrays


def test_the_view_draws_its_own_torso_and_calibrations_keep_their_default(toy):  # noqa: F811
    # a profile that names none: the viewer draws the calibration default
    assert view.profile_view(toy[0])["view_torso_deg"] is None
    profile = profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"]
    seen = view.profile_view(profile)
    # the view's torso stands straight (torso_5 is the yaw about the body's own axis); the calibration default the
    # segmentation screens fill in stays as it was
    assert seen["view_torso_deg"] == [-0.10, -24.98, 57.72, -10.04, -0.05, -0.04]
    assert seen["default_torso_deg"] == [0.0, -29.75, 67.57, -15.38, 0.0, 10.0] == profile.as_dict()["default_torso_deg"]
    assert len(seen["view_torso_deg"]) == len(profile.torso_joints)
    assert "view_torso_deg" not in profile.as_dict()


def test_value_names_tell_profiles_of_one_robot_type_apart(tmp_path, toy, monkeypatch):  # noqa: F811
    from robot_body_fixtures import register_robot_dataset

    settings, database, root, dataset = register_robot_dataset(tmp_path)
    calibration.initialize(database)
    assert view.value_names(settings, dataset) == ["j_right", "j_left", "g_r", "g_l", "a", "b", "c", "d"]
    plain = dataclasses.replace(toy[0], robot_types=("toy",))
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy", plain)

    def marked(*markers):
        monkeypatch.setitem(
            profiles.ROBOT_PROFILES, "toy2", dataclasses.replace(plain, id="toy2", name_markers=markers)
        )
        return view.dataset_view(database, settings, dataset["id"], 0)["robot_profile_id"]

    assert marked("_ee.") == "toy"      # no name has the marker: the profile without markers
    assert marked("_ee.", "g_r") == "toy2"   # a state name has one
    assert marked("b") == "toy2"        # an action name has one
    # two marked profiles that both fit: none is guessed
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy3", dataclasses.replace(plain, id="toy3", name_markers=("j_",)))
    assert marked("g_") is None
    monkeypatch.delitem(profiles.ROBOT_PROFILES, "toy3")
    # names that cannot be read: told apart by the robot_type alone
    assert view.value_names(settings, {**dataset, "relative_path": "lab/none"}) == []
    assert view.value_names(settings, {**dataset, "relative_path": "../raw/lab/robot"}) == []
    (root / "meta/info.json").write_text("{", encoding="utf-8")
    assert view.value_names(settings, dataset) == [] and marked("g_r") == "toy"
    assert view.profile_for(None, ["x_ee.x"]) is None and view.profile_for("none", []) is None


def test_names_of_older_datasets_are_read_too(tmp_path, toy):  # noqa: F811
    from robot_body_fixtures import register_robot_dataset

    settings, database, root, dataset = register_robot_dataset(tmp_path)
    info = json.loads((root / "meta/info.json").read_text(encoding="utf-8"))
    info["features"]["observation.state"]["names"] = {"motors": ["m0", "m1"]}
    info["features"]["action"]["names"] = None
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    assert view.value_names(settings, dataset) == ["m0", "m1"]


def test_a_calibration_run_with_another_robots_profile_is_not_used(tmp_path, toy, monkeypatch):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    plain = dataclasses.replace(toy[0], robot_types=("toy",))
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy", plain)
    assert view.dataset_view(database, settings, dataset["id"], 0)["calibration"]["id"] == job["id"]
    # the dataset's names say it is another robot of the same type: the toy calibration does not show it
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy2", dataclasses.replace(plain, id="toy2", name_markers=("g_r",)))
    seen = view.dataset_view(database, settings, dataset["id"], 0)
    assert seen["robot_profile_id"] == "toy2" and seen["calibration"] is None
    assert seen["reason"] == "카메라 보정이 없습니다."


WHOLE_BODY_STATE = (
    [f"torso_{i}.pos" for i in range(6)]
    + [f"right_arm_{i}.pos" for i in range(7)]
    + [f"left_arm_{i}.pos" for i in range(7)]
    + ["head_0.pos", "head_1.pos", "right_gripper_0.pos", "left_gripper_0.pos"]
)
WHOLE_BODY_ACTION = [
    f"{part}_ee.{axis}" for part in ("torso", "right", "left") for axis in ("x", "y", "z", "wx", "wy", "wz")
] + ["head_0.pos", "right_gripper_0.pos", "x.vel"]
ARMS_ONLY_NAMES = (
    [f"right_arm_{i}" for i in range(7)] + [f"left_arm_{i}" for i in range(7)] + ["right_gripper_0", "left_gripper_0"]
)


def test_rby1_datasets_with_hand_poses_in_their_names_are_drawn_as_the_v13_robot():
    v12, v13 = profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"], profiles.ROBOT_PROFILES["rby1m-v1.3"]
    assert view.profile_for("rby1", ARMS_ONLY_NAMES * 2) is v12
    assert view.profile_for("rby1", []) is v12          # names that could not be read
    assert view.profile_for("rby1", WHOLE_BODY_STATE + WHOLE_BODY_ACTION) is v13
    assert view.profile_for("rb10", WHOLE_BODY_ACTION) is None
    # each profile reads the state by column: the names it expects there are the recordings' own
    assert v12.state_names() == ARMS_ONLY_NAMES
    assert v13.state_names() == [name.removesuffix(".pos") for name in WHOLE_BODY_STATE]
    shown = view.profile_view(v13)
    assert shown["state_names"] == v13.state_names() and shown["state_dim"] == 24
    assert shown["state_joints"] == v13.arm_joints | v13.body_joints and len(shown["state_joints"]) == 22
    assert sorted(shown["state_joints"].values()) == list(range(22))
    assert set(v13.torso_joints) | set(v13.head_joints) <= set(shown["state_joints"])
    assert shown["finger_travel_m"] == [0.0049, 0.0279]
    assert shown["action_poses"] == {
        "right": {"link": "link_right_arm_6", "name": "right_ee"},
        "left": {"link": "link_left_arm_6", "name": "left_ee"},
    }
    # the v1.2 profile: arms only in the state, joint actions, its own finger travel
    old = view.profile_view(v12)
    assert old["state_joints"] == old["arm_joints"] and old["action_poses"] == {}
    assert old["finger_travel_m"] == [0.053, 0.0083]
    json.dumps(shown)


def test_a_profile_without_camera_roles_only_draws_the_3d_view(tmp_path, toy):  # noqa: F811
    from robot_body_fixtures import register_robot_dataset

    v13 = profiles.ROBOT_PROFILES["rby1m-v1.3"]
    shown = view.profile_view(v13)
    # its cameras are mounted for the view only: no role a calibration could fit
    assert v13.roles == {} and shown["roles"] == {} and shown["camera_models"] == "camera_models.json"
    assert set(shown["default_cameras"]) == set(v13.view_cameras) == set(shown["role_name_patterns"])
    assert v13.as_dict()["roles"] == [] and v13.as_dict()["role_sizes"] == {}
    settings, database, root, dataset = register_robot_dataset(tmp_path)
    app = FastAPI()
    app.include_router(create_robot_body_router(database, RecordingDispatcher(), settings))
    client = TestClient(app)
    base = "/api/v1/segmentation/robot-body"
    listed = [item["id"] for item in client.get(f"{base}/profiles").json()["profiles"]]
    assert "rby1m-v1.3" not in listed and "rby1m-v1.2-high-speed" in listed and "toy" in listed
    assert client.get(f"{base}/profiles/rby1m-v1.3/view").json()["label"] == "RB-Y1 M v1.3"
    with pytest.raises(ValueError, match="캘리브레이션을 실행할 수 없습니다"):
        calibration.CalibrationCreate.model_validate(
            {
                "profile_id": database.create_profile("Robot")["id"],
                "idempotency_key": "cal-v13",
                "dataset_id": dataset["id"],
                "robot_profile_id": "rby1m-v1.3",
                "torso_deg": [0.0] * 6,
                "head_deg": [0.0] * 2,
                "cameras": {"head": "observation.images.top", "left_wrist": None, "right_wrist": None},
            }
        )


def test_the_v13_cameras_see_what_their_videos_show():
    """The mounts were fitted to camera videos (the left wrist's place is its bracket's, its direction fitted);
    these are what the videos show, so a mirrored or turned pose fails."""
    import numpy as np

    from datasetui.robot_body.urdf import Robot

    profile = profiles.ROBOT_PROFILES["rby1m-v1.3"]
    robot = Robot(profiles.urdf_path(None, profile))
    cameras = view.default_cameras(profile)
    assert {role: camera["link"] for role, camera in cameras.items()} == {
        "head": "link_head_2",
        "left_wrist": "ee_left",
        "right_wrist": "ee_right",
    }
    # datasets of this robot name their videos observation.images.front / .left / .right
    assert profile.role_name_patterns == {"head": ("front",), "left_wrist": ("left",), "right_wrist": ("right",)}
    # the video sizes: head 640x480, wrists turned to 480x640
    assert [(cameras[role]["width"], cameras[role]["height"]) for role in ("head", "left_wrist", "right_wrist")] == [
        (640, 480), (480, 640), (480, 640)
    ]
    # the mounts: (rpy deg, xyz m) in the link frame. The left wrist's lens stands on the gripper's centre
    # plane (y 0), where the head video shows the camera; a free fit puts it 8 mm beside that plane
    assert {role: spec.starts[0] for role, spec in profile.view_cameras.items()} == {
        "head": ((-91.363, 0.585, -89.401), (0.04657, 0.00582, 0.05884)),
        "left_wrist": ((159.39, 0.04, -89.43), (0.10682, 0.0, 0.0099)),
        "right_wrist": ((157.76, 0.59, -90.91), (0.0879, -0.0009, 0.0113)),
    }
    # head: looks along the head link's +x with the picture's right at -y and its down at -z, a few degrees off,
    # from the neck bracket a few cm in front of and above the link's origin
    R = np.asarray(cameras["head"]["R_link_cam"])
    assert R[0, 2] > 0.999 and R[1, 0] < -0.999 and R[2, 1] < -0.999
    x, y, z = cameras["head"]["t_link_cam_m"]
    assert 0.03 < x < 0.06 and abs(y) < 0.02 and 0.04 < z < 0.08
    for side in ("left", "right"):
        camera = cameras[f"{side}_wrist"]
        assert camera["side"] == side
        finger_1, finger_2 = profile.finger_joints[side]
        columns = []
        for opening in profile.finger_travel_m:
            links = robot.fk({finger_1: opening, finger_2: -opening})
            ee = links[camera["link"]]
            T_cam = ee.copy()
            T_cam[:3, :3] = ee[:3, :3] @ np.asarray(camera["R_link_cam"])
            T_cam[:3, 3] = ee[:3, :3] @ np.asarray(camera["t_link_cam_m"]) + ee[:3, 3]
            for finger in ("1", "2"):
                # the fingertip: the blade ends 60.5 mm along the hand's -z
                tip = links[f"ee_finger_{side[0]}{finger}"] @ np.array([0.0, 0.0, -0.0605, 1.0])
                x, y, z = (np.linalg.inv(T_cam) @ tip)[:3]
                u, v = camera["fx"] * x / z + camera["cx"], camera["fy"] * y / z + camera["cy"]
                # about 10 cm in front of the lens, inside the picture, in its lowest third
                assert 0.08 < z < 0.13 and 0 < u < camera["width"] and camera["height"] * 2 / 3 < v < camera["height"]
                columns.append(u)
        # the two fingers stand left and right of the picture's middle, further apart when open
        closed_1, closed_2, open_1, open_2 = columns
        assert open_1 < closed_1 < camera["cx"] < closed_2 < open_2
    # the lens sits on the hand's +x side, 8.8 and 10.7 cm from its axis (the v1.2 robot's sits on the +-y side)
    for role in ("left_wrist", "right_wrist"):
        x, y, z = cameras[role]["t_link_cam_m"]
        assert 0.08 < x < 0.12 and abs(y) < 0.02 and abs(z) < 0.02


def test_the_v13_profile_ships_every_file_its_view_loads():
    import hashlib

    profile = profiles.ROBOT_PROFILES["rby1m-v1.3"]
    urdf = profiles.urdf_path(None, profile)
    assert hashlib.sha256(urdf.read_bytes()).hexdigest() == profile.urdf_sha256
    text = urdf.read_text(encoding="utf-8")
    meshes = sorted(set(re.findall(r'filename="\./([^"]+)"', text)))
    assert len(meshes) == 28
    for relative in [view.profile_view(profile)["urdf"], *meshes]:
        path, _ = view.asset_file(None, profile, relative)
        assert path.parent.resolve().is_relative_to(urdf.parent.resolve())
    # every joint and link the profile names is in the model
    for joint in [*profile.arm_joints, *profile.body_joints, *(name for names in profile.finger_joints.values() for name in names)]:
        assert f'<joint name="{joint}"' in text, joint
    for link, _ in profile.action_poses.values():
        assert f'<link name="{link}"' in text, link


def test_the_rby1_profile_ships_every_file_its_view_loads():
    profile = profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"]
    assert view.profile_for("rby1", []) is profile
    shown = view.profile_view(profile)
    assert shown["urdf"] == "model_v1.2_high_speed_gripper.urdf" and shown["camera_models"] == "camera_models.json"
    folder = profiles.urdf_path(None, profile).parent
    meshes = re.findall(r'filename="\./([^"]+)"', profiles.urdf_path(None, profile).read_text(encoding="utf-8"))
    assert meshes
    for relative in [shown["urdf"], shown["camera_models"], *sorted(set(meshes))]:
        path, _ = view.asset_file(None, profile, relative)
        assert path.parent.resolve().is_relative_to(folder.resolve())
    import numpy as np

    models = json.loads((folder / "camera_models.json").read_text(encoding="utf-8"))
    cameras = view.default_cameras(profile)
    assert set(models["roles"]) == set(cameras)
    for role, item in models["roles"].items():
        assert item["link"] == profile.roles[role].link
        for part in item["parts"]:
            assert len(part["position"]) % 3 == 0 and len(part["index"]) % 3 == 0
            assert max(part["index"]) < len(part["position"]) // 3
        # the drawn D405 stands where the view starts that camera's field of view: the lens 3.8 mm behind the
        # camera's front face and 9 mm beside its centre line (the two lenses are 18 mm apart)
        (d405,) = [part for part in item["parts"] if part["name"] == "d405"]
        vertices = np.asarray(d405["position"]).reshape(-1, 3)
        lens, axis = np.asarray(cameras[role]["t_link_cam_m"]), np.asarray(cameras[role]["R_link_cam"])[:, 2]
        centre = (vertices.min(axis=0) + vertices.max(axis=0)) / 2 - lens
        assert 0.003 < ((vertices - lens) @ axis).max() < 0.0045, role
        assert -0.010 < centre @ axis < -0.005 and 0.0085 < np.linalg.norm(centre - (centre @ axis) * axis) < 0.0095, role


def test_the_v13_cameras_are_drawn_on_the_spacer_under_each_wrist_bracket():
    import numpy as np

    profile = profiles.ROBOT_PROFILES["rby1m-v1.3"]
    folder = profiles.urdf_path(None, profile).parent
    path, _ = view.asset_file(None, profile, view.profile_view(profile)["camera_models"])
    assert path == folder / "camera_models.json"
    models = json.loads(path.read_text(encoding="utf-8"))
    cameras = view.default_cameras(profile)
    assert set(models["roles"]) == set(cameras) == {"head", "left_wrist", "right_wrist"}
    for role, item in models["roles"].items():
        assert item["link"] == profile.view_cameras[role].link
        parts: dict[str, list] = {}
        for part in item["parts"]:
            assert len(part["position"]) % 3 == 0 and len(part["index"]) % 3 == 0
            assert max(part["index"]) < len(part["position"]) // 3
            parts.setdefault(part["name"], []).append(np.asarray(part["position"]).reshape(-1, 3))
        wrist = role != "head"
        assert set(parts) == ({"spacer", "bracket", "d405", "bolt"} if wrist else {"bracket", "d405"}), role
        assert len(parts["bracket"]) == len(parts["d405"]) == 1 and len(parts.get("spacer", [])) == int(wrist), role
        if wrist:
            # The fastening part under the bracket, the same on both hands (hand frame, mm): a 30 x 30 x 19 block
            # from the gripper's side face (30 from its axis) to the end face the bracket is bolted on (60).
            (spacer,), (bracket,) = parts["spacer"], parts["bracket"]
            assert np.allclose(spacer.min(axis=0), (0.030, -0.015, 0.041), atol=2e-5), role
            assert np.allclose(spacer.max(axis=0), (0.060, 0.015, 0.060), atol=2e-5), role
            assert abs(bracket[:, 0].min() - 0.060) < 2e-5 and bracket[:, 0].max() > 0.099, role
        # The view's camera was fitted to a video, the model stands where the design has it: the lens the
        # field of view starts at is inside the drawn D405's outline, just behind its front face (the left wrist's
        # 3.9 mm behind and 9.2 mm beside the centre line as on the v1.2 robot; right 0.7 / 13.3, head 1.1 / 6.1).
        (d405,) = parts["d405"]
        lens, axis = np.asarray(cameras[role]["t_link_cam_m"]), np.asarray(cameras[role]["R_link_cam"])[:, 2]
        centre = (d405.min(axis=0) + d405.max(axis=0)) / 2 - lens
        assert 0.0005 < ((d405 - lens) @ axis).max() < 0.0045, role
        assert -0.0115 < centre @ axis < -0.007 and 0.006 < np.linalg.norm(centre - (centre @ axis) * axis) < 0.0135, role
    # the two hands' brackets differ: the left one is the longer variant, the right one the short design one
    left, right = (
        next(np.asarray(part["position"]).reshape(-1, 3) for part in models["roles"][role]["parts"] if part["name"] == "bracket")
        for role in ("left_wrist", "right_wrist")
    )
    assert left[:, 0].max() - right[:, 0].max() > 0.02


def test_a_calibrated_camera_of_a_view_mount_role_is_drawn_at_the_profiles_mount(tmp_path, toy, monkeypatch):  # noqa: F811
    settings, database, dataset, user, job, result, _ = _run(tmp_path, toy)
    path = settings.jobs_root / "robot-body-calibrations" / job["id"] / "record.json"
    stored = path.read_bytes()
    record = json.loads(stored)
    fitted = view.dataset_view(database, settings, dataset["id"], 0)["calibration"]
    assert fitted["view_mount_roles"] == []     # a profile that names none: every camera where its fit put it
    role = toy[0].roles["left_wrist"]
    other_lens = dataclasses.replace(role.intrinsics, fx=role.intrinsics.fx + 9.0, cx=role.intrinsics.cx + 5.0)
    mount = dataclasses.replace(role, starts=(((170.0, 0.0, 0.0), (0.0, 0.09, -0.05)),), intrinsics=other_lens)
    profile = dataclasses.replace(toy[0], view_cameras={"left_wrist": mount}, view_mount_roles=("left_wrist", "head"))
    monkeypatch.setitem(profiles.ROBOT_PROFILES, "toy", profile)
    seen = view.dataset_view(database, settings, dataset["id"], 0)["calibration"]
    # the head is named but has no view mount of its own, so only the wrist is the profile's
    assert seen["id"] == job["id"] and seen["view_mount_roles"] == ["left_wrist"]
    wrist, at_mount = seen["cameras"]["left_wrist"], view.default_cameras(profile)["left_wrist"]
    assert wrist["R_link_cam"] == at_mount["R_link_cam"] and wrist["t_link_cam_m"] == at_mount["t_link_cam_m"]
    assert wrist["t_link_cam_m"] == pytest.approx([0.0, 0.09, -0.05])
    assert wrist["t_link_cam_m"] != fitted["cameras"]["left_wrist"]["t_link_cam_m"]
    # the video and its intrinsics stay the calibration's; its finger values belong to the fitted pose and go
    for key in ("video_key", "link", "width", "height", "fx", "fy", "cx", "cy", "side"):
        assert wrist[key] == fitted["cameras"]["left_wrist"][key], key
    assert wrist["fx"] == record["wrists"]["left_wrist"]["f_px"] != at_mount["fx"]
    assert wrist["cx"] == record["wrists"]["left_wrist"]["cx"] != at_mount["cx"]
    assert wrist["finger_offset_m"] is None and wrist["finger_stroke_m"] is None
    assert fitted["cameras"]["left_wrist"]["finger_stroke_m"] == record["wrists"]["left_wrist"]["finger_stroke_m"]
    # every other camera, and the calibration itself, are as they were
    assert seen["cameras"]["right_wrist"] == fitted["cameras"]["right_wrist"]
    assert seen["cameras"]["head"] == fitted["cameras"]["head"]
    assert path.read_bytes() == stored
    assert calibration.verify_calibration(database, settings, job["id"])[1] == record


def test_only_the_roles_a_profile_names_and_mounts_leave_their_calibrated_pose():
    profile = profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"]
    mounts = view.default_cameras(profile)

    def calibrated(*roles: str) -> dict:
        """Cameras as a calibration record gives them, each 3 cm from its mount with the calibration's own lens."""
        cameras = {}
        for role in roles:
            cameras[role] = mounts[role] | {
                "video_key": f"observation.images.{role}",
                "t_link_cam_m": [value + 0.03 for value in mounts[role]["t_link_cam_m"]],
                "fx": mounts[role]["fx"] + 4.0,
            }
            if role != "head":
                cameras[role] |= {"finger_offset_m": 0.028, "finger_stroke_m": 0.0252}
        return cameras

    # the head has a view mount too (drawn without a calibration) but is not named: a calibrated head stays
    assert "head" in profile.view_cameras and view.profile_view(profile)["view_mount_roles"] == ["left_wrist", "right_wrist"]
    cameras = calibrated("head", "left_wrist", "right_wrist")
    before = json.loads(json.dumps(cameras))
    assert view.view_mounted(profile, cameras) == ["left_wrist", "right_wrist"]
    assert cameras["head"] == before["head"]
    for role in ("left_wrist", "right_wrist"):
        assert cameras[role]["t_link_cam_m"] == mounts[role]["t_link_cam_m"] != before[role]["t_link_cam_m"]
        assert cameras[role]["fx"] == before[role]["fx"] and cameras[role]["video_key"] == before[role]["video_key"]
        assert cameras[role]["finger_offset_m"] is None and cameras[role]["finger_stroke_m"] is None
    # a calibration need not have every camera (CalibrationCameras: only the head is required)
    for roles in ((), ("head",), ("head", "right_wrist"), ("left_wrist",)):
        cameras = calibrated(*roles)
        assert view.view_mounted(profile, cameras) == [role for role in profile.view_mount_roles if role in roles]
        assert set(cameras) == set(roles)
    # a mount on another link takes its link along: its pose is written in that link's frame
    elsewhere = dataclasses.replace(profile.view_cameras["left_wrist"], link="link_left_arm_6")
    moved = dataclasses.replace(profile, view_cameras=profile.view_cameras | {"left_wrist": elsewhere})
    cameras = calibrated("left_wrist")
    assert view.view_mounted(moved, cameras) == ["left_wrist"] and cameras["left_wrist"]["link"] == "link_left_arm_6"
    # what the function leans on, for every profile: a named role is one a calibration fits, has a view mount, and
    # the profile says how far the fingers travel (the calibration's finger values are dropped)
    assert view.profile_view(profiles.ROBOT_PROFILES["rby1m-v1.3"])["view_mount_roles"] == []
    for known in profiles.ROBOT_PROFILES.values():
        for role in known.view_mount_roles:
            assert role in known.roles and role in known.view_cameras and known.finger_travel_m, (known.id, role)


def test_the_rby1_view_draws_the_wrist_cameras_on_their_brackets_and_the_fingers_at_their_size():
    import numpy as np

    from datasetui.robot_body.urdf import Robot

    profile = profiles.ROBOT_PROFILES["rby1m-v1.2-high-speed"]
    shown = view.profile_view(profile)
    # masks and calibrations keep their values: the finger shape, and the poses a fit starts from
    assert profile.finger_shape_scale == (1.15, 0.63) and profile.finger_scale == 0.05
    assert profile.roles["head"].translation_m == (0.023, 0.0, 0.066)
    assert profile.roles["left_wrist"].starts[0] == ((159.5, 0.75, -1.5), (0.01625, 0.07125, -0.0475))
    assert profile.roles["right_wrist"].starts[0] == ((163.5, -3.25, 180.0), (0.0025, -0.0725, -0.053125))
    assert shown["roles"] == {
        "head": {"link": "link_head_2", "side": None},
        "left_wrist": {"link": "ee_left", "side": "left"},
        "right_wrist": {"link": "ee_right", "side": "right"},
    }
    # the view draws the wrists at the design mount under a calibration too; a calibrated head stays calibrated
    assert profile.view_mount_roles == ("left_wrist", "right_wrist") and set(profile.view_cameras) == set(profile.roles)
    for role, spec in profile.view_cameras.items():
        assert (spec.link, spec.side, spec.intrinsics) == (
            profile.roles[role].link, profile.roles[role].side, profile.roles[role].intrinsics
        )
    cameras = shown["default_cameras"]
    # head: the robot's left lens of the D405 on the neck bracket, the standard optical axes
    assert cameras["head"]["t_link_cam_m"] == [0.04323, 0.009, 0.057]
    assert cameras["head"]["R_link_cam"] == [list(row) for row in profile.roles["head"].rotation]
    # wrists: the outer lens of the wrist camera, 85.82 mm beside the gripper axis and 21 deg off it, looking at the
    # fingertips; the left hand's is the right hand's turned half a turn about the gripper axis (not mirrored)
    right, left = cameras["right_wrist"], cameras["left_wrist"]
    assert right["t_link_cam_m"] == pytest.approx([0.0, -0.08582, -0.0506])
    assert left["t_link_cam_m"] == pytest.approx([0.0, 0.08582, -0.0506])
    half_turn = np.diag([-1.0, -1.0, 1.0])
    assert np.allclose(np.asarray(left["R_link_cam"]), half_turn @ np.asarray(right["R_link_cam"]))
    for camera in (right, left):
        R = np.asarray(camera["R_link_cam"])
        assert np.isclose(np.linalg.det(R), 1.0)
        assert np.degrees(np.arccos(R[:, 2] @ np.array([0.0, 0.0, -1.0]))) == pytest.approx(21.0)
        assert abs(R[0, 0]) == pytest.approx(1.0)   # the picture's right is the fingers' opening direction
    # fingers: thickness 1.89 x the 6 mm plate, moved so that the inner faces (the scales' fixed point) touch at
    # gripper value 0 and stand 89.4 mm apart at 1
    assert shown["finger_shape_scale"] == [1.89, 0.92] and shown["finger_travel_m"] == [0.053, 0.0083]
    robot = Robot(profiles.urdf_path(None, profile))
    inner_face = np.array([*profile.finger_pivot_m, 1.0])
    thickness = 0.006 * shown["finger_shape_scale"][0]
    for side in ("right", "left"):
        camera = cameras[f"{side}_wrist"]
        T_cam = np.eye(4)
        T_cam[:3, :3], T_cam[:3, 3] = np.asarray(camera["R_link_cam"]), camera["t_link_cam_m"]
        finger_1, finger_2 = profile.finger_joints[side]
        outer, columns = [], []
        for travel in shown["finger_travel_m"]:
            links = robot.fk({finger_1: travel, finger_2: -travel})
            in_hand = np.linalg.inv(links[camera["link"]])
            faces = [in_hand @ links[f"ee_finger_{side[0]}{finger}"] @ inner_face for finger in ("1", "2")]
            outer.append(np.linalg.norm(faces[0] - faces[1]) + 2 * thickness)
            for face in faces:
                # the fingertip, 52.5 mm further along the hand than the scales' fixed point
                x, y, z = (np.linalg.inv(T_cam) @ (face + np.array([0.0, 0.0, -0.0525, 0.0])))[:3]
                u, v = camera["fx"] * x / z + camera["cx"], camera["fy"] * y / z + camera["cy"]
                # 10 cm in front of the lens, in the picture's lower third
                assert 0.10 < z < 0.12 and camera["height"] * 2 / 3 < v < camera["height"], (side, travel)
                columns.append(u)
        # across the two outer faces: 22.7 mm closed, 112 mm fully open
        assert outer[0] == pytest.approx(0.0227, abs=0.0001) and outer[1] == pytest.approx(0.112, abs=0.0002)
        closed_1, closed_2, open_1, open_2 = columns
        assert closed_1 == pytest.approx(camera["cx"]) and closed_2 == pytest.approx(camera["cx"])
        assert min(open_1, open_2) < camera["cx"] - 100 and max(open_1, open_2) > camera["cx"] + 100
        assert 0 < min(open_1, open_2) and max(open_1, open_2) < camera["width"]
    json.dumps(shown)
