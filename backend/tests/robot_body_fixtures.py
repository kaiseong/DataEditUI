"""Shared fakes for the robot body tests (no open3d, trimesh or GPU)."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from datasetui.robot_body.profiles import Intrinsics, RobotProfile, RoleSpec

SYNTHETIC_URDF = """<?xml version="1.0"?>
<robot name="toy">
  <link name="base"><visual><geometry><mesh filename="./meshes/box.obj"/></geometry></visual></link>
  <link name="link_1"><visual><origin xyz="0 0 0.1"/><geometry><mesh filename="./meshes/box.obj" scale="2 2 2"/></geometry></visual></link>
  <link name="right_tool"/>
  <link name="left_tool"/>
  <link name="finger_r1"/><link name="finger_r2"/><link name="finger_l1"/><link name="finger_l2"/>
  <link name="head_link"/>
  <joint name="j1" type="revolute"><parent link="base"/><child link="link_1"/><origin xyz="0 0 1" rpy="0 0 0"/><axis xyz="0 0 1"/></joint>
  <joint name="j_right" type="revolute"><parent link="link_1"/><child link="right_tool"/><origin xyz="1 0 0"/><axis xyz="0 1 0"/></joint>
  <joint name="j_left" type="prismatic"><parent link="link_1"/><child link="left_tool"/><origin xyz="-1 0 0"/><axis xyz="1 0 0"/></joint>
  <joint name="f_r1" type="prismatic"><parent link="right_tool"/><child link="finger_r1"/><axis xyz="1 0 0"/></joint>
  <joint name="f_r2" type="prismatic"><parent link="right_tool"/><child link="finger_r2"/><axis xyz="1 0 0"/></joint>
  <joint name="f_l1" type="prismatic"><parent link="left_tool"/><child link="finger_l1"/><axis xyz="1 0 0"/></joint>
  <joint name="f_l2" type="prismatic"><parent link="left_tool"/><child link="finger_l2"/><axis xyz="1 0 0"/></joint>
  <joint name="j_head" type="fixed"><parent link="link_1"/><child link="head_link"/><origin xyz="0 0 0.5"/></joint>
