"""Camera extrinsic fits without labels.

Head camera: the camera is fixed, so pixels that move against the episode's
median background are the arms. The mount pose is pattern-searched so the
rendered arm silhouettes (convex hulls) cover those pixels.

Wrist camera: first against the camera's own fingers (pixels that stay dark in
the dense opening bins), fitting the mount pose and the finger offset/stroke
so the rendered fingers cover them at every opening; then refined against
SAM 3 "robotic arm" masks of the other arm, which the finger fit alone leaves
60-150 px off.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass

import numpy as np

from datasetui.robot_body.kinematics import camera_from_link, finger_shape, finger_values, pose_matrix, rpy
from datasetui.robot_body.profiles import RobotProfile, RoleSpec
from datasetui.robot_body.render import Renderer
from datasetui.robot_body.urdf import Robot


def iou(prediction: np.ndarray, target: np.ndarray) -> float:
    union = np.count_nonzero(prediction | target)
    return float(np.count_nonzero(prediction & target) / union) if union else 0.0


def pattern_search(
    score: Callable[[np.ndarray], float],
    start: np.ndarray,
    steps: np.ndarray,
    *,
    rounds: int = 5,
    tolerance: float = 1e-4,
    on_round: Callable[[int, float], None] | None = None,
) -> tuple[np.ndarray, float]:
    """Coordinate pattern search; steps halve each round. Returns (best params, best score)."""
    x = np.asarray(start, dtype=float).copy()
    steps = np.asarray(steps, dtype=float).copy()
    best = score(x)
    for round_index in range(rounds):
        improved = True
        while improved:
            improved = False
            for i in range(len(x)):
                if steps[i] == 0:
                    continue
                for sign in (1.0, -1.0):
                    trial = x.copy()
                    trial[i] += sign * steps[i]
                    value = score(trial)
                    if value > best + tolerance:
                        x, best, improved = trial, value, True
        steps /= 2.0
        if on_round is not None:
            on_round(round_index, best)
    return x, best


def simplex_search(
    score: Callable[[np.ndarray], float],
    start: np.ndarray,
    steps: np.ndarray,
    *,
    max_evaluations: int = 900,
    tolerance: float = 1e-4,
    on_round: Callable[[int, float], None] | None = None,
) -> tuple[np.ndarray, float]:
    """Nelder-Mead from `start` with an initial simplex of one step per parameter
    (parameters with a zero step are frozen). Moves several coupled parameters at
    once, which the coordinate pattern search cannot (camera distance against
    finger offset). Returns (best params, best score)."""
    from scipy import optimize

    start = np.asarray(start, dtype=float).copy()
    steps = np.asarray(steps, dtype=float)
    free = np.flatnonzero(steps != 0)
    if free.size == 0:
        return start, score(start)
    best = {"x": start.copy(), "value": score(start), "evaluations": 1}

    def objective(reduced: np.ndarray) -> float:
        x = start.copy()
        x[free] = reduced
        value = score(x)
        best["evaluations"] += 1
        if value > best["value"]:
            best["x"], best["value"] = x.copy(), value
        if on_round is not None and best["evaluations"] % 100 == 0:
            on_round(best["evaluations"] // 100, best["value"])
        return -value

    simplex = np.vstack([start[free]] + [start[free] + np.eye(free.size)[i] * steps[free][i] for i in range(free.size)])
    optimize.minimize(
        objective, start[free], method="Nelder-Mead",
        options={"initial_simplex": simplex, "maxfev": max_evaluations, "xatol": 1e-4, "fatol": tolerance, "adaptive": True},
    )
    if on_round is not None:
        on_round(best["evaluations"] // 100 + 1, best["value"])
    return best["x"], best["value"]


def moved_pixel_targets(
    grays: Sequence[np.ndarray],
    median: np.ndarray,
    *,
    threshold: float = 35.0,
    open_size: int = 5,
) -> list[np.ndarray]:
    """bool masks of pixels that differ from the median background (the moving arms)."""
    from scipy import ndimage

    structure = np.ones((open_size, open_size), dtype=bool)
    targets = []
    for gray in grays:
        moved = np.abs(np.asarray(gray, dtype=float) - median) > threshold
        targets.append(ndimage.binary_opening(moved, structure=structure))
    return targets


@dataclass
class HeadFit:
    d_rpy_deg: list[float]
    t_link_cam_m: list[float]
    R_link_cam: list[list[float]]
    score_iou: float
    start_iou: float
    frames: int


def head_rotation(role: RoleSpec, d_rpy_deg: Sequence[float]) -> np.ndarray:
    base = np.asarray(role.rotation, dtype=float)
    return base @ rpy(*np.deg2rad(np.asarray(d_rpy_deg, dtype=float)))


def fit_head_camera(
    renderer: Renderer,
    role: RoleSpec,
    samples: Sequence[tuple[dict[str, float], dict[str, np.ndarray], np.ndarray]],
    *,
    rounds: int = 6,
    steps: Sequence[float] = (4.0, 4.0, 4.0, 0.03, 0.03, 0.03),
    on_round: Callable[[int, float], None] | None = None,
) -> HeadFit:
    """samples: (joint dict, fk poses, moved-pixel target) per fit frame. The renderer should use hulls."""

    def score(params: np.ndarray) -> float:
        R = head_rotation(role, params[:3])
        t = params[3:6]
        values = []
        for q, poses, target in samples:
            masks = renderer.masks(q, camera_from_link(poses, role.link, R, t), poses=poses)
            values.append(iou(masks["right"] | masks["left"], target))
        return float(np.mean(values)) if values else 0.0

    start = np.array([0.0, 0.0, 0.0, *role.translation_m], dtype=float)
    start_score = score(start)
    best, best_score = pattern_search(score, start, np.asarray(steps), rounds=rounds, on_round=on_round)
    return HeadFit(
        d_rpy_deg=[float(v) for v in best[:3]],
        t_link_cam_m=[float(v) for v in best[3:6]],
        R_link_cam=head_rotation(role, best[:3]).tolist(),
        score_iou=best_score,
        start_iou=start_score,
        frames=len(samples),
    )


@dataclass
class WristFit:
    rpy_deg_ee_to_cam: list[float]
    t_ee_cam_m: list[float]
    T_ee_cam: list[list[float]]
    score_iou_lut: float | None = None
    score_iou_other_arm: float | None = None
    score_iou_other_arm_start: float | None = None
    frames: int = 0
    finger_offset_m: float = 0.0            # own fingers: s = offset + stroke * (1 - opening)
    finger_stroke_m: float | None = None    # None = the profile's nominal stroke
    finger_scale: list[float] | None = None  # finger fit v3: the profile's finger thickness and width scales it rendered with


MIN_FINGER_STROKE_M = 0.005
# Finger-top term of the wrist fit: IoU alone scores a pose rotated 16 deg about the view axis about as well as
# the level one. Per degree of finger-top-line tilt beyond TOPS_TILT_FREE_DEG and per pixel (at 640 rows) of
# finger-top offset beyond TOPS_FREE_PX, against the open bin's dark fingers.
TOPS_TILT_FREE_DEG = 1.0
TOPS_TILT_PENALTY = 0.005
TOPS_FREE_PX = 6.0
TOPS_PX_PENALTY = 0.002
TOPS_MISSING_PENALTY = 0.1


def tops_penalty(prediction: np.ndarray, goal: Sequence[tuple[int, float]]) -> float:
    """Score penalty of a rendered open gripper whose finger tops are off the target's (see TOPS_*)."""
    from datasetui.robot_body.lut import finger_tops, tops_tilt_deg

    tops = finger_tops(prediction)
    if tops is None:
        return TOPS_MISSING_PENALTY
    per_px = 640.0 / prediction.shape[0]
    tilt = abs(tops_tilt_deg(tops) - tops_tilt_deg(goal))
    offset = per_px * max(abs(tops[0][0] - goal[0][0]), abs(tops[1][0] - goal[1][0]))
    return TOPS_TILT_PENALTY * max(0.0, tilt - TOPS_TILT_FREE_DEG) + TOPS_PX_PENALTY * max(0.0, offset - TOPS_FREE_PX)


