"""The culled renderer (frustum boxes + region rays) equals the full ray cast. Needs open3d."""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

pytest.importorskip("open3d")

from datasetui.robot_body.render import FULL, Renderer  # noqa: E402
from datasetui.robot_body.urdf import Robot  # noqa: E402
from robot_body_fixtures import toy_profile, write_synthetic_urdf  # noqa: E402


def _camera(z: float, *, look_back: bool = False) -> np.ndarray:
    """Camera `z` metres in front of the base looking at it (or away from it)."""
    T = np.eye(4)
    if look_back:
        # turned around: the base frame origin ends up at camera z = -|z|, behind the camera
        T[:3, :3] = np.diag([1.0, -1.0, -1.0])
        T[:3, 3] = [0.0, 0.0, -abs(z)]
    else:
        T[:3, 3] = [0.0, 0.0, z]
    return T


@pytest.fixture
def scene(tmp_path):
    urdf = write_synthetic_urdf(tmp_path / "assets")
    profile = toy_profile()
    robot = Robot(urdf)
    renderer = Renderer(robot, profile, profile.roles["head"].intrinsics)
    q = {name: 0.3 for name in robot.joints}
    poses = robot.fk(q)
    return renderer, q, poses


def test_culled_cast_matches_the_full_cast(scene):
    renderer, q, poses = scene
    T = _camera(0.8)
    full = renderer.masks(q, T, poses=poses, cull=False)
    culled = renderer.masks(q, T, poses=poses, cull=True)
    assert any(mask.any() for mask in full.values()), "the fixture robot must be in view"
    for group, mask in full.items():
        assert np.array_equal(mask, culled[group]), group
    assert np.array_equal(renderer.label(q, T, poses=poses, cull=False), renderer.label(q, T, poses=poses, cull=True))
    _, order, region = renderer._scene(poses, T, None, cull=True)
    assert order and region.any()
    assert np.array_equal(renderer.silhouette(q, T, links=order, poses=poses, cull=False),
                          renderer.silhouette(q, T, links=order, poses=poses, cull=True))


def test_meshes_behind_the_camera_are_dropped_and_crossing_boxes_keep_every_ray(scene):
    renderer, q, poses = scene
    _, order, region = renderer._scene(poses, _camera(0.8, look_back=True), None, cull=True)
    assert order == [] and not region.any()
    assert not renderer.label(q, _camera(0.8, look_back=True), poses=poses).any()
    # a box straddling the camera plane cannot be projected: every ray is cast
    corners = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], dtype=float)
    assert renderer._screen_rect(np.eye(4), corners) == FULL
    assert renderer._screen_rect(_camera(-5.0), corners) is None  # entirely behind
    rect = renderer._screen_rect(_camera(5.0), corners * 0.1)
    assert rect is not None and rect != FULL and rect[0] < rect[2] and rect[1] < rect[3]
