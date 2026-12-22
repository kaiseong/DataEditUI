"""Silhouette masks of the robot by CPU ray casting (Open3D).

Ray casting gives exact occlusion; filling the polygons of closed meshes with
the even-odd rule draws only wireframes.
"""

from __future__ import annotations

from collections.abc import Iterable

import numpy as np

from datasetui.robot_body.errors import RobotBodyUnavailableError
from datasetui.robot_body.profiles import GROUP_LABELS, Intrinsics, RobotProfile
from datasetui.robot_body.urdf import Robot

GROUPS = ("body", "right", "left", "base")
# Written in this order so arms draw over the torso where their silhouettes meet.
LABEL_ORDER = ("body", "right", "left")


def _open3d():
    try:
        import open3d as o3d
    except ImportError as exc:  # the API image and local dev lack open3d
        raise RobotBodyUnavailableError("open3d가 설치되지 않아 로봇을 렌더할 수 없습니다.") from exc
    return o3d


INVALID_ID = np.uint32(0xFFFFFFFF)  # Open3D RaycastingScene.INVALID_ID
FULL = "full"


class Renderer:
    """Casts rays from a pinhole camera into the posed URDF meshes.

    Per frame, meshes whose bounding box projects outside the image are left out
    and rays are cast only through the pixels some mesh's box covers. Both are
    exact: a ray cannot hit geometry outside its pixel's projected boxes, so the
    result equals the full cast at a fraction of the cost.
    """

    def __init__(self, robot: Robot, profile: RobotProfile, intrinsics: Intrinsics, *, hull: bool = False):
        self.robot = robot
        self.profile = profile
        self.intrinsics = intrinsics
        self.hull = hull
        self._rays: np.ndarray | None = None
        self._corners: dict[tuple, np.ndarray] = {}

    def _box_corners(self, filename: str, scale: np.ndarray) -> np.ndarray:
        key = (filename, tuple(float(value) for value in scale))
        corners = self._corners.get(key)
        if corners is None:
            vertices, _ = self.robot.mesh(filename, scale, hull=self.hull)
            low, high = vertices.min(axis=0), vertices.max(axis=0)
            corners = np.array([[x, y, z] for x in (low[0], high[0]) for y in (low[1], high[1]) for z in (low[2], high[2])])
            self._corners[key] = corners
        return corners

    def _screen_rect(self, matrix: np.ndarray, corners: np.ndarray):
        """Pixel rect [x0, x1) x [y0, y1) the mesh can appear in, None when it cannot, FULL when unsure."""
        k = self.intrinsics
        points = (matrix[:3, :3] @ corners.T).T + matrix[:3, 3]
        z = points[:, 2]
        if (z <= 0).all():
            return None  # entirely behind the camera
        if (z <= 0).any():
            return FULL  # the box crosses the camera plane: no safe projection
        u = k.f * points[:, 0] / z + k.cx
        v = k.f * points[:, 1] / z + k.cy
        x0 = max(int(np.floor(u.min())) - 1, 0)
        x1 = min(int(np.ceil(u.max())) + 2, k.width)
        y0 = max(int(np.floor(v.min())) - 1, 0)
        y1 = min(int(np.ceil(v.max())) + 2, k.height)
        if x0 >= x1 or y0 >= y1:
            return None
        return (x0, y0, x1, y1)

    def _scene(self, poses: dict[str, np.ndarray], T_cam_from_base: np.ndarray, links: Iterable[str] | None, *, cull: bool = True):
        o3d = _open3d()
        scene = o3d.t.geometry.RaycastingScene()
        order: list[str] = []
        k = self.intrinsics
        region = np.zeros((k.height, k.width), dtype=bool)
        selected = set(links) if links is not None else None
        for link, items in self.robot.visuals.items():
            if selected is not None and link not in selected:
                continue
            for origin, filename, scale in items:
                matrix = T_cam_from_base @ poses[link] @ origin
                if cull:
                    rect = self._screen_rect(matrix, self._box_corners(filename, scale))
                    if rect is None:
                        continue
                    if rect == FULL:
                        region[:] = True
                    else:
                        region[rect[1]:rect[3], rect[0]:rect[2]] = True
                else:
                    region[:] = True
                vertices, faces = self.robot.mesh(filename, scale, hull=self.hull)
                points = (matrix[:3, :3] @ vertices.T).T + matrix[:3, 3]
                scene.add_triangles(
                    o3d.core.Tensor(points.astype(np.float32), o3d.core.float32),
                    o3d.core.Tensor(faces.astype(np.uint32), o3d.core.uint32),
                )
                order.append(link)
        return scene, order, region

    def _pinhole_rays(self, o3d) -> np.ndarray:
        """All image rays (H*W, 6) as Open3D builds them, computed once per renderer."""
        if self._rays is None:
            k = self.intrinsics
            matrix = o3d.core.Tensor(
                [[k.f, 0.0, k.cx], [0.0, k.f, k.cy], [0.0, 0.0, 1.0]], o3d.core.float64
            )
            rays = o3d.t.geometry.RaycastingScene.create_rays_pinhole(
                matrix, o3d.core.Tensor(np.eye(4)), k.width, k.height
            )
            self._rays = rays.numpy().reshape(-1, 6)
        return self._rays

    def _cast(self, scene, o3d, region: np.ndarray) -> dict[str, np.ndarray]:
        """{"geometry_ids": uint32 HxW (INVALID_ID = miss), "hit": bool HxW} for the rays in `region`."""
        k = self.intrinsics
        ids = np.full(k.height * k.width, INVALID_ID, dtype=np.uint32)
        hit = np.zeros(k.height * k.width, dtype=bool)
        chosen = np.flatnonzero(region.ravel())
        if chosen.size:
            rays = self._pinhole_rays(o3d)
            sub = rays if chosen.size == rays.shape[0] else rays[chosen]
            result = scene.cast_rays(o3d.core.Tensor(np.ascontiguousarray(sub)))
            ids[chosen] = result["geometry_ids"].numpy()
            hit[chosen] = np.isfinite(result["t_hit"].numpy())
        return {"geometry_ids": ids.reshape(k.height, k.width), "hit": hit.reshape(k.height, k.width)}

    def masks(
        self,
        q: dict[str, float],
        T_cam_from_base: np.ndarray,
        *,
        links: Iterable[str] | None = None,
        poses: dict[str, np.ndarray] | None = None,
        cull: bool = True,
    ) -> dict[str, np.ndarray]:
        """{group: bool HxW} for body / right / left / base."""
        o3d = _open3d()
        poses = poses if poses is not None else self.robot.fk(q)
        scene, order, region = self._scene(poses, T_cam_from_base, links, cull=cull)
        result = {group: np.zeros((self.intrinsics.height, self.intrinsics.width), dtype=bool) for group in GROUPS}
        if not order:
            return result
        ids = self._cast(scene, o3d, region)["geometry_ids"]
        for index, link in enumerate(order):
            result[self.profile.link_group(link)] |= ids == index
        return result

    def silhouette(
        self,
        q: dict[str, float],
        T_cam_from_base: np.ndarray,
        *,
        links: Iterable[str],
        poses: dict[str, np.ndarray] | None = None,
        cull: bool = True,
    ) -> np.ndarray:
        """bool HxW: any of the selected links is hit (used by the wrist finger fit)."""
        o3d = _open3d()
        poses = poses if poses is not None else self.robot.fk(q)
        scene, order, region = self._scene(poses, T_cam_from_base, links, cull=cull)
        if not order:
            return np.zeros((self.intrinsics.height, self.intrinsics.width), dtype=bool)
        return self._cast(scene, o3d, region)["hit"]

    def label(
        self,
        q: dict[str, float],
        T_cam_from_base: np.ndarray,
        *,
        poses: dict[str, np.ndarray] | None = None,
        cull: bool = True,
    ) -> np.ndarray:
        """uint8 HxW: 0 background, 1 right arm, 2 left arm, 3 torso/head (base occludes only)."""
        return label_from_masks(self.masks(q, T_cam_from_base, poses=poses, cull=cull))


def label_from_masks(masks: dict[str, np.ndarray]) -> np.ndarray:
    first = next(iter(masks.values()))
    label = np.zeros(first.shape, dtype=np.uint8)
    for group in LABEL_ORDER:
        label[masks[group]] = GROUP_LABELS[group]
    return label
