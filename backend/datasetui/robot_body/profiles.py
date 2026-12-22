"""Built-in robot profiles: URDF, state layout, camera roles and fit starting points.

Pure python so the API image can list profiles without numpy-heavy imports.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

from datasetui.config import Settings

ROLES = ("head", "left_wrist", "right_wrist")
# Label values of a robot body mask, by arm side and body.
LABEL_RIGHT, LABEL_LEFT, LABEL_BODY = 1, 2, 3
GROUP_LABELS = {"right": LABEL_RIGHT, "left": LABEL_LEFT, "body": LABEL_BODY}


@dataclass(frozen=True)
class Intrinsics:
    fx: float
    fy: float
    cx: float
    cy: float
    width: int
    height: int

    @property
    def f(self) -> float:
        return 0.5 * (self.fx + self.fy)

    def scaled_to(self, width: int, height: int) -> "Intrinsics":
        """Same camera at another resolution; the aspect ratio must match."""
        if width == self.width and height == self.height:
            return self
        if abs(width / height - self.width / self.height) > 1e-3:
            raise ValueError(
                f"영상 비율({width}x{height})이 보정 해상도({self.width}x{self.height})와 다릅니다."
            )
        scale = width / self.width
        return Intrinsics(
            fx=self.fx * scale,
            fy=self.fy * scale,
            cx=self.cx * scale,
            cy=self.cy * scale,
            width=width,
            height=height,
        )

    def as_dict(self) -> dict:
        return {"fx": self.fx, "fy": self.fy, "cx": self.cx, "cy": self.cy, "width": self.width, "height": self.height}


@dataclass(frozen=True)
class RoleSpec:
    role: str
    link: str                       # URDF link the camera is mounted on
    intrinsics: Intrinsics          # as delivered in the dataset stream (wrist streams are rotated)
    # Head: optical axes in the link frame and the measured mount offset (fit start).
    rotation: tuple[tuple[float, ...], ...] | None = None
    translation_m: tuple[float, ...] | None = None
    # Wrist: own gripper side and fit starting poses (rpy deg, xyz m) in the ee frame,
    # best known first.
    side: str | None = None
    starts: tuple[tuple[tuple[float, float, float], tuple[float, float, float]], ...] = ()


@dataclass(frozen=True)
class RobotProfile:
    id: str
    label: str
    urdf_relpath: str
    urdf_sha256: str
    state_dim: int
    arm_joints: dict[str, int]              # joint name -> state column
    gripper_columns: dict[str, int]         # side -> state column (1.0 = open)
    finger_joints: dict[str, tuple[str, str]]
    finger_scale: float
    torso_joints: tuple[str, ...]
    head_joints: tuple[str, ...]
    default_torso_deg: tuple[float, ...]
    default_head_deg: tuple[float, ...]
    roles: dict[str, RoleSpec]
    role_name_patterns: dict[str, tuple[str, ...]] = field(default_factory=dict)
    # finger mesh point (link frame, m) that the finger shape scales keep in place: inner face, centre line
    finger_pivot_m: tuple[float, float, float] = (0.0, 0.0, 0.0)
    # (thickness, width) scales of the finger mesh to the real fingers, the same for every robot with this gripper
    # model (finger fit v3 renders with them; None = the mesh as is)
    finger_shape_scale: tuple[float, float] | None = None
    # info.json robot_type values this profile draws in the episode viewer's 3D view (name_markers below tell
    # profiles of one type apart)
    robot_types: tuple[str, ...] = ()
    # camera + bracket meshes in their mount-link frames for the 3D view
    camera_models_relpath: str | None = None
    # the torso the 3D view draws when none was typed for a calibration (the state has no torso); None = the
    # calibration default above
    view_torso_deg: tuple[float, ...] | None = None
    # torso and head joint name -> state column, for a recording whose state has them (the 3D view then draws
    # them from the state, not from the angles above)
    body_joints: dict[str, int] = field(default_factory=dict)
    # Several profiles can draw one robot_type. The one whose marker is found in a value name of the dataset's
    # observation.state or action draws it; the one without markers draws the rest.
    name_markers: tuple[str, ...] = ()
    # 3D view only: finger joint 1's value (m) at gripper value 0 and at 1, finger 2 mirrored; None = the finger
    # mesh stands open and closes inward by finger_scale * (1 - value), or by a calibration's own finger offset and
    # stroke
    finger_travel_m: tuple[float, float] | None = None
    # 3D view only: (thickness, width) scales the view draws the finger with; None = finger_shape_scale
    view_finger_shape_scale: tuple[float, float] | None = None
    # side -> (link, action name prefix) of an action that commands hand poses instead of joints: the pose of
    # `link` in the base frame as <prefix>.x/.y/.z (m) and <prefix>.wx/.wy/.wz (rotation vector, rad)
    action_poses: dict[str, tuple[str, str]] = field(default_factory=dict)
    # Camera mounts only the 3D view draws: for a robot no calibration can be run with (``roles`` stays empty, so
    # no calibration and no masks), and in place of a role's fit start for a dataset without a calibration. Each
    # mount is written like a role: a wrist's pose in its link frame as starts[0] (rpy deg, xyz m) and its side, a
    # head's as rotation and translation_m or as starts[0]. Their videos are found by role_name_patterns as well.
    view_cameras: dict[str, RoleSpec] = field(default_factory=dict)
    # Roles the 3D view draws at their view_cameras mount even when a calibration fitted them. A wrist camera sees
    # only its own fingers, so its fit cannot tell a near lens and thin fingers from a far lens and thick fingers:
    # the pair it finds draws the same masks, but stands the lens where no bracket holds it.
    view_mount_roles: tuple[str, ...] = ()

    def state_names(self) -> list[str | None]:
        """The name each state column must have in the dataset (a trailing ``.pos`` aside); None = not read."""
        names: list[str | None] = [None] * self.state_dim
        for joint, column in (self.arm_joints | self.body_joints).items():
            names[column] = joint
        for side, column in self.gripper_columns.items():
            names[column] = f"{side}_gripper_0"
        return names

    def link_group(self, link: str) -> str:
        """right / left arm+gripper, body (upper torso, neck, head) or base
        (mobile base, wheels, lower torso: hidden under the table)."""
        if "right" in link or link.endswith("_R") or "finger_r" in link:
            return "right"
        if "left" in link or link.endswith("_L") or "finger_l" in link:
            return "left"
        if link in ("base", "link_torso_0", "link_torso_1", "link_torso_2") or "wheel" in link.lower():
            return "base"
        return "body"

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "state_dim": self.state_dim,
            "roles": list(self.roles),
            "default_torso_deg": list(self.default_torso_deg),
            "default_head_deg": list(self.default_head_deg),
            "role_name_patterns": {role: list(patterns) for role, patterns in self.role_name_patterns.items()},
            "role_sizes": {role: [spec.intrinsics.width, spec.intrinsics.height] for role, spec in self.roles.items()},
        }


def _d405(fx: float, fy: float, cx: float, cy: float) -> Intrinsics:
    # The values below were read from the three cameras of one robot; another
    # D405 differs by a few pixels, which the fitted pose absorbs.
    return Intrinsics(fx=fx, fy=fy, cx=cx, cy=cy, width=640, height=480)


def _wrist_stream(sensor: Intrinsics) -> Intrinsics:
    # The wrist stream is the 640x480 sensor rotated 90 deg. The rotation
    # direction is unknown, so the principal point sits at the image centre and
    # the fitted pose absorbs the small offset.
    return Intrinsics(fx=sensor.f, fy=sensor.f, cx=240.0, cy=320.0, width=480, height=640)


_RBY1_ARMS = {f"right_arm_{i}": i for i in range(7)} | {f"left_arm_{i}": 7 + i for i in range(7)}

# Standard optical axes in link_head_2: x right = -y, y down = -z, z forward = +x.
_HEAD_R_B = ((0.0, 0.0, 1.0), (-1.0, 0.0, 0.0), (0.0, -1.0, 0.0))

RBY1M_V12_HIGH_SPEED = RobotProfile(
    id="rby1m-v1.2-high-speed",
    label="RB-Y1 M v1.2 고속 그리퍼",
    urdf_relpath="rby1m_v1_2_high_speed/model_v1.2_high_speed_gripper.urdf",
    urdf_sha256="a5659c63205e86a8d9fb29cfc1b9c3d0160e36cf45db6a37c97adfb8f4e1ce24",
    state_dim=16,
    arm_joints=_RBY1_ARMS,
    gripper_columns={"right": 14, "left": 15},
    finger_joints={
        "right": ("gripper_finger_r1", "gripper_finger_r2"),
        "left": ("gripper_finger_l1", "gripper_finger_l2"),
    },
    finger_scale=0.05,
    # EE_FINGER_V1_2_HIGH_SPEED.dae: plate x 50-56 mm (inner face at 50 mm), y +-16 mm tapering to +-10.2 mm at the tip
    finger_pivot_m=(0.05, 0.0, 0.0),
    # Medians of fits with free scales: thickness 1.04-1.57 (median 1.15), width 0.54-0.66 (median 0.63). A free
    # scale trades off against the camera distance (1.57 goes with a camera 16 mm further), so the renders of
    # different calibrations would differ by up to 6-7 px; it is held fixed instead.
    finger_shape_scale=(1.15, 0.63),
    # 3D view only. The values above and the fitted wrist poses belong together: they draw the masks, but with the
    # lens about 5 cm nearer the fingers than its bracket holds it and the fingers at 0.6 of their size. With the
    # lens on the bracket (view_cameras below) the videos show fingers 11.3 mm thick that touch at gripper value 0
    # and open 44.7 mm each per unit: 22.7 mm across the closed pair (22.7 mm on the real gripper), 67.4 mm at 0.5
    # (67.5-68.2 mm in videos) and 112.1 mm at 1 (112 mm in the drawing).
    view_finger_shape_scale=(1.89, 0.92),
    finger_travel_m=(0.0530, 0.0083),
    torso_joints=tuple(f"torso_{i}" for i in range(6)),
    head_joints=("head_0", "head_1"),
    default_torso_deg=(0.0, -29.75, 67.57, -15.38, 0.0, 10.0),
    default_head_deg=(0.0, 49.0),
    roles={
        "head": RoleSpec(
            role="head",
            link="link_head_2",
            intrinsics=_d405(390.557, 390.009, 319.882, 242.324),
            rotation=_HEAD_R_B,
            # measured mount offset; a fit from here ended at (0.0399, 0, 0.0641)
            translation_m=(0.023, 0.0, 0.066),
        ),
        "left_wrist": RoleSpec(
            role="left_wrist",
            link="ee_left",
            intrinsics=_wrist_stream(_d405(392.644, 391.608, 308.087, 249.122)),
            side="left",
            starts=(
                ((159.5, 0.75, -1.5), (0.01625, 0.07125, -0.0475)),   # fitted, then refined against SAM 3
                ((180.0, 0.0, 0.0), (0.0, 0.06, 0.02)),
                ((180.0, 0.0, 90.0), (0.0, 0.08, 0.0)),
                ((180.0, 0.0, 270.0), (0.0, 0.05, 0.04)),
                ((180.0, 0.0, 0.0), (0.02, 0.07, 0.02)),
            ),
        ),
        "right_wrist": RoleSpec(
            role="right_wrist",
            link="ee_right",
            intrinsics=_wrist_stream(_d405(393.359, 392.834, 319.776, 247.501)),
            side="right",
            starts=(
                ((163.5, -3.25, 180.0), (0.0025, -0.0725, -0.053125)),  # fitted, then refined against SAM 3
                ((180.0, 0.0, 180.0), (0.0, -0.06, 0.02)),
                ((180.0, 0.0, 90.0), (0.0, -0.08, 0.0)),
                ((180.0, 0.0, 270.0), (0.0, -0.05, 0.04)),
                ((180.0, 0.0, 180.0), (0.02, -0.07, 0.02)),
            ),
        ),
    },
    role_name_patterns={
        "head": ("front", "head", "top"),
        "left_wrist": ("left", "wrist_l"),
        "right_wrist": ("right", "wrist_r"),
    },
    # Where the design drawings put the lens of the colour picture (D405: the imager at the USB end): on the wrists
    # the outer lens, 21 deg off the gripper axis, both hands the same bracket turned half a turn about the gripper
    # axis; on the head the robot's left lens. A measurement that does not use the fingers (background features +
    # arm kinematics) finds the wrist lenses about 7 and 3 mm from these places; the fitted poses stand about 5 cm
    # away. Fits of the direction alone land 0.9-2.8 deg from the drawn one, a different amount per camera (the
    # principal point assumed at the picture centre is part of it); the view draws the one drawn direction for all.
    view_cameras={
        "head": RoleSpec(
            role="head",
            link="link_head_2",
            intrinsics=_d405(390.557, 390.009, 319.882, 242.324),
            rotation=_HEAD_R_B,
            translation_m=(0.04323, 0.009, 0.057),
        ),
        "left_wrist": RoleSpec(
            role="left_wrist",
            link="ee_left",
            intrinsics=_wrist_stream(_d405(392.644, 391.608, 308.087, 249.122)),
            side="left",
            starts=(((159.0, 0.0, 0.0), (0.0, 0.08582, -0.0506)),),
        ),
        "right_wrist": RoleSpec(
            role="right_wrist",
            link="ee_right",
            intrinsics=_wrist_stream(_d405(393.359, 392.834, 319.776, 247.501)),
            side="right",
            starts=(((159.0, 0.0, 180.0), (0.0, -0.08582, -0.0506)),),
        ),
    },
    # A calibrated head stays where its fit put it (5-8 mm and under 1 deg from the mount above: the head sees the
    # arms at many depths, so its fit has no such trade-off).
    view_mount_roles=("left_wrist", "right_wrist"),
    robot_types=("rby1",),
    # D405 and bracket of all three cameras as the design places them (view_cameras above); the D405 on a wrist has
    # its USB end outward
    camera_models_relpath="rby1m_v1_2_high_speed/camera_models.json",
    # A ready pose used for recordings, read from the robot's joints. The state has no torso, so the view draws this
    # one for every recording; a robot recorded in another pose stands a few cm differently. default_torso_deg above
    # is what calibrations are run with. The two may differ: arms and head hang off link_torso_5, so the masks and
    # the fitted cameras do not depend on the torso.
    view_torso_deg=(-0.10, -24.98, 57.72, -10.04, -0.05, -0.04),
)

# RB-Y1 M v1.3 as whole-body recordings have it: state = torso, both arms, head, grippers (24 values), action = poses
# of the torso and both hands (31 values). 3D view only: it has no camera roles, so no calibration and no masks.
#
# Its camera mounts (view_cameras) were fitted to one recording without a calibration target: another robot's brackets
# and cameras may sit differently. The intrinsics are those of the v1.2 profile, not read from the cameras themselves.
#  - head: the bracket and camera of the v1.2 profile; the mount fitted here draws the arms 2.1 px off the video.
#  - wrists: a D405 on a different bracket per hand, fitted to the camera's own two fingertips and to the other hand's
#    fingers in the frames that show them (a finger is its yellow metal plate and the black silicone inside it).
#    Left: the fit alone stands the lens 8 mm off the gripper's centre plane, but the camera body sits on that plane.
#    The mount is therefore the lens place the v1.2 wrist bracket has on the end face of the 30 mm spacer (design
#    models; 0.1 mm and 4 mm from the fit in the other two directions), with the direction fitted there: the other
#    hand's fingers are 1.8 / 2.9 px off. Right: they are 6.6 / 8.9 px off, because the other hand only reaches the
#    picture's upper edge; the mount is good to about 1 cm and a few degrees.
RBY1M_V13 = RobotProfile(
    id="rby1m-v1.3",
    label="RB-Y1 M v1.3",
    # models/rby1m/urdf/model_v1.3.urdf of rby1-sdk v0.10.0 (assets README)
    urdf_relpath="rby1m_v1_3/model_v1.3.urdf",
    urdf_sha256="9edb149177b435ba3a8311231eef5973754c37c186aa06dbab73caf8a91e09f5",
    state_dim=24,
    arm_joints={f"right_arm_{i}": 6 + i for i in range(7)} | {f"left_arm_{i}": 13 + i for i in range(7)},
    body_joints={f"torso_{i}": i for i in range(6)} | {"head_0": 20, "head_1": 21},
    gripper_columns={"right": 22, "left": 23},
    finger_joints={
        "right": ("gripper_finger_r1", "gripper_finger_r2"),
        "left": ("gripper_finger_l1", "gripper_finger_l2"),
    },
    finger_scale=0.05,
    # Gripper value 1.0 = open. Between the values 0 and 1 each finger moves 22.9 mm (measured with the head camera,
    # both hands alike). The model's finger plate (6 mm) is drawn with its outer face on the real metal plate's outer
    # face: 4.9 mm at 0 and 27.9 mm at 1, i.e. 67.8 mm across the two outer faces when open (about 67.5 mm on the
    # real gripper). The real silicone pads are about twice as thick as the model's 3 mm pad meshes, so the closed
    # model fingers are drawn 4 mm apart where the real pads touch.
    finger_travel_m=(0.0049, 0.0279),
    torso_joints=tuple(f"torso_{i}" for i in range(6)),
    head_joints=("head_0", "head_1"),
    # the ready pose before an episode; the state has torso and head, so the view draws them from it
    default_torso_deg=(0.0, 45.0, -80.0, 45.0, 0.0, 0.0),
    default_head_deg=(0.0, 30.0),
    roles={},
    view_cameras={
        "head": RoleSpec(
            role="head",
            link="link_head_2",
            intrinsics=RBY1M_V12_HIGH_SPEED.roles["head"].intrinsics,
            starts=(((-91.363, 0.585, -89.401), (0.04657, 0.00582, 0.05884)),),
        ),
        "left_wrist": RoleSpec(
            role="left_wrist",
            link="ee_left",
            intrinsics=RBY1M_V12_HIGH_SPEED.roles["left_wrist"].intrinsics,
            side="left",
            starts=(((159.39, 0.04, -89.43), (0.10682, 0.0, 0.0099)),),
        ),
        "right_wrist": RoleSpec(
            role="right_wrist",
            link="ee_right",
            intrinsics=RBY1M_V12_HIGH_SPEED.roles["right_wrist"].intrinsics,
            side="right",
            starts=(((157.76, 0.59, -90.91), (0.0879, -0.0009, 0.0113)),),
        ),
    },
    # whole-body recordings name the three videos front, left and right
    role_name_patterns={"head": ("front",), "left_wrist": ("left",), "right_wrist": ("right",)},
    robot_types=("rby1",),
    # D405, bracket and bolts of the three cameras as the design places them (assets README). Each wrist has the
    # design's 30 mm spacer on the gripper's side face; on it the right hand carries the design's short bracket and
    # the left hand the wrist bracket of the v1.2 profile. The cameras above were fitted to a recording and are not
    # moved to the models' lenses: the left one stands on its model's lens (it is that design place), the right one
    # 5.6 mm and the head one 5.0 mm from it.
    camera_models_relpath="rby1m_v1_3/camera_models.json",
    # Hand poses in the value names mean this robot. The state's forward kinematics against the commanded hand pose
    # shows the model fits: 23-41 mm / 3.5-6.7 deg apart with this URDF (the robot trails the command), 60-77 mm /
    # 11-65 deg with the v1.2 one.
    name_markers=("_ee.",),
    # targets of the whole-body command: base -> link_*_arm_6
    action_poses={"right": ("link_right_arm_6", "right_ee"), "left": ("link_left_arm_6", "left_ee")},
)

ROBOT_PROFILES: dict[str, RobotProfile] = {
    RBY1M_V12_HIGH_SPEED.id: RBY1M_V12_HIGH_SPEED,
    RBY1M_V13.id: RBY1M_V13,
}

PROFILE_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")


def get_profile(profile_id: str) -> RobotProfile:
    try:
        return ROBOT_PROFILES[profile_id]
    except KeyError as exc:
        raise ValueError(f"알 수 없는 로봇 프로필입니다: {profile_id}") from exc


def assets_root(settings: Settings | None) -> Path:
    configured = getattr(settings, "robot_assets_root", None) if settings is not None else None
    if configured:
        return Path(configured)
    override = os.environ.get("DATASETUI_ROBOT_ASSETS_ROOT")
    if override:
        return Path(override)
    return Path(__file__).resolve().parent / "assets"


def urdf_path(settings: Settings | None, profile: RobotProfile) -> Path:
    return assets_root(settings) / profile.urdf_relpath


def default_roles(profile: RobotProfile, video_keys: list[str]) -> dict[str, str | None]:
    """Guess which video key plays each camera role from its name."""
    assignment: dict[str, str | None] = {role: None for role in profile.roles}
    taken: set[str] = set()
    for role in profile.roles:
        patterns = profile.role_name_patterns.get(role, ())
        for key in video_keys:
            name = key.rsplit(".", 1)[-1].lower()
            if key not in taken and any(pattern in name for pattern in patterns):
                assignment[role] = key
                taken.add(key)
                break
    return assignment