</robot>
"""

BOX_OBJ = """v -0.5 -0.5 -0.5
v 0.5 -0.5 -0.5
v 0.5 0.5 -0.5
v -0.5 0.5 -0.5
v -0.5 -0.5 0.5
v 0.5 -0.5 0.5
v 0.5 0.5 0.5
v -0.5 0.5 0.5
f 1 2 3
f 1 3 4
f 5 6 7
f 5 7 8
f 1 2 6
f 1 6 5
f 2 3 7
f 2 7 6
f 3 4 8
f 3 8 7
f 4 1 5
f 4 5 8
"""


def write_synthetic_urdf(root: Path) -> Path:
    (root / "meshes").mkdir(parents=True, exist_ok=True)
    (root / "meshes/box.obj").write_text(BOX_OBJ, encoding="utf-8")
    path = root / "toy.urdf"
    path.write_text(SYNTHETIC_URDF, encoding="utf-8")
    return path


def toy_profile(urdf_sha256: str = "") -> RobotProfile:
    head = Intrinsics(fx=100.0, fy=100.0, cx=32.0, cy=24.0, width=64, height=48)
    wrist = Intrinsics(fx=100.0, fy=100.0, cx=24.0, cy=32.0, width=48, height=64)
    return RobotProfile(
        id="toy",
        label="Toy",
        urdf_relpath="toy.urdf",
        urdf_sha256=urdf_sha256,
        state_dim=4,
        arm_joints={"j_right": 0, "j_left": 1},
        gripper_columns={"right": 2, "left": 3},
        finger_joints={"right": ("f_r1", "f_r2"), "left": ("f_l1", "f_l2")},
        finger_scale=0.05,
        finger_shape_scale=(1.0, 1.0),
        torso_joints=("j1",),
        head_joints=(),
        default_torso_deg=(0.0,),
        default_head_deg=(),
        roles={
            "head": RoleSpec(
                role="head",
                link="head_link",
                intrinsics=head,
                rotation=((0.0, 0.0, 1.0), (-1.0, 0.0, 0.0), (0.0, -1.0, 0.0)),
                translation_m=(0.0, 0.0, 0.0),
            ),
            "left_wrist": RoleSpec(
                role="left_wrist", link="left_tool", intrinsics=wrist, side="left",
                starts=(((180.0, 0.0, 0.0), (0.0, 0.06, 0.02)),),
            ),
            "right_wrist": RoleSpec(
                role="right_wrist", link="right_tool", intrinsics=wrist, side="right",
                starts=(((180.0, 0.0, 180.0), (0.0, -0.06, 0.02)),),
            ),
        },
        role_name_patterns={"head": ("top", "front"), "left_wrist": ("left",), "right_wrist": ("right",)},
    )


@dataclass
class FakeRenderer:
    """Returns scripted label maps per call (cycled) and records the poses it saw."""

    labels: list[np.ndarray]
    calls: list[np.ndarray] = field(default_factory=list)

    def label(self, q, T_cam_from_base, *, poses=None):
        self.calls.append(np.asarray(T_cam_from_base))
        return self.labels[(len(self.calls) - 1) % len(self.labels)]


@dataclass
class FakeDetector:
    """Returns scripted (instance label, detections) per call (cycled)."""

    results: list[tuple[np.ndarray, list]]
    calls: int = 0

    def detect(self, rgb, prompt="robotic arm"):
        result = self.results[self.calls % len(self.results)]
        self.calls += 1
        return result


# --------------------------------------------------------------------------- dataset fixture


def write_video(path: Path, frames: list[np.ndarray], fps: int = 10) -> None:
    import av

    path.parent.mkdir(parents=True, exist_ok=True)
    container = av.open(str(path), mode="w")
    height, width = frames[0].shape[:2]
    stream = container.add_stream("libx264", rate=fps)
    stream.width, stream.height, stream.pix_fmt = width, height, "yuv420p"
    for array in frames:
        for packet in stream.encode(av.VideoFrame.from_ndarray(np.ascontiguousarray(array, dtype=np.uint8), format="rgb24")):
            container.mux(packet)
    for packet in stream.encode():
        container.mux(packet)
    container.close()


def head_frames(count: int, width: int = 64, height: int = 48) -> list[np.ndarray]:
    """Bright background with a dark blob moving left to right (the "arm")."""
    frames = []
    for index in range(count):
        frame = np.full((height, width, 3), 200, dtype=np.uint8)
        x = 4 + (index * 2) % (width - 20)
        frame[10:40, x : x + 12] = 20
        frames.append(frame)
    return frames


def wrist_frames(count: int, width: int = 48, height: int = 64) -> list[np.ndarray]:
    """Random bright background with still dark fingers at the bottom and a dark blob at the top."""
    rng = np.random.default_rng(1)
    frames = []
    for index in range(count):
        frame = rng.integers(140, 250, size=(height, width, 3), dtype=np.uint8)
        frame[44:, 2:14] = 25
        frame[44:, 34:46] = 25
        if index % 2:
            frame[4:24, 10:38] = 30     # the other arm
        frames.append(frame)
    return frames


def write_robot_dataset(root: Path, frames: int = 40) -> None:
    """v2.1 dataset: one episode, observation.state [4] (j_right, j_left, right/left opening), 3 cameras. The right
    gripper flips every frame; the left one stays 10 frames at a time (steady frames for the finger fit v3 check)."""
    import json

    import pandas as pd

    (root / "meta").mkdir(parents=True)
    (root / "data/chunk-000").mkdir(parents=True)
    keys = {
        "observation.images.top": (64, 48),
        "observation.images.left": (48, 64),
        "observation.images.right": (48, 64),
    }
    info = {
        "codebase_version": "v2.1",
        "robot_type": "toy",
        "total_episodes": 1,
        "total_frames": frames,
        "total_tasks": 1,
        "chunks_size": 1000,
        "fps": 10,
        "splits": {"train": "0:1"},
        "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
        "video_path": "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4",
        "features": {
            "action": {"dtype": "float32", "shape": [4], "names": ["a", "b", "c", "d"]},
            "observation.state": {"dtype": "float32", "shape": [4], "names": ["j_right", "j_left", "g_r", "g_l"]},
        },
    }
    for key, (width, height) in keys.items():
        info["features"][key] = {
            "dtype": "video",
            "shape": [height, width, 3],
            "names": ["height", "width", "channel"],
            "info": {"video.fps": 10, "video.codec": "h264", "video.pix_fmt": "yuv420p", "has_audio": False},
        }
    for key in ("timestamp", "frame_index", "episode_index", "index", "task_index"):
        info["features"][key] = {"dtype": "float32" if key == "timestamp" else "int64", "shape": [1], "names": None}
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    (root / "meta/tasks.jsonl").write_text(json.dumps({"task_index": 0, "task": "pick"}) + "\n", encoding="utf-8")
    (root / "meta/episodes.jsonl").write_text(
        json.dumps({"episode_index": 0, "length": frames, "tasks": ["pick"]}) + "\n", encoding="utf-8"
    )
    (root / "meta/stats.json").write_text("{}", encoding="utf-8")
    states = [
        np.asarray([0.3 * np.sin(i / 5), -0.2 * np.cos(i / 7), float(i % 2), float((i // 10) % 2)], dtype=np.float32)
        for i in range(frames)
    ]
    frame = pd.DataFrame(
        {
            "action": states,
            "observation.state": states,
            "timestamp": (np.arange(frames) / 10).astype(np.float32),
            "frame_index": np.arange(frames),
            "episode_index": [0] * frames,
            "index": np.arange(frames),
            "task_index": [0] * frames,
        }
    )
    frame.to_parquet(root / "data/chunk-000/episode_000000.parquet", index=False)
    write_video(root / "videos/chunk-000/observation.images.top/episode_000000.mp4", head_frames(frames))
    write_video(root / "videos/chunk-000/observation.images.left/episode_000000.mp4", wrist_frames(frames))
    write_video(root / "videos/chunk-000/observation.images.right/episode_000000.mp4", wrist_frames(frames))
    (root / "README.md").write_text("fixture\n", encoding="utf-8")
    from datasetui.statistics.stats_file import write_stats

    write_stats(root / "meta/stats.json", [frame])


def register_robot_dataset(tmp_path: Path):
    """(settings, database, root, dataset) with the robot fixture registered as raw/lab/robot."""
    from test_transforms import _settings

    from datasetui.content_integrity import dataset_content_fingerprint
    from datasetui.database import Database
    from datasetui.datasets import inspect_dataset

    settings = _settings(tmp_path)
    root = settings.nas_root / "raw/lab/robot"
    write_robot_dataset(root)
    database = Database(settings.database_path)
    database.initialize()
    candidate = inspect_dataset(area_root=settings.nas_root / "raw", storage_area="raw", relative_path="lab/robot")
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(storage_area="raw", records=[candidate.as_record()], scan_generation=generation)
    dataset = database.list_datasets()[0]
    dataset["fingerprint"] = dataset_content_fingerprint(root)
    return settings, database, root, dataset


class FakeCalibrationRenderer:
    """Constant silhouettes in the camera's frame size; enough for the fits to run."""

    def __init__(self, intrinsics, hull=False):
        self.intrinsics = intrinsics
        self.hull = hull
        self.calls = 0

    def _rect(self, y0, y1, x0, x1):
        mask = np.zeros((self.intrinsics.height, self.intrinsics.width), dtype=bool)
        mask[y0:y1, x0:x1] = True
        return mask

    def masks(self, q, T_cam_from_base, *, links=None, poses=None):
        self.calls += 1
        h, w = self.intrinsics.height, self.intrinsics.width
        return {
            "body": self._rect(0, h // 8, 0, w),
            "right": self._rect(h // 5, h // 2, w // 4, w // 2),
            "left": self._rect(h // 5, h // 2, w // 2, 3 * w // 4),
            "base": np.zeros((h, w), dtype=bool),
        }

    def silhouette(self, q, T_cam_from_base, *, links, poses=None):
        self.calls += 1
        h, w = self.intrinsics.height, self.intrinsics.width
        return self._rect(2 * h // 3, h, 0, w // 4) | self._rect(2 * h // 3, h, 3 * w // 4, w)

    def label(self, q, T_cam_from_base, *, poses=None):
        from datasetui.robot_body.render import label_from_masks

        return label_from_masks(self.masks(q, T_cam_from_base, poses=poses))


class SpawnFakeDetector:
    """Importable by a spawned detector process: one instance in the top-left of every frame."""

    def __init__(self, settings, threshold=0.3):
        self.checkpoint_sha256 = "c" * 64

    def open(self, check_lease):
        return self

    def detect(self, rgb, prompt="robotic arm"):
        from datasetui.robot_body.detect import DetectionResult
        from datasetui.robot_body.fuse import Detection

        height, width = rgb.shape[:2]
        label = np.zeros((height, width), dtype=np.uint8)
        label[4:24, 10:38] = 1
        return DetectionResult(label=label, detections=[Detection(1, 0.9, int(label.sum()))])

    def release(self, *, succeeded):
        pass


# --------------------------------------------------------------------------- wrist finger fit


def leaning_fingers(theta_deg: float, s: float, width: int = 240, height: int = 320, half_width: float = 12.0) -> np.ndarray:
    """Two finger slabs (2 * half_width px wide, rows 200 to the bottom) at half-separation 30 + 1200 * (0.05 - s) px,
    rotated by `theta_deg` about the bottom centre: a wrist view whose rotation about the view axis shows."""
    d = 30.0 + 1200.0 * (0.05 - s)
    yy, xx = np.mgrid[0:height, 0:width].astype(float)
    t = np.deg2rad(theta_deg)
    x = np.cos(t) * (xx - width / 2) + np.sin(t) * (yy - height)
    y = -np.sin(t) * (xx - width / 2) + np.cos(t) * (yy - height)
    return (y >= 200 - height) & ((np.abs(x - d) <= half_width) | (np.abs(x + d) <= half_width))


class RotatingFingerRenderer:
    """Wrist silhouette = `leaning_fingers` with the camera's rotation about its view axis (relative to the
    role's first start pose) and the first finger joint's travel."""

    def __init__(self, robot, link: str, start_rpy_deg):
        from datasetui.robot_body.kinematics import pose_matrix

        self.reference = np.linalg.inv(robot.fk({})[link] @ pose_matrix(start_rpy_deg, (0.0, 0.0, 0.0)))[:3, :3]

    @staticmethod
    def view_angle(T_cam_from_base, reference) -> float:
        relative = np.asarray(T_cam_from_base)[:3, :3] @ reference.T
        return float(np.degrees(np.arctan2(relative[1, 0], relative[0, 0])))

    def silhouette(self, q, T_cam_from_base, *, links, poses=None):
        return leaning_fingers(self.view_angle(T_cam_from_base, self.reference), float(q[sorted(q)[0]]))


class ShapedFingerRenderer(RotatingFingerRenderer):
    """`RotatingFingerRenderer` whose slabs are 12 px * the finger thickness scale that the fit puts into the
    finger link's pose (`fit.shaped_poses`): a model finger drawn thicker than the camera's own."""

    def __init__(self, robot, link: str, start_rpy_deg, finger_link: str):
        super().__init__(robot, link, start_rpy_deg)
        self.finger_link = finger_link

    def silhouette(self, q, T_cam_from_base, *, links, poses=None):
        thickness = float(np.linalg.norm(poses[self.finger_link][:3, 0])) if poses is not None else 1.0
        return leaning_fingers(self.view_angle(T_cam_from_base, self.reference), float(q[sorted(q)[0]]),
                               half_width=12.0 * thickness)
