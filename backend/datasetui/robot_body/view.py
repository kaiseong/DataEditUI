"""What the episode viewer's 3D view reads: a robot profile's drawing data, its model files and a dataset's cameras.

Cameras come from a robot body calibration (calibration.py). A dataset uses its own newest finished calibration,
whoever ran it; the view only reads the camera poses. A merged or curated dataset without one follows its manifest
(``manifests/merge`` or ``manifests/curation``) to the dataset the episode came from, up to MAX_DEPTH steps, so a
merge of recordings made before and after a camera swap keeps each recording's own cameras (their fitted poses, and
for the roles of ``view_mounted`` below only their videos and intrinsics). With no calibration the
view draws the cameras where the robot profile mounts them (``default_cameras``: the mounts written for the view,
else the poses a calibration starts its fit from), so every dataset of a known robot shows its videos; a calibration
only makes them line up exactly. A profile can also keep roles at their view mount under a calibration
(``view_mounted``): the calibration then gives the video and its intrinsics, the profile the place.

Which robot a dataset is drawn as is read from the dataset itself: its ``robot_type`` and, when several profiles
draw that type, the value names of its state and action (``profile_for``).
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from datasetui.config import Settings
from datasetui.database import Database, DatasetNotFoundError
from datasetui.dataset_io.files import decode_json_object, read_regular_bytes, safe_dataset_root
from datasetui.robot_body import calibration
from datasetui.robot_body.kinematics import pose_matrix
from datasetui.robot_body.profiles import ROBOT_PROFILES, RobotProfile, assets_root, get_profile

MAX_DEPTH = 4
MAX_MANIFEST_BYTES = 64 * 1024 * 1024
MAX_INFO_BYTES = 16 * 1024 * 1024
ASSET_TYPES = {
    ".urdf": "text/xml",
    ".dae": "text/xml",
    ".stl": "application/octet-stream",
    ".obj": "text/plain",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
}


# --------------------------------------------------------------------------- profile


def value_names(settings: Settings, dataset: dict[str, Any]) -> list[str]:
    """Value names of the dataset's observation.state and action as its info.json has them ([] when it has none
    or cannot be read: the dataset is then told apart by its robot_type alone)."""
    try:
        root = safe_dataset_root(settings.nas_root, dataset["storage_area"], dataset["relative_path"])
        info = decode_json_object(read_regular_bytes(root / "meta" / "info.json", max_bytes=MAX_INFO_BYTES))
    except Exception:  # noqa: BLE001 - a dataset that cannot be read is drawn by its robot_type
        return []
    features = info.get("features")
    found: list[str] = []
    for key in ("observation.state", "action"):
        names = features.get(key, {}).get("names") if isinstance(features, dict) and isinstance(features.get(key), dict) else None
        if isinstance(names, dict):   # older datasets: {"motors": [...]}
            names = [name for group in names.values() if isinstance(group, list) for name in group]
        if isinstance(names, list):
            found += [name for name in names if isinstance(name, str)]
    return found


def profile_for(robot_type: str | None, names: list[str]) -> RobotProfile | None:
    """The one profile that draws a dataset of this ``robot_type`` with these value names.

    Of the profiles that draw the type, one whose marker is in a name; without such a profile, the one that has
    no markers. None when no profile draws the type or the choice is not unique."""
    if not robot_type:
        return None
    claimed = [profile for profile in ROBOT_PROFILES.values() if robot_type in profile.robot_types]
    marked = [
        profile
        for profile in claimed
        if any(marker in name for marker in profile.name_markers for name in names)
    ]
    matches = marked or [profile for profile in claimed if not profile.name_markers]
    return matches[0] if len(matches) == 1 else None


def profile_view(profile: RobotProfile) -> dict[str, Any]:
    urdf_dir = Path(profile.urdf_relpath).parent
    return {
        "id": profile.id,
        "label": profile.label,
        "urdf": Path(profile.urdf_relpath).name,
        "camera_models": (
            Path(profile.camera_models_relpath).relative_to(urdf_dir).as_posix() if profile.camera_models_relpath else None
        ),
        "state_dim": profile.state_dim,
        "arm_joints": dict(profile.arm_joints),
        # every joint the state has (arms; torso and head when the recording kept them) and the name each state
        # column must have, so a dataset of another layout is refused instead of drawn wrong
        "state_joints": dict(profile.arm_joints | profile.body_joints),
        "state_names": profile.state_names(),
        "gripper_columns": dict(profile.gripper_columns),
        "finger_joints": {side: list(names) for side, names in profile.finger_joints.items()},
        "finger_scale": profile.finger_scale,
        "finger_travel_m": list(profile.finger_travel_m) if profile.finger_travel_m else None,
        "action_poses": {side: {"link": link, "name": name} for side, (link, name) in profile.action_poses.items()},
        "finger_pivot_m": list(profile.finger_pivot_m),
        # the shape the view draws: its own when the profile has one (masks keep finger_shape_scale)
        "finger_shape_scale": list(shape) if (shape := profile.view_finger_shape_scale or profile.finger_shape_scale) else None,
        "torso_joints": list(profile.torso_joints),
        "head_joints": list(profile.head_joints),
        "default_torso_deg": list(profile.default_torso_deg),
        "default_head_deg": list(profile.default_head_deg),
        # the torso drawn when none was typed for a calibration (None: the calibration default above)
        "view_torso_deg": list(profile.view_torso_deg) if profile.view_torso_deg else None,
        "roles": {role: {"link": spec.link, "side": spec.side} for role, spec in profile.roles.items()},
        "role_name_patterns": {role: list(patterns) for role, patterns in profile.role_name_patterns.items()},
        "default_cameras": default_cameras(profile),
        # the roles among them a calibration does not move in this view (view_mounted)
        "view_mount_roles": _view_mount_roles(profile),
    }


def _view_mount_roles(profile: RobotProfile) -> list[str]:
    return [role for role in profile.view_mount_roles if role in profile.view_cameras]


def default_cameras(profile: RobotProfile) -> dict[str, dict[str, Any]]:
    """Where the profile mounts each camera before any calibration: the mounts written for the view
    (``view_cameras``), and for a role without one the pose a calibration starts its fit from.

    Same shape as ``cameras_from_record`` without ``video_key`` (the viewer matches videos to roles by name, as the
    calibration request does). Intrinsics are the profile's; a video of another size with the same aspect ratio
    draws the same field of view."""
    cameras: dict[str, dict[str, Any]] = {}
    for role, spec in (profile.roles | profile.view_cameras).items():
        if spec.rotation is not None and spec.translation_m is not None:    # head: fixed axes, measured offset
            rotation, translation = [list(row) for row in spec.rotation], list(spec.translation_m)
        elif spec.starts:                                                   # a pose in the link frame: best known first
            T = pose_matrix(*spec.starts[0])
            rotation, translation = T[:3, :3].tolist(), T[:3, 3].tolist()
        else:
            continue
        cameras[role] = {
            "link": spec.link,
            **spec.intrinsics.as_dict(),
            "R_link_cam": rotation,
            "t_link_cam_m": translation,
            "side": spec.side,
        }
    return cameras


def asset_file(settings: Settings | None, profile: RobotProfile, relative: str) -> tuple[Path, str]:
    """(path, media type) of one model file under the profile's URDF folder; refuses anything outside it."""
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("모델 파일 경로가 올바르지 않습니다.")
    suffix = Path(relative).suffix.lower()
    if suffix not in ASSET_TYPES:
        raise ValueError("이 형식의 모델 파일은 보낼 수 없습니다.")
    root = assets_root(settings) / Path(profile.urdf_relpath).parent
    path = root
    for part in parts:
        path = path / part
        if path.is_symlink():
            raise FileNotFoundError(relative)
    if not path.is_file():
        raise FileNotFoundError(relative)
    return path, ASSET_TYPES[suffix]


