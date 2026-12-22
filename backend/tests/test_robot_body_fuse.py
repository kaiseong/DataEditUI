from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from datasetui.robot_body import fuse  # noqa: E402

H, W = 640, 480


def _rect(y0, y1, x0, x1, shape=(H, W)):
    mask = np.zeros(shape, dtype=bool)
    mask[y0:y1, x0:x1] = True
    return mask


def test_dilate_and_components_and_nearest_label():
    mask = _rect(100, 110, 100, 110)
    grown = fuse.dilate(mask, 5.0)
    assert grown.sum() > mask.sum()
    assert grown[95, 105] and not grown[90, 105]
    label = np.zeros((H, W), dtype=np.uint8)
    label[_rect(0, 50, 0, 480)] = 3
    label[_rect(300, 400, 0, 100)] = 1
    where = _rect(320, 330, 110, 120) | _rect(60, 70, 200, 210)
    out = fuse.nearest_label(label, where)
    assert out[325, 115] == 1 and out[65, 205] == 3
    assert out[label > 0].sum() == 0


def test_fuse_front_adds_adjacent_components_only():
    label = np.zeros((480, 640), dtype=np.uint8)
    label[_rect(100, 300, 100, 200, (480, 640))] = 1  # rendered right arm
    sam = np.zeros((480, 640), dtype=np.uint8)
    sam[_rect(300, 330, 100, 200, (480, 640))] = 1    # cable just below the arm
    sam[_rect(100, 200, 500, 600, (480, 640))] = 2    # far away blob
    sam[_rect(150, 200, 150, 180, (480, 640))] = 3    # inside the render (never removed, never counted)
    params = fuse.FrontParams().for_size(640, 480)
    fused, stats = fuse.fuse_front(
        label, sam, [fuse.Detection(1, 0.9, 3000), fuse.Detection(2, 0.9, 10000), fuse.Detection(3, 0.9, 1500)], params
    )
    assert (fused[300:330, 100:200] == 1).all()
    assert (fused[100:200, 500:600] == 0).all()
    assert (fused[label > 0] == label[label > 0]).all()
    assert stats["added_px"] == 30 * 100
    # a low score is ignored
    fused2, stats2 = fuse.fuse_front(label, sam, [fuse.Detection(1, 0.2, 3000)], params)
    assert stats2["added_px"] == 0 and np.array_equal(fused2, label)


def test_grow_own_gripper_only_into_connected_dark_pixels_below_ymin():
    own = _rect(560, 640, 20, 40)
    gray = np.full((H, W), 200.0)
    gray[560:640, 10:60] = 30.0        # dark finger wider than the LUT
    gray[560:640, 200:260] = 30.0      # dark connector not connected to the LUT
    gray[100:200, 20:40] = 30.0        # dark region above ymin
    params = fuse.WristParams().for_size(W, H)
    grown = fuse.grow_own_gripper(own, gray, params)
    assert grown[600, 45] and grown[600, 15]
    assert not grown[600, 230]
    assert not grown[150, 30]
    assert not grown[600, 70]          # growth is bounded by own_grow_px


def test_own_from_render_adds_the_dark_finger_the_lut_missed():
    label = np.zeros((H, W), dtype=np.uint8)
    label[_rect(560, 640, 100, 130)] = 1     # rendered left finger (LUT has nothing here)
    label[_rect(560, 640, 300, 330)] = 1     # rendered right finger
    label[_rect(100, 150, 100, 130)] = 1     # a rendered own-side pixel above ymin (ignored)
    own = _rect(560, 640, 300, 330)          # LUT: right finger only
    gray = np.full((H, W), 200.0)
    gray[560:640, 95:135] = 30.0             # the real left finger, 5 px wider than the render on each side
    gray[560:640, 300:330] = 30.0
    gray[560:640, 170:230] = 30.0            # dark connector well away from the render
    gray[100:150, 100:130] = 30.0
    params = fuse.WristParams().for_size(W, H)
    seeded = fuse.own_from_render(own, label == 1, gray, params)
    assert seeded[600, 100] and seeded[600, 96] and seeded[600, 134]
    assert not seeded[600, 200]
    assert not seeded[120, 110]
    fused, stats = fuse.fuse_wrist(label, own, None, [], gray, own_value=1, other_value=2, params=params)
    assert (fused[560:640, 95:135] == 1).all()
    assert stats["own_render_px"] == 80 * 40
    assert (fused[560:640, 170:230] == 0).all()
    # switched off, the own render adds nothing
    off = fuse.WristParams(own_render_px=0.0).for_size(W, H)
    fused_off, stats_off = fuse.fuse_wrist(label, own, None, [], gray, own_value=1, other_value=2, params=off)
    assert stats_off["own_render_px"] == 0 and (fused_off[560:640, 95:135] == 0).all()


def test_fuse_wrist_gates_sam_instances_and_keeps_torso():
    label = np.zeros((H, W), dtype=np.uint8)
    label[_rect(0, 200, 100, 300)] = 2      # rendered other arm (left) near the top
    label[_rect(400, 640, 300, 480)] = 3    # rendered torso shell
    own = _rect(600, 640, 0, 60)
    sam = np.zeros((H, W), dtype=np.uint8)
    sam[_rect(20, 220, 120, 320)] = 1       # arm as seen by SAM (offset by 20 px)
    sam[_rect(300, 320, 0, 60)] = 2         # far blob
    gray = np.full((H, W), 200.0)
    params = fuse.WristParams().for_size(W, H)
    fused, stats = fuse.fuse_wrist(
        label, own, sam, [fuse.Detection(1, 0.8, 40000), fuse.Detection(2, 0.8, 1200)], gray,
        own_value=1, other_value=2, params=params,
    )
    assert (fused[20:220, 120:320] == 2).all()
    assert (fused[300:320, 0:60] == 0).all()
    assert (fused[400:640, 300:480] == 3).all()        # torso kept where nothing else was kept
    assert (fused[600:640, 0:60] == 1).all()           # own gripper written last
    assert stats["big_unsupported"] == 0
    assert stats["sam_support"] > 0.7


