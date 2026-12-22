"""Which part of the rendered torso the head camera really sees.

The head camera rides on the head, so the torso (chest, neck) sits at a fixed
place in its image for one torso/head pose. Its rendered position is very
sensitive to that pose: a 3 cm error of the fitted mount height, or a head
pitch a few degrees off the dataset setting, moves the chest edge from the last
4 rows of a 640x480 frame to the lower fifth. The head fit only constrains the
camera against the far-away arms, and the dataset does not record the torso and
head joints, so a chest that the camera does not see can be rendered over the
floor.

The calibration therefore checks the rendered torso against SAM 3 on frames
sampled across the dataset's episodes: a rendered torso pixel is kept when SAM 3
marks it as robot in at least half of the sampled frames where no rendered arm
covers it. The rest of the rendered torso becomes one static "hidden" mask in the
head image (the camera is rigid to the torso); the head fusion drops the
rendered torso there.

Numpy and scipy only.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from datasetui.robot_body.fuse import components, dilate
from datasetui.robot_body.profiles import LABEL_BODY

BODY_PROMPTS = ("robotic arm", "robot")
BODY_MIN_SCORE = 0.3
BODY_KEEP_SHARE = 0.5          # supported in at least this share of the frames that see the pixel
BODY_TOLERANCE_PX = 6.0        # SAM 3 instance edges this close count as support, at 480x640
BODY_MIN_AREA_PX = 150.0       # kept torso specks smaller than this are dropped, at 480x640
EPISODE_VISIBLE_SHARE = 0.5    # an episode "sees" the torso when this share of its rendered torso is supported


def support_mask(result, *, min_score: float = BODY_MIN_SCORE) -> np.ndarray:
    """Union of the SAM 3 instances of one detection result scoring at least `min_score`."""
    label = np.asarray(result.label)
    mask = np.zeros(label.shape, dtype=bool)
    for detection in result.detections:
        if detection.score >= min_score:
            mask |= label == detection.k
    return mask


@dataclass
class BodyEvidence:
    """Per-pixel counts over the sampled head frames."""

    width: int
    height: int
    tolerance_px: float = BODY_TOLERANCE_PX
    rendered: np.ndarray = field(init=False)     # torso rendered (not behind an arm) in any sampled frame
    seen: np.ndarray = field(init=False)         # frames where the pixel is rendered torso, not covered by an arm
    supported: np.ndarray = field(init=False)    # ... of those, frames where SAM 3 marks it as robot
    episodes: dict[int, list[int]] = field(init=False)   # episode -> [supported px, seen px]
    frames: int = field(init=False, default=0)

    def __post_init__(self) -> None:
        shape = (self.height, self.width)
        self.rendered = np.zeros(shape, dtype=bool)
        self.seen = np.zeros(shape, dtype=np.int32)
        self.supported = np.zeros(shape, dtype=np.int32)
        self.episodes = {}

    def add(self, episode: int, label: np.ndarray, support: np.ndarray) -> None:
        """label: rendered label of the frame (arms drawn over the torso); support: SAM 3 robot pixels."""
        body = np.asarray(label) == LABEL_BODY
        self.rendered |= body
        hit = body & dilate(np.asarray(support, dtype=bool), self.tolerance_px)
        self.seen += body
        self.supported += hit
        counts = self.episodes.setdefault(int(episode), [0, 0])
        counts[0] += int(hit.sum())
        counts[1] += int(body.sum())
        self.frames += 1

    def visible(self, *, keep_share: float = BODY_KEEP_SHARE, min_area_px: float = BODY_MIN_AREA_PX) -> np.ndarray:
        """The rendered torso pixels SAM 3 confirms (specks dropped)."""
        share = np.divide(self.supported, self.seen, out=np.zeros(self.seen.shape, dtype=float), where=self.seen > 0)
        keep = self.rendered & (share >= keep_share)
        if min_area_px > 0 and keep.any():
            labels, count = components(keep)
            areas = np.bincount(labels.ravel(), minlength=count + 1)
            small = np.flatnonzero(areas < min_area_px)
            small = small[small > 0]
            if small.size:
                keep &= ~np.isin(labels, small)
        return keep

    def hidden(self, keep: np.ndarray) -> np.ndarray:
        """Rendered torso pixels the camera does not see: the head fusion drops the render there.
        Torso pixels that no sampled frame rendered stay outside it, so the render keeps them."""
        return self.rendered & ~keep

    def summary(self, keep: np.ndarray) -> dict:
        rendered = int(self.rendered.sum())
        episodes = {
            str(index): round(supported / seen, 4) if seen else None
            for index, (supported, seen) in sorted(self.episodes.items())
        }
        shares = [value for value in episodes.values() if value is not None]
        sees = [value >= EPISODE_VISIBLE_SHARE for value in shares]
        return {
            "frames": self.frames,
            "rendered_px": rendered,
            "kept_px": int(keep.sum()),
            "kept_share": round(int(keep.sum()) / rendered, 4) if rendered else 1.0,
            "episode_support": episodes,
            # some sampled episodes see the torso and others do not: the head (or torso)
            # pose probably changed between recording sessions
            "consistent": all(sees) or not any(sees),
        }