def _ee_links(robot: Robot, profile: RobotProfile, side: str) -> list[str]:
    """The gripper body link and the two finger links of one side."""
    ee = profile.roles[f"{side}_wrist"].link
    return [ee, *[robot.joints[name]["child"] for name in profile.finger_joints[side]]]


def shaped_poses(poses: dict[str, np.ndarray], robot: Robot, profile: RobotProfile, side: str,
                 scale: Sequence[float] | None) -> dict[str, np.ndarray]:
    """Link poses whose finger links of `side` also scale their meshes by a finger shape (`finger_shape` about
    the profile's finger pivot); `scale` None leaves the poses as they are."""
    if scale is None:
        return poses
    shape = finger_shape(profile.finger_pivot_m, scale)
    shaped = dict(poses)
    for name in profile.finger_joints[side]:
        link = robot.joints[name]["child"]
        shaped[link] = poses[link] @ shape
    return shaped


def fit_wrist_from_lut(
    renderer: Renderer,
    robot: Robot,
    profile: RobotProfile,
    role: RoleSpec,
    targets: dict[float, np.ndarray],
    *,
    rounds: int = 5,
    refine_top: int = 3,
    steps: Sequence[float] = (8.0, 8.0, 8.0, 0.03, 0.03, 0.03, 0.008, 0.008),
    fit_fingers: bool = True,
    starts: Sequence[Sequence[float]] | None = None,
    method: str = "pattern",
    tops: tuple[float, Sequence[tuple[int, float]]] | None = None,
    finger_scale: Sequence[float] | None = None,
    max_evaluations: int = 900,
    on_round: Callable[[int, float], None] | None = None,
) -> WristFit:
    """targets: {opening: own-finger mask} for the dense bins.

    `tops`: (opening, finger tops of its target from `lut.finger_tops`) of the open bin; the
    rendered fingers' tops at that opening are held to it (`tops_penalty`), which fixes the
    rotation about the view axis that the IoU leaves loose. The returned score is the mean IoU.

    `starts`: 8-vectors (rpy deg, xyz m, finger offset m, finger stroke m) to
    search from instead of the profile's start poses (e.g. a previous fit).
    `finger_scale`: the fingers are rendered with these fixed (thickness, width)
    mesh scales (`shaped_poses`, finger fit v3); they are not searched.
    `method`: "pattern" (coordinate search, robust from coarse starts) or
    "simplex" (Nelder-Mead, better at coupled parameters near a good start).

    Searches the mount pose (rpy, xyz) and, with `fit_fingers`, the finger
    offset and stroke (metres): the mesh's open pose and nominal stroke are
    a few millimetres off the real gripper, which shows as fingers rendered
    too far apart when closed and too narrow when open.

    Renders the fingers AND the gripper body: the targets show no body, so a
    pose that puts the body in view is penalised (a fit on the fingers alone
    can put the camera behind the body).
    """
    side = role.side
    links = _ee_links(robot, profile, side)
    nominal = float(profile.finger_scale)

    def mean_iou(params: np.ndarray, penalties: list[float] | None = None) -> float:
        offset, stroke = float(params[6]), float(params[7])
        if stroke < MIN_FINGER_STROKE_M or stroke > 3.0 * nominal or abs(offset) > nominal:
            return 0.0
        T_ee_cam = pose_matrix(params[:3], params[3:6])
        values = []
        for opening, target in targets.items():
            q = finger_values(profile, side, opening, offset_m=offset, stroke_m=stroke)
            poses = shaped_poses(robot.fk(q), robot, profile, side, finger_scale)
            prediction = renderer.silhouette(q, np.linalg.inv(poses[role.link] @ T_ee_cam), links=links, poses=poses)
            values.append(iou(prediction, target))
            if penalties is not None and tops is not None and opening == tops[0]:
                penalties.append(tops_penalty(prediction, tops[1]))
        return float(np.mean(values)) if values else 0.0

    def score(params: np.ndarray) -> float:
        if tops is None:
            return mean_iou(params)
        penalties: list[float] = []
        value = mean_iou(params, penalties)
        return value - sum(penalties) if value > 0.0 else 0.0

    search_steps = np.asarray(steps, dtype=float).copy()
    if not fit_fingers:
        search_steps[6:] = 0.0
    if starts is None:
        candidates = [np.array([*angles, *offset, 0.0, nominal], dtype=float) for angles, offset in role.starts]
    else:
        candidates = [np.asarray(start, dtype=float).reshape(8) for start in starts]
    ranked = sorted(((score(c), c) for c in candidates), key=lambda item: -item[0])
    best_params, best_score = ranked[0][1], ranked[0][0]
    for _, candidate in ranked[:refine_top]:
        if method == "simplex":
            params, value = simplex_search(score, candidate, search_steps, max_evaluations=max_evaluations, on_round=on_round)
        else:
            params, value = pattern_search(score, candidate, search_steps, rounds=rounds, on_round=on_round)
        if value > best_score:
            best_params, best_score = params, value
    return WristFit(
        rpy_deg_ee_to_cam=[float(v) for v in best_params[:3]],
        t_ee_cam_m=[float(v) for v in best_params[3:6]],
        T_ee_cam=pose_matrix(best_params[:3], best_params[3:6]).tolist(),
        score_iou_lut=best_score if tops is None else mean_iou(best_params),
        frames=len(targets),
        finger_offset_m=float(best_params[6]),
        finger_stroke_m=float(best_params[7]),
        finger_scale=[float(v) for v in finger_scale] if finger_scale is not None else None,
    )


