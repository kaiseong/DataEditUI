"""Own-gripper masks of a wrist camera by gripper opening, without labels.

The camera is rigid to the gripper body, so for a given opening the fingers
occupy the same pixels in every frame while the background changes. Per
opening bin the mean, std and dark-frame count of the gray image are
accumulated.

Two kinds of lookup share the file layout (lut.json + binNN_mask.png):
  stats  -> pixels that stay dark and still in the bin (`finalize_lut`); thin in
            the transition bins, which hold only a few frames per episode, and
            blind to a glossy finger that reflects the scene
  render -> the URDF fingers rendered at the bin's openings with the fitted
            camera pose and finger stroke (`render_lut`); complete at every
            opening. The dark statistics of the dense bins are the fit targets
            (`finger_targets`).
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

DEFAULT_EDGES = (0.0, 0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95, 1.0001)
GRAY_WEIGHTS = np.array([0.299, 0.587, 0.114])
OPENING_STEPS = 200   # opening histogram of the accumulator: 0.005 steps


def to_gray(rgb: np.ndarray) -> np.ndarray:
    """float64 HxW luma of an RGB uint8 frame."""
    return np.asarray(rgb, dtype=np.float64) @ GRAY_WEIGHTS


def opening_bin(edges: np.ndarray, value: float) -> int:
    return int(np.searchsorted(edges, float(value), side="right") - 1)


def held_range(edges: np.ndarray, fitted, low: float, high: float) -> bool:
    """Finger fit v4: does a frame whose openings span low..high leave the fitted coarse bin it sits in (closed /
    open), i.e. may a part be held? Openings outside the table count as their end bin."""
    top = len(edges) - 2
    first = min(max(opening_bin(edges, low), 0), top)
    return not (first == min(max(opening_bin(edges, high), 0), top) and first in fitted)


class LutAccumulator:
    """Per-bin running sums of gray and gray^2 over frames."""

    def __init__(self, width: int, height: int, edges=DEFAULT_EDGES, *, dark_max: float = 90.0):
        self.edges = np.asarray(edges, dtype=float)
        bins = len(self.edges) - 1
        self.width, self.height = width, height
        self.dark_max = float(dark_max)
        self.sum = np.zeros((bins, height, width), dtype=np.float64)
        self.square = np.zeros((bins, height, width), dtype=np.float64)
        self.dark = np.zeros((bins, height, width), dtype=np.int32)     # frames with gray < dark_max
        self.counts = np.zeros(bins, dtype=np.int64)
        self.openings = np.zeros((bins, OPENING_STEPS + 1), dtype=np.int64)   # frames per opening step, per bin

    def add(self, gray: np.ndarray, opening: float) -> None:
        index = opening_bin(self.edges, opening)
        if not 0 <= index < len(self.counts):
            return
        self.sum[index] += gray
        self.square[index] += gray * gray
        self.dark[index] += gray < self.dark_max
        self.counts[index] += 1
        self.openings[index, int(round(float(np.clip(opening, 0.0, 1.0)) * OPENING_STEPS))] += 1

    def mean_opening(self, index: int) -> float:
        """Mean opening of the bin's frames (the closed bin's frames sit near 0, not at the bin centre); the bin
        centre when it has none."""
        counts = self.openings[index]
        if not counts.any():
            return float(0.5 * (self.edges[index] + min(self.edges[index + 1], 1.0)))
        return float((counts * np.arange(OPENING_STEPS + 1)).sum() / counts.sum() / OPENING_STEPS)

    def dark_fraction(self, index: int) -> np.ndarray:
        """Share of the bin's frames in which each pixel was dark."""
        return self.dark[index] / max(int(self.counts[index]), 1)

    def mean_std(self, index: int) -> tuple[np.ndarray, np.ndarray]:
        count = max(int(self.counts[index]), 1)
        mean = self.sum[index] / count
        std = np.sqrt(np.maximum(self.square[index] / count - mean * mean, 0.0))
        return mean, std