# --------------------------------------------------------------------------- cameras


def cameras_from_record(record: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Camera poses (mount link frame, x right / y down / z forward) and intrinsics of the video as delivered."""
    cameras: dict[str, dict[str, Any]] = {}
    head = record.get("head")
    if head:
        intrinsics = head["intrinsics"]
        cameras["head"] = {
            "video_key": head["video_key"],
            "link": head["link"],
            "width": head["width"],
            "height": head["height"],
            "fx": intrinsics["fx"],
            "fy": intrinsics["fy"],
            "cx": intrinsics["cx"],
            "cy": intrinsics["cy"],
            "R_link_cam": head["R_link_cam"],
            "t_link_cam_m": head["t_link_cam_m"],
        }
    for role, wrist in (record.get("wrists") or {}).items():
        T = wrist["T_ee_cam"]
        cameras[role] = {
            "video_key": wrist["video_key"],
            "link": wrist["link"],
            "width": wrist["width"],
            "height": wrist["height"],
            "fx": wrist["f_px"],
            "fy": wrist["f_px"],
            "cx": wrist["cx"],
            "cy": wrist["cy"],
            "R_link_cam": [row[:3] for row in T[:3]],
            "t_link_cam_m": [row[3] for row in T[:3]],
            "side": wrist.get("side"),
            "finger_offset_m": wrist.get("finger_offset_m"),
            "finger_stroke_m": wrist.get("finger_stroke_m"),
        }
    return cameras


def view_mounted(profile: RobotProfile, cameras: dict[str, dict[str, Any]]) -> list[str]:
    """Moves the calibrated cameras of ``profile.view_mount_roles`` to the profile's view mounts
    (``view_cameras``), in place, and returns those roles. A role without a view mount stays where its fit put it.

    Such a camera keeps its video and intrinsics, takes the mount's link with its pose, and loses the calibration's
    finger values: they belong to the fitted pose, and the view draws the fingers by the profile's
    ``finger_travel_m`` instead (a profile that names such roles has one: test_robot_body_view.py)."""
    mounts = default_cameras(profile)
    moved = []
    for role in _view_mount_roles(profile):
        if role in cameras and role in mounts:
            cameras[role] |= {key: mounts[role][key] for key in ("link", "R_link_cam", "t_link_cam_m")}
            cameras[role] |= {"finger_offset_m": None, "finger_stroke_m": None}
            moved.append(role)
    return moved


# --------------------------------------------------------------------------- lineage

_manifest_cache: dict[Path, tuple[tuple[int, int], dict[str, list[tuple[str, int]]]]] = {}
_manifest_lock = threading.Lock()


def _read_outputs(path: Path) -> dict[str, list[tuple[str, int]]]:
    """relative_path of each output -> (source dataset id, source episode) per output episode."""
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_MANIFEST_BYTES:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    outputs: dict[str, list[tuple[str, int]]] = {}
    if isinstance(data.get("output"), dict):   # merge: the source is named per episode
        output = data["output"]
        outputs[str(output.get("relative_path"))] = [
            (str(item["source_dataset_id"]), int(item["source_episode_index"]))
            for item in output.get("lineage", [])
            if "source_dataset_id" in item
        ]
    source = data.get("source_dataset_id")
    for output in data.get("outputs", []) if source else []:   # curation: one source dataset
        outputs[str(output.get("relative_path"))] = [
            (str(source), int(item["source_episode_index"])) for item in output.get("lineage", [])
        ]
    return outputs


def episode_source(settings: Settings, relative_path: str, episode_index: int) -> tuple[str, int] | None:
    """(dataset id, episode) a derived dataset's episode was made from, by the newest manifest that wrote it."""
    root = settings.nas_root / "manifests"
    best: tuple[int, tuple[str, int]] | None = None
    for kind in ("merge", "curation"):
        folder = root / kind
        if root.is_symlink() or folder.is_symlink() or not folder.is_dir():
            continue
        for path in folder.glob("*.json"):
            try:
                stat = path.stat()
            except OSError:
                continue
            key = (stat.st_mtime_ns, stat.st_size)
            with _manifest_lock:
                cached = _manifest_cache.get(path)
            if cached is None or cached[0] != key:
                cached = (key, _read_outputs(path))
                with _manifest_lock:
                    _manifest_cache[path] = cached
            lineage = cached[1].get(relative_path)
            if lineage is None or not 0 <= episode_index < len(lineage):
                continue
            if best is None or stat.st_mtime_ns > best[0]:
                best = (stat.st_mtime_ns, lineage[episode_index])
    return best[1] if best else None


# --------------------------------------------------------------------------- the dataset's view


def dataset_view(database: Database, settings: Settings, dataset_id: str, episode_index: int) -> dict[str, Any]:
    """Robot profile and cameras for one episode of a registered dataset.

    ``calibration`` is None when neither the dataset nor the dataset its episode came from has a finished calibration
    of the robot the dataset is drawn as; the 3D view then draws the profile's ``default_cameras``. ``reason`` says
    there is none, or that no profile draws the dataset."""
    dataset = database.get_dataset(dataset_id)
    drawn_as = profile_for(dataset["robot_type"], value_names(settings, dataset))
    current_id, current_episode, current = dataset_id, int(episode_index), dataset
    via: list[dict[str, Any]] = []
    for _ in range(MAX_DEPTH + 1):
        row = database.latest_succeeded_robot_body_calibration(current_id)
        if row is not None:
            try:
                item, record = calibration.verify_calibration(database, settings, row["id"])
            except (FileNotFoundError, ValueError):
                item = None
            # a calibration run with another robot's profile does not show this dataset's robot
            if item is not None and (drawn_as is None or item["robot_profile_id"] == drawn_as.id):
                profile = get_profile(item["robot_profile_id"])
                cameras = cameras_from_record(record)
                mounted = view_mounted(profile, cameras)
                return {
                    "dataset_id": dataset_id,
                    "episode_index": int(episode_index),
                    "robot_profile_id": profile.id,
                    "calibration": {
                        "id": item["id"],
                        "dataset_id": current_id,
                        "dataset_name": row["dataset_name"],
                        "episode_index": current_episode,
                        "finished_at": item["finished_at"],
                        "angles": record.get("angles") or item["angles"],
                        "cameras": cameras,
                        # the roles among them drawn at the profile's view mount, not at the calibrated pose
                        "view_mount_roles": mounted,
                    },
                    "via": via,
                    "reason": None,
                }
        if current["storage_area"] != "derived":
            break
        source = episode_source(settings, current["relative_path"], current_episode)
        if source is None:
            break
        try:
            current = database.get_dataset(source[0], include_trashed=True)
        except DatasetNotFoundError:
            break
        current_id, current_episode = source
        via.append({"dataset_id": current_id, "dataset_name": current["name"], "episode_index": current_episode})
    profile = drawn_as
    return {
        "dataset_id": dataset_id,
        "episode_index": int(episode_index),
        "robot_profile_id": profile.id if profile else None,
        "calibration": None,
        "via": via,
        "reason": (
            "카메라 보정이 없습니다."
            if profile
            else "이 데이터셋의 로봇 종류에 맞는 로봇 프로필이 없습니다."
        ),
    }