def refine_wrist_with_sam3(
    renderer: Renderer,
    robot: Robot,
    profile: RobotProfile,
    role: RoleSpec,
    fit: WristFit,
    samples: Sequence[tuple[dict[str, float], np.ndarray, np.ndarray]],
    *,
    rounds: int = 5,
    steps: Sequence[float] = (4.0, 4.0, 4.0, 0.02, 0.02, 0.02),
    finger_steps: Sequence[float] = (0.004, 0.004),
    min_union_px: int = 500,
    finger_targets: dict[float, np.ndarray] | None = None,
    finger_renderer: Renderer | None = None,
    on_round: Callable[[int, float], None] | None = None,
) -> WristFit:
    """samples: (joint dict, SAM 3 other-arm target, own-gripper exclusion) per frame.

    Prediction = rendered other arm + torso outside the own gripper; the renderer
    should use hulls for speed.

    With `finger_targets` ({opening: own-finger mask}) and `finger_renderer` (full
    meshes) the search also keeps the own fingers on their targets, moving the
    finger offset/stroke along with the pose: the fingers alone leave the camera
    distance ambiguous (a camera further back with wider fingers looks the same),
    the other arm alone leaves the fingers off. Score = mean of the two IoUs.
    """
    other = "left" if role.side == "right" else "right"
    links = _ee_links(robot, profile, role.side)
    nominal = float(profile.finger_scale)
    goals = finger_targets if finger_targets and finger_renderer is not None else {}

    def other_arm_score(params: np.ndarray) -> float:
        T_ee_cam = pose_matrix(params[:3], params[3:6])
        values = []
        for q, target, own in samples:
            poses = robot.fk(q)
            masks = renderer.masks(q, np.linalg.inv(poses[role.link] @ T_ee_cam), poses=poses)
            prediction = (masks[other] | masks["body"]) & ~own
            goal = target & ~own
            if np.count_nonzero(prediction | goal) < min_union_px:
                continue
            values.append(iou(prediction, goal))
        return float(np.mean(values)) if values else 0.0

    def finger_score(params: np.ndarray) -> float:
        offset, stroke = float(params[6]), float(params[7])
        if not goals:
            return 0.0
        if stroke < MIN_FINGER_STROKE_M or stroke > 3.0 * nominal or abs(offset) > nominal:
            return 0.0
        T_ee_cam = pose_matrix(params[:3], params[3:6])
        values = []
        for opening, target in goals.items():
            q = finger_values(profile, role.side, opening, offset_m=offset, stroke_m=stroke)
            poses = shaped_poses(robot.fk(q), robot, profile, role.side, fit.finger_scale)
            prediction = finger_renderer.silhouette(q, np.linalg.inv(poses[role.link] @ T_ee_cam), links=links, poses=poses)
            values.append(iou(prediction, target))
        return float(np.mean(values)) if values else 0.0

    def score(params: np.ndarray) -> float:
        value = other_arm_score(params)
        return 0.5 * (value + finger_score(params)) if goals else value

    stroke0 = nominal if fit.finger_stroke_m is None else float(fit.finger_stroke_m)
    start = np.array([*fit.rpy_deg_ee_to_cam, *fit.t_ee_cam_m, fit.finger_offset_m, stroke0], dtype=float)
    search_steps = np.array([*steps, *(finger_steps if goals else (0.0, 0.0))], dtype=float)
    start_score = other_arm_score(start)
    best, _ = pattern_search(score, start, search_steps, rounds=rounds, on_round=on_round)
    return WristFit(
        rpy_deg_ee_to_cam=[float(v) for v in best[:3]],
        t_ee_cam_m=[float(v) for v in best[3:6]],
        T_ee_cam=pose_matrix(best[:3], best[3:6]).tolist(),
        score_iou_lut=finger_score(best) if goals else fit.score_iou_lut,
        score_iou_other_arm=other_arm_score(best),
        score_iou_other_arm_start=start_score,
        frames=len(samples),
        finger_offset_m=float(best[6]),
        finger_stroke_m=float(best[7]),
        finger_scale=fit.finger_scale,
    )