@dataclass
class LutMasks:
    edges: np.ndarray
    masks: dict[int, np.ndarray]            # bin -> bool HxW
    counts: list[int]
    sparse: list[int] = field(default_factory=list)
    std_max: float = 22.0
    dark_max: float = 90.0
    source: str = "stats"                   # "stats" (dark & still pixels) or "render" (fitted URDF fingers)
    dilate_px: int = 0                      # safety margin added to rendered masks

    @property
    def bins(self) -> list[int]:
        return sorted(self.masks)

    def __call__(self, opening: float) -> np.ndarray:
        """Mask of the nearest available bin for an opening value."""
        index = opening_bin(self.edges, opening)
        index = min(max(index, 0), len(self.edges) - 2)
        while index not in self.masks and index > 0:
            index -= 1
        while index not in self.masks:
            index += 1
            if index >= len(self.edges) - 1:
                raise ValueError("그리퍼 룩업에 마스크가 없습니다.")
        return self.masks[index]

    def opening_of(self, index: int) -> float:
        return float(0.5 * (self.edges[index] + min(self.edges[index + 1], 1.0)))


def finalize_lut(
    accumulator: LutAccumulator,
    *,
    std_max: float = 22.0,
    dark_max: float = 90.0,
    min_component_px: int = 200,
    border_px: int = 6,
    sparse_frames: int = 300,
    sparse_dilate_px: int = 10,
) -> LutMasks:
    """Per-bin finger masks: still + dark pixels, cleaned, touching the lower or side border."""
    from scipy import ndimage

    masks: dict[int, np.ndarray] = {}
    sparse: list[int] = []
    for index, count in enumerate(accumulator.counts):
        if count == 0:
            continue
        mean, std = accumulator.mean_std(index)
        masks[index] = _finger_components((std < std_max) & (mean < dark_max), min_component_px, border_px)
        if count < sparse_frames:
            sparse.append(index)
    dense = [index for index in masks if index not in sparse]
    for index in sparse:
        lower = max((d for d in dense if d < index), default=None)
        upper = min((d for d in dense if d > index), default=None)
        if lower is None and upper is None:
            continue
        region = np.zeros_like(masks[index])
        for neighbour in (lower, upper):
            if neighbour is not None:
                region |= masks[neighbour]
        masks[index] &= _hull_region(region, sparse_dilate_px)
    return LutMasks(
        edges=accumulator.edges.copy(),
        masks=masks,
        counts=[int(value) for value in accumulator.counts],
        sparse=sparse,
        std_max=std_max,
        dark_max=dark_max,
    )


def _finger_components(low: np.ndarray, min_component_px: int, border_px: int) -> np.ndarray:
    """Cleaned components of `low` that touch the lower or side border (the fingers enter from there)."""
    from scipy import ndimage

    low = ndimage.binary_opening(low, iterations=2)
    # closing with the default zero border would erode the fingers where they
    # touch the image edge, so run it on an edge-padded copy
    pad = 3
    padded = np.pad(low, pad, mode="edge")
    low = ndimage.binary_closing(padded, iterations=pad)[pad:-pad, pad:-pad]
    labels, n = ndimage.label(low)
    keep = np.zeros_like(low)
    height, width = low.shape
    for k in range(1, n + 1):
        component = labels == k
        touches = (
            component[height - border_px :, :].any()
            or component[:, :border_px].any()
            or component[:, width - border_px :].any()
        )
        if touches and component.sum() > min_component_px:
            keep |= component
    return ndimage.binary_fill_holes(keep)


def finger_targets(
    accumulator: LutAccumulator,
    *,
    dense_frames: int,
    sure: float = 0.6,
    ymin_fraction: float = 380.0 / 640.0,
    min_component_px: int = 200,
    border_px: int = 6,
    corridor: np.ndarray | None = None,
) -> dict[int, np.ndarray]:
    """Per dense bin, the pixels dark in at least `sure` of its frames, in the lower
    part of the view (and inside `corridor` when given), cleaned like the stats
    masks: the fit targets for the fingers.

    Unlike the still-pixel rule this keeps finger edges that move a little inside
    the bin and a glossy finger that is dark most of the time; the background
    changes from frame to frame, so it rarely stays dark that consistently. The
    corridor (a band around a first fit's fingers) drops what still does: the
    robot body in the corner of a bin's typical pose, a held cable.
    """
    targets: dict[int, np.ndarray] = {}
    ymin = int(round(ymin_fraction * accumulator.height))
    for index, count in enumerate(accumulator.counts):
        if count < max(int(dense_frames), 1):
            continue
        dark = accumulator.dark_fraction(index) >= sure
        dark[:ymin] = False
        if corridor is not None:
            dark &= corridor
        mask = _finger_components(dark, min_component_px, border_px)
        if mask.any():
            targets[index] = mask
    return targets


