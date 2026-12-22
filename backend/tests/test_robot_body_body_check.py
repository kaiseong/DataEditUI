from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from datasetui.robot_body import fuse  # noqa: E402
from datasetui.robot_body.body_check import BodyEvidence, support_mask  # noqa: E402
from datasetui.robot_body.calibration import spread_episodes, spread_frames  # noqa: E402
from datasetui.robot_body.detect import DetectionResult  # noqa: E402
from datasetui.robot_body.profiles import LABEL_BODY, LABEL_LEFT, LABEL_RIGHT  # noqa: E402

H, W = 480, 640


def _label(chest_from: int = 400, arm: tuple[int, int, int, int] | None = None) -> np.ndarray:
    """Rendered chest along the bottom rows (as the head camera renders it), optionally an arm over it."""
    label = np.zeros((H, W), dtype=np.uint8)
    label[chest_from:, :] = LABEL_BODY
    if arm:
        y0, y1, x0, x1 = arm
        label[y0:y1, x0:x1] = LABEL_RIGHT
    return label


def _support(y0: int, y1: int, x0: int = 0, x1: int = W) -> np.ndarray:
    mask = np.zeros((H, W), dtype=bool)
    mask[y0:y1, x0:x1] = True
    return mask


def test_rendered_chest_over_the_floor_becomes_hidden():
    """The render puts the chest on rows 400+, SAM 3 sees robot only on rows 460+:
    rows 400-459 are floor and must be dropped, the real chest kept."""
    evidence = BodyEvidence(W, H, tolerance_px=0.0)
    for _ in range(4):
        evidence.add(0, _label(400), _support(460, H))
    keep = evidence.visible()
    hidden = evidence.hidden(keep)
    assert keep[460:].all() and not keep[:460].any()
    assert hidden[400:460].all() and not hidden[460:].any() and not hidden[:400].any()
    summary = evidence.summary(keep)
    assert summary["rendered_px"] == 80 * W and summary["kept_px"] == 20 * W
    assert summary["kept_share"] == 0.25 and summary["consistent"]


def test_chest_that_sam_never_sees_is_hidden_entirely():
    evidence = BodyEvidence(W, H, tolerance_px=0.0)
    evidence.add(0, _label(450), np.zeros((H, W), dtype=bool))
    keep = evidence.visible()
    assert not keep.any() and evidence.hidden(keep).sum() == 30 * W


def test_pixels_behind_an_arm_do_not_count_as_unsupported():
    """An arm drawn over the chest hides those pixels in that frame; the frames where the
    chest is free decide. Majority vote over the frames that see a pixel."""
    evidence = BodyEvidence(W, H, tolerance_px=0.0)
    arm = (300, H, 0, 100)
    # columns 0-99: seen once (frame without the arm) and supported there -> kept
    evidence.add(0, _label(400, arm), _support(400, H, 100, W))
    evidence.add(0, _label(400), _support(400, H))
    keep = evidence.visible()
    assert keep[400:, :100].all()
    assert keep[400:, 100:].all()


def test_tolerance_and_small_specks():
    evidence = BodyEvidence(W, H, tolerance_px=3.0)
    support = _support(462, H)   # instance edge 2 px below the real chest edge at 460
    evidence.add(0, _label(460), support)
    assert evidence.visible()[460:].all()
    # a lone supported speck inside a hidden band is dropped as noise
    evidence = BodyEvidence(W, H, tolerance_px=0.0)
    evidence.add(0, _label(400), _support(410, 415, 300, 305))
    assert not evidence.visible(min_area_px=150).any()


def test_episodes_that_disagree_are_flagged():
    """One session's head looks lower (chest visible), another's does not."""
    evidence = BodyEvidence(W, H, tolerance_px=0.0)
    evidence.add(0, _label(400), _support(400, H))
    evidence.add(7, _label(400), np.zeros((H, W), dtype=bool))
    summary = evidence.summary(evidence.visible())
    assert summary["episode_support"] == {"0": 1.0, "7": 0.0}
    assert summary["consistent"] is False


def test_support_mask_keeps_confident_instances():
    label = np.zeros((H, W), dtype=np.uint8)
    label[:10] = 1
    label[10:20] = 2
    result = DetectionResult(label=label, detections=[fuse.Detection(1, 0.9, 10 * W), fuse.Detection(2, 0.1, 10 * W)])
    mask = support_mask(result)
    assert mask[:10].all() and not mask[10:].any()


def test_fuse_front_drops_only_the_hidden_torso():
    label = _label(400, (200, 450, 100, 200))
    label[100:150, 300:400] = LABEL_LEFT
    hidden = _support(400, 460)
    sam = np.zeros((H, W), dtype=np.uint8)
    sam[380:400, 400:500] = 1   # floor blob that only touches the hidden chest
    params = fuse.FrontParams(dilate_px=10.0).for_size(W, H)
    detections = [fuse.Detection(1, 0.9, 2000)]
    # untrimmed, the floor blob next to the rendered chest is pulled in as well
    _, untrimmed = fuse.fuse_front(label, sam, detections, params)
    assert untrimmed["added_px"] == 20 * 100
    fused, stats = fuse.fuse_front(label, sam, detections, params, body_hidden=hidden)
    assert (fused[400:460, 200:] == 0).all()                    # the rendered chest over the floor is gone
    assert (fused[460:] == LABEL_BODY).all()                    # the chest the camera sees stays
    assert (fused[400:450, 100:200] == LABEL_RIGHT).all()       # arms are never trimmed
    assert (fused[100:150, 300:400] == LABEL_LEFT).all()
    assert stats["body_trimmed_px"] == int((hidden & (label == LABEL_BODY)).sum())
    assert stats["added_px"] == 0                               # ... and does not attract the floor blob
    # without a hidden mask the render is unchanged (older calibrations)
    same, stats = fuse.fuse_front(label, None, [], params)
    assert np.array_equal(same, label) and stats["body_trimmed_px"] == 0


def test_spread_episodes_and_frames():
    assert spread_episodes(range(5), 12) == [0, 1, 2, 3, 4]
    picked = spread_episodes(range(100), 4)
    assert picked[0] == 0 and picked[-1] == 99 and len(picked) == 4
    assert spread_frames(100, 3) == [25, 50, 75]
    assert spread_frames(1, 3) == [0]
    assert spread_frames(0, 3) == []