def test_fuse_wrist_accepts_a_confident_ungated_instance_far_from_the_own_gripper():
    label = np.zeros((H, W), dtype=np.uint8)   # render missed the other gripper tip entirely
    own = _rect(600, 640, 0, 60)
    sam = np.zeros((H, W), dtype=np.uint8)
    sam[_rect(10, 90, 10, 90)] = 1              # tip entering at the top-left, 6400 px
    sam[_rect(560, 640, 60, 140)] = 2           # harness in the own gripper, touches the own mask
    params = fuse.WristParams().for_size(W, H)
    fused, stats = fuse.fuse_wrist(
        label, own, sam, [fuse.Detection(1, 0.9, 6400), fuse.Detection(2, 0.9, 6400)], None,
        own_value=1, other_value=2, params=params,
    )
    assert (fused[10:90, 10:90] == 2).all()
    assert (fused[560:640, 61:140] == 0).all()
    assert stats["free_instances"] == 1


def test_fuse_wrist_dark_fallback_during_hand_over():
    label = np.zeros((H, W), dtype=np.uint8)
    label[_rect(0, 500, 60, 420)] = 2           # big rendered other gripper
    own = _rect(600, 640, 0, 60)
    gray = np.full((H, W), 220.0)
    gray[20:480, 80:400] = 30.0                  # the black gripper body, slightly offset
    gray[200:210, 200:210] = 240.0               # a specular hole inside it
    gray[560:640, 440:480] = 30.0                # dark thing far from the render (own-side background)
    params = fuse.WristParams().for_size(W, H)
    fused, stats = fuse.fuse_wrist(label, own, None, [], gray, own_value=1, other_value=2, params=params)
    assert stats["big_unsupported"] == 1
    assert (fused[20:480, 80:400] == 2).all()    # hole filled
    assert (fused[560:640, 440:480] == 0).all()
    assert stats["dark_fallback_px"] >= 460 * 320
    # with the fallback off the frame stays empty apart from the own gripper
    off = fuse.WristParams(dark_fallback=0.0).for_size(W, H)
    fused_off, _ = fuse.fuse_wrist(label, own, None, [], gray, own_value=1, other_value=2, params=off)
    assert (fused_off[20:480, 80:400] == 0).all()


def test_params_scale_with_frame_size():
    params = fuse.WristParams().for_size(960, 1280)
    assert params.dilate_px == 160.0
    assert params.big_render_px == 60000.0


def test_rendered_lookup_turns_the_dark_pixel_growth_off():
    params = fuse.WristParams().for_size(480, 640)
    assert params.own_grow_px > 0 and params.own_render_px > 0
    rendered = params.for_lookup("render")
    assert rendered.own_grow_px == 0 and rendered.own_render_px == 0
    assert rendered.dilate_px == params.dilate_px            # other-arm gating unchanged
    assert params.for_lookup("stats") is params
    own = np.zeros((640, 480), dtype=bool)
    own[400:, 100:140] = True
    gray = np.full((640, 480), 200.0)
    gray[400:, 140:170] = 20.0                               # a dark cable touching the fingers
    assert fuse.grow_own_gripper(own, gray, params)[500, 150]
    assert not fuse.grow_own_gripper(own, gray, rendered)[500, 150]


def test_fusion_policy_v4_needs_finger_fit_version_4_and_a_fine_lookup():
    from datasetui.robot_body.fuse import (
        FUSION_POLICY,
        FUSION_POLICY_WRIST_V2,
        FUSION_POLICY_WRIST_V3,
        FUSION_POLICY_WRIST_V4,
        fine_lut_entry,
        fusion_policy,
    )

    fine = {"dir": "lut/left_wrist/fine", "bins": list(range(100)), "step": 0.01, "window_frames": [3, 1]}
    still = {"dir": "lut/left_wrist/still", "bins": list(range(100)), "step": 0.01}

    def record(**fit):
        return {"wrists": {"left_wrist": {"finger_fit": fit}}}

    assert fusion_policy(record(version=4, opening_window_frames=3, fine_lut=fine), "left_wrist") == FUSION_POLICY_WRIST_V4
    assert fine_lut_entry(record(version=4, fine_lut=fine), "left_wrist") == fine
    # a v3 record keeps its policy, whatever else it carries
    assert fusion_policy(record(version=3, opening_window_frames=3, still_lut=still, fine_lut=fine), "left_wrist") == FUSION_POLICY_WRIST_V3
    assert fusion_policy(record(version=4, opening_window_frames=3), "left_wrist") == FUSION_POLICY_WRIST_V2
    assert fusion_policy({"wrists": {"left_wrist": {}}}, "left_wrist") == FUSION_POLICY
    assert fine_lut_entry(record(version=4, fine_lut=fine), "head") is None
    assert len({FUSION_POLICY, FUSION_POLICY_WRIST_V2, FUSION_POLICY_WRIST_V3, FUSION_POLICY_WRIST_V4}) == 4