def finger_tops(
    mask: np.ndarray, *, ymin_fraction: float = 300.0 / 640.0, min_component_px: int = 50
) -> list[tuple[int, float]] | None:
    """(top row, centre column) of the two fingers of an open-gripper mask in the lower part of the view,
    left finger first; None when the mask does not show two fingers. A mask whose fingers meet at the
    gripper body is split at the emptiest column of its middle half."""
    from scipy import ndimage

    mask = np.asarray(mask, dtype=bool).copy()
    mask[: int(round(ymin_fraction * mask.shape[0]))] = False
    labels, n = ndimage.label(mask)
    sizes = np.bincount(labels.ravel())[1:] if n else np.zeros(0, dtype=int)
    parts = [labels == (k + 1) for k in np.argsort(sizes)[::-1][:2] if sizes[k] >= min_component_px]
    if len(parts) == 1:
        width = mask.shape[1]
        cut = width // 4 + int(np.argmin(parts[0].sum(axis=0)[width // 4 : 3 * width // 4]))
        whole = parts[0]
        parts = [whole.copy(), whole.copy()]
        parts[0][:, cut:] = False
        parts[1][:, :cut] = False
    fingers = []
    for part in parts:
        ys, xs = np.nonzero(part)
        if len(xs) < min_component_px:
            return None
        fingers.append((int(ys.min()), float(xs.mean())))
    return sorted(fingers, key=lambda finger: finger[1]) if len(fingers) == 2 else None


def tops_tilt_deg(fingers: list[tuple[int, float]]) -> float:
    """Angle of the line through the two finger tops in the image (degrees; negative = right top higher)."""
    (top_a, x_a), (top_b, x_b) = fingers
    return float(np.degrees(np.arctan2(top_b - top_a, x_b - x_a)))


def render_lut(
    render_fingers: Callable[[float], np.ndarray],
    edges,
    counts,
    *,
    dilate_px: int = 6,
    samples_per_bin: int = 3,
) -> LutMasks:
    """Own-gripper lookup from the fitted render: per bin the union of the fingers
    rendered at `samples_per_bin` openings across the bin (the fingers move inside
    a bin), dilated by `dilate_px` as a safety margin. Every bin gets a mask, also
    the ones without frames."""
    from scipy import ndimage

    edges = np.asarray(edges, dtype=float)
    masks: dict[int, np.ndarray] = {}
    for index in range(len(edges) - 1):
        low, high = float(edges[index]), float(min(edges[index + 1], 1.0))
        union = None
        for opening in np.linspace(low, high, max(int(samples_per_bin), 1)):
            silhouette = np.asarray(render_fingers(float(opening)), dtype=bool)
            union = silhouette if union is None else (union | silhouette)
        if dilate_px > 0:
            union = ndimage.binary_dilation(union, iterations=int(dilate_px))
        masks[index] = union
    return LutMasks(
        edges=edges.copy(),
        masks=masks,
        counts=[int(value) for value in counts],
        sparse=[],
        source="render",
        dilate_px=int(dilate_px),
    )


STILL_STEP = 0.01   # finger fit v3: a steady frame takes a lookup bin this wide around its own opening


def still_lut(render_fingers: Callable[[float], np.ndarray], lut: LutMasks, fitted, *, dilate_px: int,
              step: float = STILL_STEP) -> LutMasks:
    """Lookup for steady frames (finger fit v3). The coarse bins of `lut` span 0.05-0.1 of opening, so their
    rendered union is wider than the fingers of any one frame; a steady frame's fingers sit within 0.01 of its
    state. Inside the coarse bins the fingers were fitted on (`fitted`: the most closed and the most open bin,
    fingers alone), per `step`-wide bin: the fingers rendered from half a step below to half a step above the bin,
    grown by `dilate_px`. Every other still bin keeps its coarse mask: where the gripper holds a part, the part
    lies anywhere in the bin's finger sweep (narrowing the holding bins leaves 1-13 percentage points more of the
    gripper uncovered)."""
    from scipy import ndimage

    fitted = {int(index) for index in fitted}
    count = int(round(1.0 / step))
    edges = np.append(np.round(np.arange(count) * step, 6), lut.edges[-1])
    masks: dict[int, np.ndarray] = {}
    for index in range(count):
        coarse = min(max(opening_bin(lut.edges, edges[index] + 0.5 * step), 0), len(lut.edges) - 2)
        if coarse not in fitted:
            masks[index] = lut(edges[index] + 0.5 * step)
            continue
        low, high = max(edges[index] - 0.5 * step, 0.0), min(edges[index] + 1.5 * step, 1.0)
        union = np.logical_or.reduce([np.asarray(render_fingers(float(o)), dtype=bool) for o in np.linspace(low, high, 3)])
        if dilate_px > 0:
            union = ndimage.binary_dilation(union, iterations=int(dilate_px))
        masks[index] = union
    return LutMasks(edges=edges, masks=masks, counts=[], source="render_still", dilate_px=int(dilate_px))


