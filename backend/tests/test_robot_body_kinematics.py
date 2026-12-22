from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from datasetui.robot_body import kinematics, profiles  # noqa: E402
from datasetui.robot_body.urdf import Robot, file_sha256, load_robot  # noqa: E402
from datasetui.robot_body.errors import RobotBodyUnavailableError  # noqa: E402
from robot_body_fixtures import toy_profile, write_synthetic_urdf  # noqa: E402


def test_rpy_matches_urdf_convention():
    R = kinematics.rpy(0.0, 0.0, np.pi / 2)
    assert np.allclose(R @ np.array([1.0, 0.0, 0.0]), [0.0, 1.0, 0.0])
    R = kinematics.rpy(np.pi / 2, 0.0, 0.0)
    assert np.allclose(R @ np.array([0.0, 1.0, 0.0]), [0.0, 0.0, 1.0])


def test_forward_kinematics_of_the_synthetic_urdf(tmp_path: Path):
    robot = Robot(write_synthetic_urdf(tmp_path))
    assert robot.base == "base"
    poses = robot.fk({"j1": np.pi / 2, "j_right": 0.0, "j_left": 0.25})
    # link_1 sits 1 m up and is rotated 90 deg about z
    assert np.allclose(poses["link_1"][:3, 3], [0.0, 0.0, 1.0])
    # right_tool is 1 m along link_1's x, which now points along world y
    assert np.allclose(poses["right_tool"][:3, 3], [0.0, 1.0, 1.0], atol=1e-9)
    # the prismatic left_tool moved 0.25 m along its axis (world y after the rotation): -1 + 0.25
    assert np.allclose(poses["left_tool"][:3, 3], [0.0, -0.75, 1.0], atol=1e-9)
    # fixed joint
    assert np.allclose(poses["head_link"][:3, 3], [0.0, 0.0, 1.5], atol=1e-9)
    # a revolute joint rotates its child frame
    tilted = robot.fk({"j_right": np.pi / 2})
    assert np.allclose(tilted["right_tool"][:3, :3] @ np.array([1.0, 0.0, 0.0]), [0.0, 0.0, -1.0], atol=1e-9)


def test_finger_values_and_joint_values():
    profile = toy_profile()
    assert kinematics.finger_values(profile, "right", 1.0) == {"f_r1": 0.0, "f_r2": 0.0}
    closed = kinematics.finger_values(profile, "left", 0.0)
    assert closed == pytest.approx({"f_l1": 0.05, "f_l2": -0.05})
    # a wrist calibration's finger fit: s = offset + stroke * (1 - opening)
    fitted = kinematics.finger_values(profile, "left", 0.5, offset_m=0.01, stroke_m=0.03)
    assert fitted == pytest.approx({"f_l1": 0.025, "f_l2": -0.025})
    q_fit = kinematics.joint_values(profile, [0.3, -0.2, 0.5, 1.0], torso_deg=[90.0], head_deg=[],
                                    finger_fit={"left": (0.01, 0.03), "right": (0.0, None)})
    assert q_fit["f_l1"] == pytest.approx(0.01) and q_fit["f_r1"] == pytest.approx(0.025)
    q = kinematics.joint_values(profile, [0.3, -0.2, 0.5, 1.0], torso_deg=[90.0], head_deg=[])
    assert q["j1"] == pytest.approx(np.pi / 2)
    assert q["j_right"] == pytest.approx(0.3)
    assert q["j_left"] == pytest.approx(-0.2)
    assert q["f_r1"] == pytest.approx(0.025)
    assert q["f_l1"] == pytest.approx(0.0)
    with pytest.raises(ValueError, match="상태 벡터 길이"):
        kinematics.joint_values(profile, [0.0, 0.0], torso_deg=[0.0], head_deg=[])
    with pytest.raises(ValueError, match="각도 개수"):
        kinematics.joint_values(profile, [0.0] * 4, torso_deg=[0.0, 0.0], head_deg=[])


def test_camera_from_link_inverts_the_mount():
    poses = {"cam": kinematics.tf((1.0, 2.0, 3.0), (0.0, 0.0, np.pi / 2))}
    R = np.eye(3)
    t = np.array([0.1, 0.0, 0.0])
    T_cam_from_base = kinematics.camera_from_link(poses, "cam", R, t)
    world_camera_origin = poses["cam"] @ np.array([0.1, 0.0, 0.0, 1.0])
    assert np.allclose(T_cam_from_base @ world_camera_origin, [0.0, 0.0, 0.0, 1.0])


def test_rby1_profile_layout():
    profile = profiles.get_profile("rby1m-v1.2-high-speed")
    assert profile.state_dim == 16
    assert profile.arm_joints["right_arm_0"] == 0 and profile.arm_joints["left_arm_6"] == 13
    assert profile.gripper_columns == {"right": 14, "left": 15}
    assert profile.link_group("link_right_arm_3") == "right"
    assert profile.link_group("ee_finger_l1") == "left"
    assert profile.link_group("link_torso_1") == "base"
    assert profile.link_group("link_head_2") == "body"
    assert profiles.default_roles(
        profile, ["observation.images.front", "observation.images.left", "observation.images.right"]
    ) == {
        "head": "observation.images.front",
        "left_wrist": "observation.images.left",
        "right_wrist": "observation.images.right",
    }
    # the wrist stream intrinsics describe the rotated 480x640 frame
    wrist = profile.roles["left_wrist"].intrinsics
    assert (wrist.width, wrist.height) == (480, 640)
    with pytest.raises(ValueError):
        profiles.get_profile("nope")


def test_bundled_urdf_matches_its_digest():
    profile = profiles.get_profile("rby1m-v1.2-high-speed")
    path = profiles.urdf_path(None, profile)
    assert path.is_file()
    assert file_sha256(path) == profile.urdf_sha256
    robot = load_robot(None, profile)
    assert {"ee_left", "ee_right", "link_head_2"} <= set(robot.visuals)
    assert robot.joints["gripper_finger_r1"]["type"] == "prismatic"


def test_intrinsics_scaling():
    k = profiles.Intrinsics(fx=400.0, fy=400.0, cx=320.0, cy=240.0, width=640, height=480)
    scaled = k.scaled_to(1280, 960)
    assert scaled.fx == 800.0 and scaled.cx == 640.0
    with pytest.raises(ValueError):
        k.scaled_to(640, 640)


def test_load_robot_rejects_a_changed_urdf(tmp_path: Path):
    path = write_synthetic_urdf(tmp_path)
    profile = toy_profile(urdf_sha256="0" * 64)
    settings = type("S", (), {"robot_assets_root": tmp_path})()
    with pytest.raises(RobotBodyUnavailableError):
        load_robot(settings, profile)
    good = toy_profile(urdf_sha256=file_sha256(path))
    assert load_robot(settings, good).base == "base"


def test_finger_shape_scales_thickness_and_width_about_the_pivot():
    shape = kinematics.finger_shape((0.05, 0.0, 0.0), (0.5, 2.0))
    assert shape @ np.array([0.05, 0.01, 0.03, 1.0]) == pytest.approx([0.05, 0.02, 0.03, 1.0])
    assert shape @ np.array([0.06, 0.0, -0.05, 1.0]) == pytest.approx([0.055, 0.0, -0.05, 1.0])
    assert np.array_equal(kinematics.finger_shape((0.05, 0.0, 0.0), (1.0, 1.0)), np.eye(4))
