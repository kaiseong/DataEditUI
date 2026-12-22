"""Fuse the URDF render with per-frame SAM 3 "robotic arm" instances.

Head camera (fuse_front): the render is kept as is, except the rendered torso
the calibration found hidden (body_check); SAM 3 components that lie next to it
(cables, connectors, parts missing from the meshes) are added and labelled by
the nearest rendered part.

Wrist camera (fuse_wrist): the own gripper comes from the opening lookup plus
the dark pixels at the rendered own fingers, grown a little into connected dark
pixels; the other arm and the torso come from SAM 3
instances gated by the dilated render of the other arm and torso; during a
hand-over the other gripper fills the view and SAM 3 scores drop, so dark
components inside the dilated render fill in.

All pixel constants are given for the 480x640 wrist stream / 640x480 head
stream of the RB-Y1 D405 setup and scale with the actual frame size.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

import numpy as np

from datasetui.robot_body.profiles import LABEL_BODY

FUSION_POLICY = "robot-body-fusion-v1-render-lut"
# wrist calibrations with finger fit v2: level fingers + dark targets in the lookup, and a frame whose opening moves
# within +-3 frames gets the lookup bins it passed through
FUSION_POLICY_WRIST_V2 = "robot-body-fusion-v2-wrist-window-lut"
# finger fit v3 with a still lookup: fitted finger shape, and a steady frame takes the fingers rendered within 0.01
# of its own opening instead of its coarse bin
FUSION_POLICY_WRIST_V3 = "robot-body-fusion-v3-wrist-still-lut"
# finger fit v4 with a fine lookup: every frame takes the bare fingers rendered per 0.01 of opening over the openings
# of 3 frames before to 1 after it, plus the margin, with no dark targets; a frame whose picture shows the fingers
# away from the state's openings (a held part stops them) takes the opening the picture shows
FUSION_POLICY_WRIST_V4 = "robot-body-fusion-v4-wrist-fine-lut"
REFERENCE_PIXELS = 480 * 640


def opening_window_frames(record: dict, role: str) -> int:
    """Frames each side of the opening window a wrist lookup is applied with; 0 = one state row (older records)."""
    entry = (record.get("wrists") or {}).get(role) or {}
    fit = entry.get("finger_fit") or {}
    return int(fit.get("opening_window_frames", 0)) if int(fit.get("version", 1)) >= 2 else 0


def still_lut_entry(record: dict, role: str) -> dict | None:
    """The still lookup of a wrist calibration ({"dir", "bins", "step"}), or None (head, older records)."""
    entry = (record.get("wrists") or {}).get(role) or {}
    still = (entry.get("finger_fit") or {}).get("still_lut")
    return still if opening_window_frames(record, role) and isinstance(still, dict) else None


def fine_lut_entry(record: dict, role: str) -> dict | None:
    """The fine lookup of a wrist calibration with finger fit v4 ({"dir", "bins", "step", "window_frames", ...}), or
    None (head, older records)."""
    entry = (record.get("wrists") or {}).get(role) or {}
    fit = entry.get("finger_fit") or {}
    fine = fit.get("fine_lut")
    return fine if int(fit.get("version", 1)) >= 4 and isinstance(fine, dict) else None


def fusion_policy(record: dict, role: str) -> str:
    """The policy string a track records: v4 for wrist lookups with a fine lookup, v3 with a still lookup, v2 for
    finger fit v2, v1 for the head and older records."""
    if fine_lut_entry(record, role):
        return FUSION_POLICY_WRIST_V4
    if still_lut_entry(record, role):
        return FUSION_POLICY_WRIST_V3
    return FUSION_POLICY_WRIST_V2 if opening_window_frames(record, role) else FUSION_POLICY


@dataclass(frozen=True)
class Detection:
    k: int
    score: float
    area: int


@dataclass(frozen=True)
class FrontParams:
    dilate_px: float = 40.0
    min_overlap: float = 0.5
    sam_score: float = 0.5
    min_area_px: float = 150.0

    def for_size(self, width: int, height: int) -> "FrontParams":
        ratio = width * height / REFERENCE_PIXELS
        length = ratio**0.5
        return replace(self, dilate_px=self.dilate_px * length, min_area_px=self.min_area_px * ratio)


@dataclass(frozen=True)
class WristParams:
    dilate_px: float = 80.0                 # gate = dilate(render other arm | torso)
    min_overlap: float = 0.3
    sam_score: float = 0.5
    min_area_px: float = 150.0
    own_grow_px: float = 20.0               # grow the LUT into connected dark pixels
    own_dark: float = 80.0
    own_ymin_fraction: float = 380.0 / 640.0
    own_render_px: float = 15.0             # dark pixels this close to the rendered own fingers count as own (0 = off)
    free_score: float = 0.75                # ungated confident instance far from the own gripper
    free_area_px: float = 3000.0
    free_own_gap_px: float = 30.0
    big_render_px: float = 15000.0          # rendered other arm counts as "big"
    unsupported_share: float = 0.3
    dark_fallback: float = 70.0             # gray threshold of the hand-over fallback (0 = off)
    fallback_dilate_px: float = 40.0
    fallback_inside: float = 0.6
    fallback_min_area_px: float = 1500.0
    fallback_hole_px: float = 3000.0

    def for_lookup(self, source: str) -> "WristParams":
        """With a rendered own-gripper lookup (complete fingers with a margin) the
        dark-pixel growth and the render-dark fill are off: on real frames they
        mostly pulled in a held black cable and the dark background next to the
        fingers, not finger pixels."""
        if source == "render":
            return replace(self, own_grow_px=0.0, own_render_px=0.0)
        return self

    def for_size(self, width: int, height: int) -> "WristParams":
        ratio = width * height / REFERENCE_PIXELS
        length = ratio**0.5
        return replace(
            self,
            dilate_px=self.dilate_px * length,
            min_area_px=self.min_area_px * ratio,
            own_grow_px=self.own_grow_px * length,
            own_render_px=self.own_render_px * length,
            free_area_px=self.free_area_px * ratio,
            free_own_gap_px=self.free_own_gap_px * length,
            big_render_px=self.big_render_px * ratio,
            fallback_dilate_px=self.fallback_dilate_px * length,
            fallback_min_area_px=self.fallback_min_area_px * ratio,
            fallback_hole_px=self.fallback_hole_px * ratio,
        )


def dilate(mask: np.ndarray, radius: float) -> np.ndarray:
    """Euclidean dilation by `radius` pixels (exact, fast for large radii)."""
    if radius <= 0 or not mask.any():
        return mask.copy()
    from scipy import ndimage

    return ndimage.distance_transform_edt(~mask) <= radius


def components(binary: np.ndarray):
    from scipy import ndimage

    labels, count = ndimage.label(binary)
    return labels, count


def gated_components(binary: np.ndarray, gate: np.ndarray, min_overlap: float, min_area: float) -> np.ndarray:
    """Components of `binary` that are at least `min_area` px and overlap `gate` by >= min_overlap."""
    keep = np.zeros(binary.shape, dtype=bool)
    if not binary.any():
        return keep
    labels, count = components(binary)
    for k in range(1, count + 1):
        component = labels == k
        area = int(component.sum())
        if area >= min_area and (component & gate).sum() >= min_overlap * area:
            keep |= component
    return keep


def nearest_label(label: np.ndarray, where: np.ndarray) -> np.ndarray:
    """Label each pixel of `where` with the value of the nearest labelled pixel."""
    from scipy import ndimage

    out = np.zeros_like(label)
    if not where.any() or not (label > 0).any():
        return out
    indices = ndimage.distance_transform_edt(label == 0, return_distances=False, return_indices=True)
    nearest = label[indices[0], indices[1]]
    out[where] = nearest[where]
    return out


def fill_small_holes(mask: np.ndarray, max_px: float) -> np.ndarray:
    """Fill enclosed background components smaller than `max_px`."""
    labels, count = components(~mask)
    if count == 0:
        return mask
    height, width = mask.shape
    result = mask.copy()
    for k in range(1, count + 1):
        hole = labels == k
        if hole.sum() >= max_px:
            continue
        ys, xs = np.nonzero(hole)
        if ys.min() == 0 or xs.min() == 0 or ys.max() == height - 1 or xs.max() == width - 1:
            continue
        result |= hole
    return result


def fuse_front(
    label: np.ndarray,
    sam_label: np.ndarray | None,
    detections: list[Detection],
    params: FrontParams,
    body_hidden: np.ndarray | None = None,
) -> tuple[np.ndarray, dict[str, int]]:
    """Render + adjacent SAM 3 arm components. Render pixels are never removed, except the
    rendered torso inside `body_hidden` (the calibration found the camera does not see it)."""
    trimmed = 0
    if body_hidden is not None:
        drop = body_hidden & (label == LABEL_BODY)
        trimmed = int(drop.sum())
        if trimmed:
            label = label.copy()
            label[drop] = 0
    render = label > 0
    added = np.zeros(render.shape, dtype=bool)
    if sam_label is not None and detections and render.any():
        gate = dilate(render, params.dilate_px)
        for detection in detections:
            if detection.score >= params.sam_score:
                added |= gated_components(sam_label == detection.k, gate, params.min_overlap, params.min_area_px)
    added &= ~render
    fused = label.copy()
    if added.any():
        fused[added] = nearest_label(label, added)[added]
    return fused, {"render_px": int(render.sum()), "added_px": int(added.sum()), "body_trimmed_px": trimmed}


def grow_own_gripper(own: np.ndarray, gray: np.ndarray | None, params: WristParams) -> np.ndarray:
    """Grow the LUT mask into dark pixels connected to it, in the lower part of the view.

    The LUT keeps only reliably dark pixels and under-covers the finger edges;
    a held black connector touching the fingers leaks at most own_grow_px.
    """
    if gray is None or params.own_grow_px <= 0 or not own.any():
        return own
    candidate = own | (dilate(own, params.own_grow_px) & (gray < params.own_dark))
    ymin = int(round(params.own_ymin_fraction * own.shape[0]))
    candidate[:ymin] = own[:ymin]
    labels, _ = components(candidate)
    touched = np.unique(labels[own])
    touched = touched[touched > 0]
    grown = np.isin(labels, touched) & candidate
    return own | grown


def own_from_render(own: np.ndarray, render_own: np.ndarray, gray: np.ndarray | None, params: WristParams) -> np.ndarray:
    """Add dark pixels next to the rendered own fingers, in the lower part of the view.

    The LUT keeps only pixels that stay dark across frames; a glossy finger
    that reflects the scene fails that test (the right gripper's left finger
    when closed). The render knows where the fingers are from the opening
    value, the darkness test keeps the render's misalignment out.
    """
    if gray is None or params.own_render_px <= 0 or not render_own.any():
        return own
    added = dilate(render_own, params.own_render_px) & (gray < params.own_dark)
    ymin = int(round(params.own_ymin_fraction * own.shape[0]))
    added[:ymin] = False
    return own | added


def fuse_wrist(
    label: np.ndarray,
    own: np.ndarray,
    sam_label: np.ndarray | None,
    detections: list[Detection],
    gray: np.ndarray | None,
    *,
    own_value: int,
    other_value: int,
    params: WristParams,
) -> tuple[np.ndarray, dict[str, float]]:
    """Own gripper (lookup; with a stats lookup also dark pixels at the rendered fingers, grown) + other arm/torso (gated SAM 3, dark fallback) + rendered torso."""
    stats: dict[str, float] = {"own_grown_px": 0, "own_render_px": 0, "free_instances": 0, "big_unsupported": 0, "dark_fallback_px": 0}
    own_seed = own_from_render(own, label == own_value, gray, params)
    stats["own_render_px"] = int(own_seed.sum() - own.sum())
    own_mask = grow_own_gripper(own_seed, gray, params)
    stats["own_grown_px"] = int(own_mask.sum() - own_seed.sum())
    render_other = np.isin(label, (other_value, LABEL_BODY)) & ~own_mask
    gate = dilate(render_other, params.dilate_px)
    own_near = dilate(own_mask, params.free_own_gap_px)
    keep = np.zeros(label.shape, dtype=bool)
    if sam_label is not None:
        for detection in detections:
            if detection.score < params.sam_score:
                continue
            instance = (sam_label == detection.k) & ~own_mask
            area = int(instance.sum())
            if area < params.min_area_px:
                continue
            gated = gated_components(instance, gate, params.min_overlap, params.min_area_px)
            keep |= gated
            if (
                params.free_score
                and detection.score >= params.free_score
                and not gated.any()
                and area >= params.free_area_px
                and (instance & own_near).sum() < 0.05 * area
            ):
                keep |= instance
                stats["free_instances"] += 1
    fused = np.zeros_like(label)
    fused[keep] = other_value
    fused[keep & (label == LABEL_BODY)] = LABEL_BODY
    fused[(label == LABEL_BODY) & ~keep] = LABEL_BODY  # rendered torso shell: no source segments it reliably
    arm_render = (label == other_value) & ~own_mask
    arm_area = int(arm_render.sum())
    if arm_area >= params.big_render_px and (keep & arm_render).sum() < params.unsupported_share * arm_area:
        stats["big_unsupported"] = 1
        if params.dark_fallback and gray is not None:
            near = dilate(arm_render, params.fallback_dilate_px)
            dark = (gray < params.dark_fallback) & ~own_mask & ~keep
            labels, count = components(dark)
            added = np.zeros_like(dark)
            for k in range(1, count + 1):
                component = labels == k
                area = int(component.sum())
                if area >= params.fallback_min_area_px and (component & near).sum() >= params.fallback_inside * area:
                    added |= component
            if added.any():
                added = fill_small_holes(added, params.fallback_hole_px)
                fused[added] = other_value
                stats["dark_fallback_px"] = int(added.sum())
    fused[own_mask] = own_value
    support = (keep & arm_render).sum() / arm_area if arm_area else 1.0
    stats["sam_support"] = float(support)
    stats["render_px"] = int(render_other.sum())
    return fused, stats