FINE_STEP = 0.01          # finger fit v4: one lookup bin per 0.01 of opening over the whole range
FINE_WINDOW = (3, 1)      # v4: frames before / after a frame whose openings its mask covers (the picture lags the
                          # state by 0.5-2.5 frames)
EDGE_ROWS = (0.73, 1.0, 3.0 / 640.0)   # rows of the outer-edge table: from/to share of the height, step share
IMAGE_MIN_STEP = 40.0     # v4 image check: mean brightness step at the outer finger edges that counts as fingers
IMAGE_RATIO = 0.5         # ... and the state's openings must reach this share of the best step, else the image wins
IMAGE_BELOW = 3           # fine bins below the state's lowest opening the image check may pick
IMAGE_NEAR = 0.9          # ... and every bin whose step reaches this share of the best counts as the picture's opening
# These constants are only used when a calibration makes a fine lookup; the apply reads the values the record keeps
# (`image_check` of the record's fine_lut entry, `load_fine_lut`), so changing them never changes a stored calibration.


@dataclass
class FineLut:
    """Finger fit v4 lookup: per 0.01 bin of opening the bare fingers rendered over the bin (+- half a bin), grown
    by the margin, and the bare fingers' outer edges per row (for the image check); no dark targets.

    The image check's settings travel with the lookup (record: fine_lut.image_check). `hold_bins` (measured by the
    calibration's episode check, None = not measured) is the range of bins, relative to the state's bin, where the
    picture showed the fingers on steady holding frames (a held part stops them away from the state, for example by
    +11..+13 bins). `hold_near`: a steady holding frame whose state fits the picture also takes the picture's best
    bins near it (the fingers can be 2-3 bins more closed than the state)."""
    masks: LutMasks
    rows: np.ndarray                         # rows of the edge table, at the lookup's size
    left: np.ndarray                         # (bins, rows) outer left column of the bare fingers, -1 = none
    right: np.ndarray                        # (bins, rows) outer right column, -1 = none
    step: float = FINE_STEP
    min_step: float = IMAGE_MIN_STEP
    ratio: float = IMAGE_RATIO
    below: int = IMAGE_BELOW
    near: float = IMAGE_NEAR
    hold_bins: tuple[int, int] | None = None
    hold_near: bool = False

    def image_check(self) -> dict:
        """What the record keeps of the image check (fine_lut.image_check)."""
        return {"min_step": self.min_step, "ratio": self.ratio, "below_bins": self.below, "near": self.near,
                "hold_bins": None if self.hold_bins is None else [int(v) for v in self.hold_bins],
                "hold_near": bool(self.hold_near)}

    def bin(self, opening: float) -> int:
        return min(max(opening_bin(self.masks.edges, opening), 0), len(self.masks.edges) - 2)

    def union(self, first: int, last: int) -> np.ndarray:
        first, last = max(int(first), 0), min(int(last), len(self.masks.edges) - 2)
        return np.logical_or.reduce([self.masks.masks[index] for index in range(first, last + 1)])

    def steps(self, gray: np.ndarray, bins) -> np.ndarray:
        """Mean brightness step at the bare fingers' two outer edges for each bin of `bins` (bright scene outside,
        black finger inside; best within +-2 px), over the edge rows where the bin shows fingers."""
        from scipy.ndimage import maximum_filter1d, uniform_filter1d

        gray = np.asarray(gray, dtype=np.float32)
        rows = self.rows
        band = uniform_filter1d(gray[max(rows[0] - 1, 0): rows[-1] + 2], 3, axis=0)[rows - max(rows[0] - 1, 0)]
        side = 4
        c = np.cumsum(np.pad(band, ((0, 0), (side + 1, side + 1))), axis=1)
        x = np.arange(band.shape[1]) + side + 1
        before = (c[:, x - 1] - c[:, x - 1 - side]) / side
        after = (c[:, x + side] - c[:, x]) / side
        into = maximum_filter1d(before - after, 5, axis=1)     # bright -> dark going right (outer left edge)
        out = maximum_filter1d(after - before, 5, axis=1)      # dark -> bright going right (outer right edge)
        bins = np.asarray(list(bins), dtype=int)
        left, right = self.left[bins], self.right[bins]
        ok = (left >= 0) & (right >= 0)
        r = np.arange(len(rows))[None, :]
        total = np.where(ok, into[r, np.clip(left, 0, None)] + out[r, np.clip(right, 0, None)], 0.0).sum(axis=1)
        return total / np.maximum(ok.sum(axis=1), 1)

    def window_range(self, low: float, high: float, gray: np.ndarray | None, held: bool = False) -> tuple[int, int, str]:
        """(first bin, last bin, source) of a frame whose state openings span low..high; source "state", "image" or
        "unseen". The image check: when the bare fingers at some opening from `below` bins under `low` upward fit
        the picture's outer finger edges (step >= `min_step`) and the state's own openings fit less than `ratio` of
        that, the fingers are not where the state says (a held part stops them while the state goes on closing): a
        steady frame takes that opening instead, a moving frame adds it.

        `held`: the frame's openings leave the fitted (closed / open) bins, where a part may be held. There, a
        picture that shows no fingers (or no picture) adds the bins `hold_bins` around the state's ("unseen": wider
        rather than a cut finger), and with `hold_near` a steady frame whose state fits the picture also takes the
        picture's best bins (they lie within `below` bins under the state)."""
        first, last = self.bin(low), self.bin(high)
        top = len(self.masks.edges) - 2
        seen = None if gray is None else self.seen(gray, low)
        if seen is None:
            if held and self.hold_bins is not None:
                lo, hi = min(int(self.hold_bins[0]), 0), max(int(self.hold_bins[1]), 0)
                return max(first + lo, 0), min(last + hi, top), "unseen"
            return first, last, "state"
        steps, near_low, near_high = seen
        candidates = np.arange(max(first - self.below, 0), top + 1)
        own = steps[(candidates >= first - 1) & (candidates <= last + 1)]
        steady = high - low <= self.step
        if own.size and own.max() >= self.ratio * steps.max():
            if held and steady and self.hold_near:
                return min(first, near_low), max(last, min(near_high, last + self.below)), "state"
            return first, last, "state"
        if steady:
            return max(near_low - 1, 0), min(near_high + 1, top), "image"
        return max(min(first, near_low - 1), 0), min(max(last, near_high + 1), top), "image"

    def seen(self, gray: np.ndarray, low: float) -> tuple[np.ndarray, int, int] | None:
        """(steps of the bins from `below` under `low`'s bin upward, lowest and highest bin whose step reaches
        `near` of the best) of the picture, or None when no bin reaches `min_step` (no fingers to see).
        The +-2 px tolerance of `steps` makes neighbouring bins score alike; all of them are kept."""
        candidates = np.arange(max(self.bin(low) - self.below, 0), len(self.masks.edges) - 1)
        steps = self.steps(gray, candidates)
        if steps.max() < self.min_step:
            return None
        near = candidates[steps >= self.near * steps.max()]
        return steps, int(near.min()), int(near.max())


