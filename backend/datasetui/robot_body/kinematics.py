"""Joint vectors and camera poses from a dataset state row (numpy only)."""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

from datasetui.robot_body.profiles import RobotProfile


def rpy(roll: float, pitch: float, yaw: float) -> np.ndarray:
    """URDF rotation convention: Rz(yaw) @ Ry(pitch) @ Rx(roll)."""
    cr, sr = np.cos(roll), np.sin(roll)
    cp, sp = np.cos(pitch), np.sin(pitch)
    cy, sy = np.cos(yaw), np.sin(yaw)
    rz = np.array([[cy, -sy, 0.0], [sy, cy, 0.0], [0.0, 0.0, 1.0]])
    ry = np.array([[cp, 0.0, sp], [0.0, 1.0, 0.0], [-sp, 0.0, cp]])
    rx = np.array([[1.0, 0.0, 0.0], [0.0, cr, -sr], [0.0, sr, cr]])
    return rz @ ry @ rx


def tf(xyz: Sequence[float] = (0.0, 0.0, 0.0), rot: Sequence[float] = (0.0, 0.0, 0.0)) -> np.ndarray:
    matrix = np.eye(4)
    matrix[:3, :3] = rpy(*rot)
    matrix[:3, 3] = xyz
    return matrix


def pose_matrix(rpy_deg: Sequence[float], xyz_m: Sequence[float]) -> np.ndarray:
    """4x4 transform from roll/pitch/yaw in degrees and a translation in metres."""
    return tf(xyz_m, np.deg2rad(np.asarray(rpy_deg, dtype=float)))


FingerFit = dict[str, tuple[float, float | None]]   # side -> (offset_m, stroke_m) fitted by a wrist calibration


def finger_values(
    profile: RobotProfile, side: str, opening: float, *, offset_m: float = 0.0, stroke_m: float | None = None
) -> dict[str, float]:
    """Prismatic finger joints for an opening in [0 = closed, 1 = open].

    The finger meshes are modelled fully open; finger 1 slides along -x and
    finger 2 is mounted yaw-pi, so q1 = +s, q2 = -s moves both inward by
    s = offset + stroke * (1 - opening). The profile gives the nominal stroke;
    a wrist calibration fits offset and stroke to the camera's own fingers.
    """
    stroke = profile.finger_scale if stroke_m is None else float(stroke_m)
    s = float(offset_m) + stroke * (1.0 - float(np.clip(opening, 0.0, 1.0)))
    first, second = profile.finger_joints[side]
    return {first: s, second: -s}


def finger_shape(pivot_m: Sequence[float], scale: Sequence[float]) -> np.ndarray:
    """4x4 scaling of a finger mesh in its link frame about `pivot_m`: thickness `scale[0]` along x (the closing
    direction) and width `scale[1]` along y; the length is kept."""
    factors = np.array([float(scale[0]), float(scale[1]), 1.0])
    matrix = np.diag([*factors, 1.0])
    matrix[:3, 3] = np.asarray(pivot_m, dtype=float) * (1.0 - factors)
    return matrix


def joint_values(
    profile: RobotProfile,
    state_row: Sequence[float],
    torso_deg: Sequence[float],
    head_deg: Sequence[float],
    finger_fit: FingerFit | None = None,
) -> dict[str, float]:
    """Joint dict for one state row; torso and head come from the dataset settings,
    finger offset/stroke per side from the wrist calibrations (nominal when absent)."""
    state = np.asarray(state_row, dtype=float).reshape(-1)
    if state.shape[0] != profile.state_dim:
        raise ValueError(
            f"상태 벡터 길이({state.shape[0]})가 로봇 프로필({profile.state_dim})과 다릅니다."
        )
    if len(torso_deg) != len(profile.torso_joints) or len(head_deg) != len(profile.head_joints):
        raise ValueError("몸통·머리 각도 개수가 로봇 프로필과 다릅니다.")
    values = {name: float(np.deg2rad(angle)) for name, angle in zip(profile.torso_joints, torso_deg)}
    values.update({name: float(np.deg2rad(angle)) for name, angle in zip(profile.head_joints, head_deg)})
    values.update({name: float(state[column]) for name, column in profile.arm_joints.items()})
    for side, column in profile.gripper_columns.items():
        offset, stroke = (finger_fit or {}).get(side, (0.0, None))
        values.update(finger_values(profile, side, float(state[column]), offset_m=offset, stroke_m=stroke))
    return values


def camera_from_link(T_links: dict[str, np.ndarray], link: str, R: np.ndarray, t: np.ndarray) -> np.ndarray:
    """World(base) -> camera transform for a camera mounted on `link` at [R|t]."""
    mount = np.eye(4)
    mount[:3, :3] = np.asarray(R, dtype=float)
    mount[:3, 3] = np.asarray(t, dtype=float)
    return np.linalg.inv(T_links[link] @ mount)
