"""Minimal URDF model: joints, visual meshes and forward kinematics."""

from __future__ import annotations

import hashlib
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

from datasetui.config import Settings
from datasetui.robot_body.errors import RobotBodyError, RobotBodyUnavailableError
from datasetui.robot_body.kinematics import tf
from datasetui.robot_body.profiles import RobotProfile, urdf_path


def _origin(node) -> np.ndarray:
    origin = node.find("origin")
    if origin is None:
        return np.eye(4)
    xyz = [float(value) for value in origin.get("xyz", "0 0 0").split()]
    rot = [float(value) for value in origin.get("rpy", "0 0 0").split()]
    return tf(xyz, rot)


class Robot:
    """Joint tree and visual meshes of one URDF file.

    Meshes are loaded lazily (trimesh; `.dae` needs pycollada) and cached per
    instance by (file, scale, hull). Mimic joints and limits are ignored.
    """

    def __init__(self, path: Path | str):
        self.path = Path(path)
        self.directory = self.path.parent
        try:
            root = ET.parse(self.path).getroot()
        except (OSError, ET.ParseError) as exc:
            raise RobotBodyError(f"URDF를 읽을 수 없습니다: {self.path.name}") from exc
        self.joints: dict[str, dict] = {}
        self.children: dict[str, list[str]] = {}
        for joint in root.findall("joint"):
            name = joint.get("name")
            parent = joint.find("parent").get("link")
            child = joint.find("child").get("link")
            axis = joint.find("axis")
            self.joints[name] = {
                "type": joint.get("type"),
                "parent": parent,
                "child": child,
                "origin": _origin(joint),
                "axis": np.array(
                    [float(value) for value in (axis.get("xyz") if axis is not None else "1 0 0").split()]
                ),
            }
            self.children.setdefault(parent, []).append(name)
        self.visuals: dict[str, list[tuple[np.ndarray, str, np.ndarray]]] = {}
        for link in root.findall("link"):
            items = []
            for visual in link.findall("visual"):
                mesh = visual.find("geometry/mesh")
                if mesh is None:
                    continue
                scale = np.array([float(value) for value in mesh.get("scale", "1 1 1").split()])
                items.append((_origin(visual), mesh.get("filename"), scale))
            self.visuals[link.get("name")] = items
        children = {joint["child"] for joint in self.joints.values()}
        roots = [link for link in self.visuals if link not in children]
        if not roots:
            raise RobotBodyError("URDF에 루트 링크가 없습니다.")
        self.base = roots[0]
        self._meshes: dict[tuple, tuple[np.ndarray, np.ndarray]] = {}

    def mesh(self, filename: str, scale: np.ndarray, hull: bool = False) -> tuple[np.ndarray, np.ndarray]:
        """(vertices float64 Nx3, faces int64 Mx3) of a visual mesh in link scale."""
        key = (filename, tuple(float(value) for value in scale), bool(hull))
        cached = self._meshes.get(key)
        if cached is not None:
            return cached
        try:
            import trimesh
        except ImportError as exc:
            raise RobotBodyUnavailableError("trimesh가 설치되지 않아 URDF 메시를 읽을 수 없습니다.") from exc
        path = self.directory / filename
        if not path.exists() and path.with_suffix(".glb").exists():
            path = path.with_suffix(".glb")
        if not path.is_file():
            raise RobotBodyError(f"URDF 메시 파일이 없습니다: {filename}")
        try:
            loaded = trimesh.load(path, force="mesh")
        except Exception as exc:  # pycollada missing or a broken file
            raise RobotBodyUnavailableError(f"URDF 메시를 읽을 수 없습니다: {filename} ({exc})") from exc
        loaded.apply_scale(scale)
        if hull:
            loaded = loaded.convex_hull
        result = (
            np.ascontiguousarray(loaded.vertices, dtype=np.float64),
            np.ascontiguousarray(loaded.faces, dtype=np.int64),
        )
        self._meshes[key] = result
        return result

    def fk(self, q: dict[str, float]) -> dict[str, np.ndarray]:
        """Link poses in the base frame; joints missing from `q` are 0."""
        poses = {self.base: np.eye(4)}
        stack = [self.base]
        while stack:
            link = stack.pop()
            for joint_name in self.children.get(link, []):
                joint = self.joints[joint_name]
                value = float(q.get(joint_name, 0.0))
                motion = np.eye(4)
                if joint["type"] in ("revolute", "continuous"):
                    axis = joint["axis"] / np.linalg.norm(joint["axis"])
                    skew = np.array(
                        [[0.0, -axis[2], axis[1]], [axis[2], 0.0, -axis[0]], [-axis[1], axis[0], 0.0]]
                    )
                    motion[:3, :3] = np.eye(3) + np.sin(value) * skew + (1.0 - np.cos(value)) * skew @ skew
                elif joint["type"] == "prismatic":
                    motion[:3, 3] = joint["axis"] * value
                poses[joint["child"]] = poses[link] @ joint["origin"] @ motion
                stack.append(joint["child"])
        return poses


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_robot(settings: Settings | None, profile: RobotProfile) -> Robot:
    """The profile's URDF, verified against the pinned digest."""
    path = urdf_path(settings, profile)
    if not path.is_file():
        raise RobotBodyUnavailableError(f"로봇 프로필 URDF가 없습니다: {path}")
    digest = file_sha256(path)
    if digest != profile.urdf_sha256:
        raise RobotBodyUnavailableError(
            f"로봇 프로필 URDF 해시가 다릅니다 ({profile.id}): {digest[:12]}…"
        )
    return Robot(path)