def fine_lut(render_fingers: Callable[[float], np.ndarray], *, dilate_px: int, step: float = FINE_STEP) -> FineLut:
    """Finger fit v4 lookup over the whole opening range: per `step`-wide bin the bare fingers rendered from half a
    step below to half a step above the bin (3 openings), grown by `dilate_px`; and per bin the outer edges of the
    fingers rendered at the bin's centre. Unlike the v2 bins there is no dark target: a held part is not the robot."""
    from scipy import ndimage

    count = int(round(1.0 / step))
    edges = np.append(np.round(np.arange(count) * step, 6), 1.0001)
    cache: dict[float, np.ndarray] = {}

    def drawn(opening: float) -> np.ndarray:
        key = round(float(opening), 6)
        if key not in cache:
            cache[key] = np.asarray(render_fingers(key), dtype=bool)
        return cache[key]

    masks: dict[int, np.ndarray] = {}
    first = drawn(0.5 * step)
    height = first.shape[0]
    rows = np.arange(int(EDGE_ROWS[0] * height), int(EDGE_ROWS[1] * height), max(1, int(round(EDGE_ROWS[2] * height))))
    left = np.full((count, len(rows)), -1, dtype=np.int32)
    right = np.full((count, len(rows)), -1, dtype=np.int32)
    for index in range(count):
        low, high = max(edges[index] - 0.5 * step, 0.0), min(edges[index] + 1.5 * step, 1.0)
        union = np.logical_or.reduce([drawn(o) for o in np.linspace(low, high, 3)])
        if dilate_px > 0:
            union = ndimage.binary_dilation(union, iterations=int(dilate_px))
        masks[index] = union
        centre = drawn(edges[index] + 0.5 * step)
        for j, y in enumerate(rows):
            xs = np.nonzero(centre[y])[0]
            if len(xs):
                left[index, j], right[index, j] = xs[0], xs[-1]
    lut = LutMasks(edges=edges, masks=masks, counts=[], source="render_fine", dilate_px=int(dilate_px))
    return FineLut(masks=lut, rows=rows, left=left, right=right)


