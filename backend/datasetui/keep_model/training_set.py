"""Approved previews -> a YOLO segmentation training set.

What a preview keeps is the mask its export composes: ``retained_mask`` of the
preview's own ``protect``/``replace`` frame masks, mode, keep objects and edge
margin (segmentation.preview._render_preview), so the model learns the pixels
the user approved. Frames come from the preview's ``original.mp4`` (the episode
clip SAM saw): evenly spaced over the episode, plus every frame of its last
``tail_seconds`` (the arm returns home fast there and objects cross the wrist
views; evenly spaced frames alone left those few frames under-trained).

Labels are one class (0, "keep"). A hole inside a kept region is joined into
its outline through a zero-width cut, so it rasterizes open (YOLO polygons have
no hole syntax). With ``one_instance`` every piece of a frame is joined into one
polygon through zero-width bridges: separate pieces become separate instances,
and a small one scored around the confidence threshold flickers in and out.
``label_iou`` (rasterized labels vs. the mask) records what the polygons lose.

Three kinds of frames are left out, and counted in the summary:
- frames kept almost entirely (``max_keep_share``): a set with many of them
  drives the mask prototypes up until training diverges;
- frames inside a span where the approved mask itself breaks for a moment
  (``label_check``): SAM tracking drops an object for a few frames or until the
  episode ends, and a model trained on those frames learns the gap.

Episodes, not frames, are split: every camera and frame of an episode goes to
the same side, so near-identical neighbouring frames never leak from train into
validation. With fewer than three episodes there is nothing to hold out; every
fifth sampled frame is validation then, and the summary says so.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.keep_model.errors import KeepModelError

CLASS_NAMES = {0: "keep"}
# Contours smaller than this (pixels) are dropped as mask noise.
MIN_POLYGON_AREA_PX = 16.0
# approxPolyDP tolerance in pixels: well below one pixel of error at imgsz 640.
POLYGON_EPSILON_PX = 1.0
FRAME_SPLIT_EVERY = 5
JPEG_QUALITY = 95
DEFAULT_FPS = 30.0
# Label check (suspect_spans): the approved mask "jumps" when its kept area is
# under JUMP_RATIO of the neighbouring frame's and either covers at least
# JUMP_MIN_SHARE of the frame; it is "back" within RECOVER of the area before.
JUMP_RATIO = 0.8
JUMP_MIN_SHARE = 0.01
RECOVER = 0.9
# A jump and the way back at most this far apart bound a break.
BREAK_SECONDS = 2.0
# Frames left out before an object that is picked up late; closer spans are merged.
LATE_SECONDS = 0.5


@dataclass(frozen=True, slots=True)
class PreviewSource:
    """One approved preview to read: its folder and where it came from."""

    preview_id: str
    root: Path
    dataset_id: str
    episode_index: int
    video_key: str

    @property
    def episode(self) -> tuple[str, int]:
        return (self.dataset_id, self.episode_index)


def sample_indices(frame_count: int, count: int, tail_frames: int = 0) -> list[int]:
    """``count`` evenly spaced frame indices (all frames when there are fewer),
    plus every one of the last ``tail_frames`` frames."""
    if frame_count <= 0:
        return []
    if frame_count <= count:
        return list(range(frame_count))
    frames = {int(round(value)) for value in np.linspace(0, frame_count - 1, count)}
    frames.update(range(max(0, frame_count - max(0, tail_frames)), frame_count))
    return sorted(frames)


def suspect_spans(
    areas: Sequence[int], frame_pixels: int, *, break_frames: int, tail_frames: int, late_frames: int
) -> list[list[int]]:
    """[first, last] frame spans where an approved mask breaks for a moment.

    ``areas[i]`` is the kept pixel count of frame i. The mask "jumps" at a frame
    whose kept area is under JUMP_RATIO of the previous frame's or the reverse
    (a tracked object lost or picked up between two frames; motion changes the
    area slowly). After a jump:
    - the area is back within RECOVER of what it was inside ``break_frames``:
      the frames in between are a break (an object dropped for a moment, or a
      region added for a moment);
    - a fall within the last ``tail_frames`` frames that never comes back lasts
      to the end;
    - a rise that stays: the object was picked up late, so the ``late_frames``
      frames before it are left out;
    - a fall that stays, away from the end, is a real change.
    Spans closer than ``late_frames`` are merged (a mask that toggles every
    other frame is one span).
    """
    count = len(areas)
    floor = JUMP_MIN_SHARE * frame_pixels
    spans: list[list[int]] = []
    index = 1
    while index < count:
        before, now = areas[index - 1], areas[index]
        if max(before, now) < floor or min(before, now) >= JUMP_RATIO * max(before, now):
            index += 1
            continue
        rise = now > before
        back = next(
            (
                later
                for later in range(index + 1, min(count, index + break_frames + 1))
                if (areas[later] <= before / RECOVER if rise else areas[later] >= before * RECOVER)
            ),
            None,
        )
        if back is not None:
            spans.append([index, back - 1])
            index = back + 1
            continue
        if rise:
            spans.append([max(0, index - late_frames), index - 1])
        elif count - index <= tail_frames:
            spans.append([index, count - 1])
            break
        index += 1
    merged: list[list[int]] = []
    for first, last in sorted(spans):
        if merged and first - merged[-1][1] <= late_frames:
            merged[-1][1] = max(merged[-1][1], last)
        else:
            merged.append([first, last])
    return merged


def split_episodes(episodes: Iterable[tuple[str, int]]) -> tuple[set[tuple[str, int]], str]:
    """(validation episodes, split policy). One in five episodes, at least one,
    once there are three; otherwise frames are split instead (empty set)."""
    ordered = sorted(set(episodes))
    if len(ordered) < 3:
        return set(), "frames"
    count = max(1, round(len(ordered) * 0.2))
    # Spread over the selection (not just the last episodes), deterministically.
    picks = {ordered[int(i)] for i in np.linspace(len(ordered) - 1, 0, count, dtype=int)}
    return picks, "episodes"


def keep_mask_for_frame(root: Path, manifest: dict[str, Any], frame_index: int) -> np.ndarray:
    """The pixels the preview keeps on one frame, as its export composes them."""
    from datasetui.segmentation.selection import has_keep_objects, read_mask, retained_mask

    spec = manifest.get("spec") or {}
    width, height = int(manifest["width"]), int(manifest["height"])
    protect = read_mask(root, "protect", frame_index, width, height)
    replace = read_mask(root, "replace", frame_index, width, height)
    return retained_mask(
        spec.get("mode", "object_selection"),
        protect,
        replace,
        has_keep=has_keep_objects(spec),
        margin_px=int(spec.get("edge_margin_px") or 0),
    )


def _join(outline: np.ndarray, other: np.ndarray) -> np.ndarray:
    """Splice ``other`` into ``outline`` through their closest point pair (a zero-width cut)."""
    distance = ((outline[:, None, :] - other[None, :, :]) ** 2).sum(-1)
    i, j = np.unravel_index(distance.argmin(), distance.shape)
    return np.concatenate([outline[: i + 1], other[j:], other[: j + 1], outline[i:]])


def join_polygons(polygons: Sequence[np.ndarray]) -> list[np.ndarray]:
    """Every polygon as one, largest first, each joined through a zero-width bridge."""
    import cv2

    if len(polygons) < 2:
        return list(polygons)
    ordered = sorted(polygons, key=lambda polygon: -abs(cv2.contourArea(polygon.astype(np.float32))))
    joined = ordered[0]
    for polygon in ordered[1:]:
        joined = _join(joined, polygon)
    return [joined]


def mask_to_polygons(
    mask: np.ndarray,
    *,
    min_area_px: float = MIN_POLYGON_AREA_PX,
    epsilon_px: float = POLYGON_EPSILON_PX,
    one_instance: bool = False,
) -> list[np.ndarray]:
    """A boolean mask as (N, 2) float pixel polygons: one per kept piece, its
    holes joined in through zero-width cuts; one for the frame with ``one_instance``."""
    import cv2

    if not mask.any():
        return []
    contours, hierarchy = cv2.findContours(
        np.ascontiguousarray(mask, dtype=np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE
    )

    def simplified(index: int) -> np.ndarray | None:
        if cv2.contourArea(contours[index]) < min_area_px:
            return None
        points = cv2.approxPolyDP(contours[index], epsilon_px, True).reshape(-1, 2)
        return points.astype(np.float64) if len(points) >= 3 else None

    polygons = []
    for index, links in enumerate(hierarchy[0]):
        if links[3] != -1:      # a hole: joined into its parent below
            continue
        polygon = simplified(index)
        if polygon is None:
            continue
        child = links[2]
        while child != -1:
            hole = simplified(child)
            if hole is not None:
                polygon = _join(polygon, hole)
            child = hierarchy[0][child][0]
        polygons.append(polygon)
    return join_polygons(polygons) if one_instance else polygons


def rasterize(polygons: Sequence[np.ndarray], width: int, height: int) -> np.ndarray:
    import cv2

    canvas = np.zeros((height, width), dtype=np.uint8)
    if polygons:
        cv2.fillPoly(canvas, [np.round(p).astype(np.int32) for p in polygons], 1)
    return canvas.astype(bool)


def label_lines(polygons: Sequence[np.ndarray], width: int, height: int) -> list[str]:
    """YOLO-seg label lines: class 0 and the polygon normalized to [0, 1]."""
    lines = []
    for polygon in polygons:
        normalized = np.column_stack(
            (np.clip(polygon[:, 0] / width, 0, 1), np.clip(polygon[:, 1] / height, 0, 1))
        )
        lines.append("0 " + " ".join(f"{value:.6f}" for value in normalized.reshape(-1)))
    return lines


def _iou(first: np.ndarray, second: np.ndarray) -> float:
    union = np.logical_or(first, second).sum()
    if union == 0:
        return 1.0
    return float(np.logical_and(first, second).sum() / union)


def _read_manifest(root: Path) -> dict[str, Any]:
    path = root / "manifest.json"
    if root.is_symlink() or path.is_symlink() or not path.is_file():
        raise KeepModelError("미리보기 기록을 찾을 수 없습니다. 다시 생성하세요.")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    for key in ("frame_count", "width", "height"):
        if not isinstance(manifest.get(key), int) or manifest[key] < 1:
            raise KeepModelError("미리보기 기록이 올바르지 않습니다. 다시 생성하세요.")
    return manifest


def _frames(path: Path, indices: Sequence[int]) -> Iterable[tuple[int, np.ndarray]]:
    from datasetui.segmentation.media import iter_video_arrays

    wanted = set(indices)
    last = max(indices) if indices else -1
    for index, frame in enumerate(iter_video_arrays(path)):
        if index > last:
            break
        if index in wanted:
            yield index, frame


def _check_labels(
    preview: PreviewSource, manifest: dict[str, Any], fps: float, *, tail_seconds: float, advance: Callable[[], None]
) -> list[list[int]]:
    """Read every approved frame mask of one preview and return its suspect spans."""
    areas: list[int] = []
    for frame_index in range(int(manifest["frame_count"])):
        areas.append(int(keep_mask_for_frame(preview.root, manifest, frame_index).sum()))
        advance()
    return suspect_spans(
        areas,
        int(manifest["width"]) * int(manifest["height"]),
        break_frames=round(BREAK_SECONDS * fps),
        tail_frames=round(max(tail_seconds, BREAK_SECONDS) * fps),
        late_frames=round(LATE_SECONDS * fps),
    )


def build_training_set(
    previews: Sequence[PreviewSource],
    destination: Path,
    *,
    frames_per_video: int,
    tail_seconds: float = 0.0,
    one_instance: bool = False,
    max_keep_share: float = 1.0,
    label_check: bool = False,
    check_lease: Callable[[], None] = lambda: None,
    on_frame: Callable[[int, int], None] | None = None,
    frame_reader: Callable[[Path, Sequence[int]], Iterable[tuple[int, np.ndarray]]] = _frames,
) -> dict[str, Any]:
    """Write images/{train,val}, labels/{train,val} and data.yaml; return a summary."""
    if not previews:
        raise KeepModelError("학습에 쓸 승인된 영상이 없습니다.")
    validation, policy = split_episodes(preview.episode for preview in previews)
    for split in ("train", "val"):
        (destination / "images" / split).mkdir(parents=True, exist_ok=True)
        (destination / "labels" / split).mkdir(parents=True, exist_ok=True)

    planned = []
    for preview in previews:
        manifest = _read_manifest(preview.root)
        source = preview.root / "original.mp4"
        if source.is_symlink() or not source.is_file():
            raise KeepModelError("미리보기 원본 영상을 찾을 수 없습니다. 다시 생성하세요.")
        fps = float(manifest.get("fps") or DEFAULT_FPS)
        tail = round(tail_seconds * fps)
        planned.append((preview, manifest, fps, sample_indices(manifest["frame_count"], frames_per_video, tail)))
    total = sum(len(indices) for *_, indices in planned)
    if label_check:
        total += sum(int(manifest["frame_count"]) for _, manifest, _, _ in planned)

    done = 0

    def advance() -> None:
        nonlocal done
        done += 1
        if done % 32 == 0:
            check_lease()
        if on_frame is not None:
            on_frame(done, total)

    counts = {"train": 0, "val": 0}
    empty_frames = 0
    full_frames = 0
    suspect_frames = 0
    polygons_written = 0
    ious: list[float] = []
    videos = []
    for preview, manifest, fps, indices in planned:
        width, height = int(manifest["width"]), int(manifest["height"])
        spans: list[list[int]] = []
        if label_check:
            spans = _check_labels(preview, manifest, fps, tail_seconds=tail_seconds, advance=advance)
        suspect = {frame for first, last in spans for frame in range(first, last + 1)}
        stem_base = hashlib.sha256(preview.preview_id.encode()).hexdigest()[:12]
        seen = 0
        video_split = {"train": 0, "val": 0}
        skipped = {"suspect": 0, "full": 0}
        position = {index: number for number, index in enumerate(indices)}
        for frame_index, frame in frame_reader(preview.root / "original.mp4", indices):
            check_lease()
            if frame.shape[:2] != (height, width):
                raise KeepModelError("미리보기 영상 크기가 기록과 다릅니다. 다시 생성하세요.")
            seen += 1
            advance()
            if frame_index in suspect:
                skipped["suspect"] += 1
                continue
            keep = keep_mask_for_frame(preview.root, manifest, frame_index)
            if keep.mean() > max_keep_share:
                skipped["full"] += 1
                continue
            if policy == "episodes":
                split = "val" if preview.episode in validation else "train"
            else:
                split = "val" if position[frame_index] % FRAME_SPLIT_EVERY == FRAME_SPLIT_EVERY - 1 else "train"
            polygons = mask_to_polygons(keep, one_instance=one_instance)
            if keep.any():
                ious.append(_iou(rasterize(polygons, width, height), keep))
            else:
                empty_frames += 1
            stem = f"{stem_base}-{frame_index:06d}"
            Image.fromarray(frame).save(
                destination / "images" / split / f"{stem}.jpg", format="JPEG", quality=JPEG_QUALITY
            )
            (destination / "labels" / split / f"{stem}.txt").write_text(
                "\n".join(label_lines(polygons, width, height)) + ("\n" if polygons else ""),
                encoding="utf-8",
            )
            polygons_written += len(polygons)
            counts[split] += 1
            video_split[split] += 1
        if seen != len(indices):
            raise KeepModelError("미리보기 영상에서 프레임을 모두 읽지 못했습니다. 다시 생성하세요.")
        full_frames += skipped["full"]
        suspect_frames += skipped["suspect"]
        videos.append(
            {
                "preview_id": preview.preview_id,
                "dataset_id": preview.dataset_id,
                "episode_index": preview.episode_index,
                "video_key": preview.video_key,
                "frames": video_split["train"] + video_split["val"],
                "train_frames": video_split["train"],
                "val_frames": video_split["val"],
                "skipped_full_frames": skipped["full"],
                "skipped_suspect_frames": skipped["suspect"],
                # Frame spans where the approved mask breaks for a moment (label check).
                "suspect_spans": spans,
            }
        )
    if counts["train"] == 0 or counts["val"] == 0:
        raise KeepModelError("학습·검증 프레임이 모두 필요합니다. 승인된 영상이나 프레임 수를 늘리세요.")
    (destination / "data.yaml").write_text(
        "\n".join(
            [
                f"path: {json.dumps(str(destination))}",
                "train: images/train",
                "val: images/val",
                "names:",
                *(f"  {index}: {name}" for index, name in CLASS_NAMES.items()),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    return {
        "split_policy": policy,
        "validation_episodes": [
            {"dataset_id": dataset_id, "episode_index": episode_index}
            for dataset_id, episode_index in sorted(validation)
        ],
        "episodes": len({preview.episode for preview in previews}),
        "videos": videos,
        "train_frames": counts["train"],
        "val_frames": counts["val"],
        "empty_frames": empty_frames,
        "polygons": polygons_written,
        "one_instance": one_instance,
        "tail_seconds": tail_seconds,
        # Frames left out: kept almost entirely, and inside a break of the approved mask.
        "skipped_full_frames": full_frames,
        "skipped_suspect_frames": suspect_frames,
        "label_check": label_check,
        "suspect_videos": sum(1 for video in videos if video["suspect_spans"]),
        # How closely the polygon labels reproduce the approved masks (sub-pixel
        # detail and specks are lost); 1.0 = identical.
        "label_iou_mean": round(float(np.mean(ious)), 4) if ious else None,
        "label_iou_min": round(float(np.min(ious)), 4) if ious else None,
    }