def save_fine_lut(directory: Path, fine: FineLut) -> dict[str, str]:
    """binNN_mask.png + lut.json (`save_lut`) and edges.json (the outer-edge table); returns {name: sha256}."""
    import hashlib

    written = save_lut(directory, fine.masks)
    path = directory / "edges.json"
    path.write_text(json.dumps({"rows": [int(v) for v in fine.rows], "left": fine.left.tolist(), "right": fine.right.tolist()},
                               separators=(",", ":")), encoding="utf-8")
    written[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return written


def load_fine_lut(directory: Path, entry: dict | None = None) -> FineLut:
    """The fine lookup of `directory`; `entry` = the record's fine_lut entry, whose step and image_check the apply
    uses (a key missing from image_check means no hold_bins / no hold_near). Without an entry the module's constants
    (a lookup being made)."""
    info = json.loads((directory / "edges.json").read_text(encoding="utf-8"))
    fine = FineLut(masks=load_lut(directory), rows=np.asarray(info["rows"], dtype=int),
                   left=np.asarray(info["left"], dtype=np.int32), right=np.asarray(info["right"], dtype=np.int32))
    if entry is not None:
        check = entry["image_check"]
        hold = check.get("hold_bins")
        fine.step = float(entry["step"])
        fine.min_step, fine.ratio = float(check["min_step"]), float(check["ratio"])
        fine.below, fine.near = int(check["below_bins"]), float(check["near"])
        fine.hold_bins = None if hold is None else (int(hold[0]), int(hold[1]))
        fine.hold_near = bool(check.get("hold_near", False))
    return fine


REACH_BAND = 0.8   # finger reach: rows below this share of the height (a wrist view's fingers sit at the bottom)


def finger_reach(render: np.ndarray, target: np.ndarray, *, corridor_px: float) -> dict[str, list[float]] | None:
    """Per row of the bottom band where both show: how far the dark fingers of one episode (`target`) reach out of
    the bare rendered fingers ("short", 0 when the render covers them; capped at `corridor_px`, the distance
    within which dark pixels count as finger) and how far the render reaches out of them ("wide"), px at the mask's
    size. Dark components that do not touch the render (a part, a cable, the background) are left out. None when
    no row has both."""
    from scipy import ndimage

    render = np.asarray(render, dtype=bool)
    band = int(REACH_BAND * render.shape[0])
    near = ndimage.binary_dilation(render, iterations=max(1, int(round(corridor_px))))
    near[:band] = False
    labels, _ = ndimage.label(np.asarray(target, dtype=bool) & near, structure=np.ones((3, 3), dtype=bool))
    touching = np.unique(labels[render & (labels > 0)])
    fingers = np.isin(labels, touching[touching > 0])
    if not fingers.any():
        return None
    out_of_render = ndimage.distance_transform_edt(~render)
    out_of_fingers = ndimage.distance_transform_edt(~fingers)
    short, wide = [], []
    for y in range(band, render.shape[0]):
        if render[y].any() and fingers[y].any():
            short.append(float(out_of_render[y][fingers[y]].max()))
            wide.append(float(out_of_fingers[y][render[y]].max()))
    return {"short": short, "wide": wide} if short else None


def add_dark_targets(lut: LutMasks, targets: dict[int, np.ndarray], *, dilate_px: int) -> LutMasks:
    """The rendered lookup plus, per bin with a dark-finger target, the target's components that overlap that
    bin's rendered mask (as `lut` holds it, with its own margin), grown by `dilate_px`: where the gripper holds
    a part, the part and its cable stay dark beside the fingers (finger fit v2 does not fit the rendered fingers
    to them). A dark blob apart from the fingers (another held part, a cable, a shadow) is left out."""
    from scipy import ndimage

    masks = dict(lut.masks)
    for index, target in targets.items():
        if index in masks:
            labels, _ = ndimage.label(target, structure=np.ones((3, 3), dtype=bool))
            touching = np.unique(labels[masks[index] & (labels > 0)])
            target = np.isin(labels, touching)
            grown = ndimage.binary_dilation(target, iterations=int(dilate_px)) if dilate_px > 0 else target
            masks[index] = masks[index] | grown
    return LutMasks(edges=lut.edges.copy(), masks=masks, counts=list(lut.counts), sparse=list(lut.sparse),
                    std_max=lut.std_max, dark_max=lut.dark_max, source=lut.source, dilate_px=lut.dilate_px)


def window_mask(lut: LutMasks, low: float, high: float) -> np.ndarray:
    """Union of the lookup masks of every bin from the one of `low` to the one of `high`: the fingers of a
    frame whose opening changes fast lag or lead the state by a few frames."""
    first = min(max(opening_bin(lut.edges, low), 0), len(lut.edges) - 2)
    last = min(max(opening_bin(lut.edges, high), 0), len(lut.edges) - 2)
    masks = [lut.masks[index] for index in range(first, last + 1) if index in lut.masks]
    return np.logical_or.reduce(masks) if masks else lut(high)


def _hull_region(region: np.ndarray, dilate_px: int) -> np.ndarray:
    """Filled convex hull of `region`, dilated: where the fingers travel between two dense bins."""
    from scipy import ndimage

    ys, xs = np.nonzero(region)
    if len(xs) >= 3:
        from scipy.spatial import ConvexHull, QhullError

        points = np.stack([xs, ys], 1)
        try:
            hull = points[ConvexHull(points).vertices]
            canvas = Image.new("L", (region.shape[1], region.shape[0]), 0)
            ImageDraw.Draw(canvas).polygon([tuple(int(v) for v in p) for p in hull], fill=255)
            region = np.array(canvas) > 0
        except QhullError:
            pass
    return ndimage.binary_dilation(region, iterations=dilate_px)


def save_lut(directory: Path, lut: LutMasks) -> dict[str, str]:
    """Write lut.json and binNN_mask.png; returns {relative path: sha256}."""
    import hashlib

    directory.mkdir(parents=True, exist_ok=True)
    written: dict[str, str] = {}
    for index, mask in lut.masks.items():
        path = directory / f"bin{index:02d}_mask.png"
        Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(path, format="PNG")
        written[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    info = {
        "edges": [float(value) for value in lut.edges],
        "bins": lut.bins,
        "counts": lut.counts,
        "sparse": lut.sparse,
        "std_max": lut.std_max,
        "dark_max": lut.dark_max,
        "source": lut.source,
        "dilate_px": lut.dilate_px,
    }
    (directory / "lut.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
    written["lut.json"] = hashlib.sha256((directory / "lut.json").read_bytes()).hexdigest()
    return written


def load_lut(directory: Path) -> LutMasks:
    info = json.loads((directory / "lut.json").read_text(encoding="utf-8"))
    masks = {}
    for index in info["bins"]:
        with Image.open(directory / f"bin{index:02d}_mask.png") as image:
            masks[int(index)] = np.asarray(image.convert("L")) > 0
    return LutMasks(
        edges=np.asarray(info["edges"], dtype=float),
        masks=masks,
        counts=[int(value) for value in info.get("counts", [])],
        sparse=[int(value) for value in info.get("sparse", [])],
        std_max=float(info.get("std_max", 22.0)),
        dark_max=float(info.get("dark_max", 90.0)),
        source=str(info.get("source", "stats")),
        dilate_px=int(info.get("dilate_px", 0)),
    )
