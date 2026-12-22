"""Pure mask rules: keep/remove composition, candidate selection, coverage."""

from __future__ import annotations

import json
import math
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from datasetui.segmentation.contract import SegmentationSpec, OBJECT_SELECTION
from datasetui.segmentation.errors import SegmentationError, SegmentationGuidanceError


MASK_TARGETS = ("replace", "protect")


def apply_legacy_corrections(
    root: Path,
    spec: SegmentationSpec,
    count: int,
    width: int,
    height: int,
    *,
    include_object_corrections: bool = True,
    on_frame: Callable[[], None] | None = None,
) -> None:
    if spec.mode == "object_selection":
        return
    by_frame: dict[tuple[str, int], list[Any]] = {}
    for correction in spec.corrections:
        if correction.object_id is not None and not include_object_corrections:
            continue
        by_frame.setdefault((correction.target, correction.frame_index), []).append(
            correction
        )
    for target in MASK_TARGETS:
        directory = root / target
        if directory.is_symlink() or not directory.is_dir():
            raise SegmentationError("Segmentation engine omitted a mask directory")
        for frame_index in range(count):
            path = directory / f"{frame_index:06d}.png"
            mask = _mask_image(path, width, height)
            draw = ImageDraw.Draw(mask)
            for correction in by_frame.get((target, frame_index), []):
                radius = correction.radius * width
                fill = 255 if correction.operation == "add" else 0
                for point in correction.points:
                    x = point.x * (width - 1)
                    y = point.y * (height - 1)
                    draw.ellipse(
                        (x - radius, y - radius, x + radius, y + radius), fill=fill
                    )
            mask.save(path, format="PNG", compress_level=6)
            if on_frame is not None:
                on_frame()


def read_mask(
    root: Path, target: str, index: int, width: int, height: int
) -> np.ndarray:
    return _mask_array(root / target / f"{index:06d}.png", width, height)


def _mask_array(path: Path, width: int, height: int) -> np.ndarray:
    """The mask as booleans (pixel >= 128), checked like _mask_image: the same
    values as reading _mask_image back, without building that image."""
    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Segmentation engine omitted a frame mask")
    try:
        with Image.open(path) as image:
            image.load()
            if image.size != (width, height):
                raise SegmentationError(
                    "Segmentation mask dimensions do not match video"
                )
            return np.asarray(image.convert("L")) >= 128
    except OSError as exc:
        raise SegmentationError("Segmentation mask could not be read") from exc


def _mask_image(path: Path, width: int, height: int) -> Image.Image:
    return Image.fromarray(
        _mask_array(path, width, height).astype(np.uint8) * 255, mode="L"
    )


def each_frame(
    count: int,
    work: Callable[[int], Any],
    on_frame: Callable[[], None] | None = None,
    workers: int = 1,
) -> list[Any]:
    """[work(index) for index in range(count)], up to `workers` frames at once.

    PNG decoding, encoding and numpy release the GIL, so frames overlap on a
    thread pool. on_frame runs on this thread once per frame, in frame order.
    """
    if workers <= 1 or count <= 1:
        results = []
        for index in range(count):
            results.append(work(index))
            if on_frame is not None:
                on_frame()
        return results
    from concurrent.futures import ThreadPoolExecutor

    pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="mask-frames")
    try:
        results = []
        for result in pool.map(work, range(count)):
            results.append(result)
            if on_frame is not None:
                on_frame()
        return results
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def mask_inputs(spec: dict) -> dict:
    """The part of a spec that decides the SAM masks (not how they are chosen or rendered)."""
    inputs = {
        key: value
        for key, value in spec.items()
        if key
        not in {
            "render_mode",
            "background_base64",
            "background_sha256",
            "source_preview_id",
            "selected_candidate_ids",
            "edge_margin_px",
        }
    }
    if isinstance(inputs.get("prompts"), list):
        inputs["prompts"] = [
            {k: v for k, v in prompt.items() if k != "auto_select"} if isinstance(prompt, dict) else prompt
            for prompt in inputs["prompts"]
        ]
    return inputs


def apply_selection(
    root: Path,
    parsed,
    provenance: dict,
    count: int,
    width: int,
    height: int,
    *,
    on_frame: Callable[[], None] | None = None,
    workers: int = 1,
) -> bool:
    from datasetui.segmentation.errors import SegmentationError

    candidates = provenance.get("candidates", [])
    known = {item["candidate_id"] for item in candidates}
    selected = set(parsed.selected_candidate_ids)
    if not selected <= known:
        raise SegmentationError(
            "Selected candidates are not part of this immutable mask result"
        )
    pending: dict[int, list[dict]] = {}
    for item in candidates:
        if item.get("requires_selection"):
            pending.setdefault(item["object_id"], []).append(item)
    text_unselected = "candidates" in provenance and any(
        prompt.text and not prompt.selected_candidates for prompt in parsed.prompts
    )
    # One physical object per text group: a single proposal, or proposals that
    # never appear together (it left and SAM re-detected it), is chosen
    # automatically and flagged for review. Explicit choices always win. A
    # prompt with an auto_select policy never waits for a choice.
    policies = auto_select_policies(parsed.prompts)
    auto: set[str] = set()
    unresolved = False
    for object_id, items in pending.items():
        for item in items:
            item.pop("auto_selected", None)
            item.pop("auto_policy", None)
        if any(item["candidate_id"] in selected for item in items):
            continue
        policy = policies.get(object_id)
        if policy:
            for item in auto_select_tracks(items, policy, width * height):
                item["auto_selected"] = True
                item["auto_policy"] = policy
                auto.add(item["candidate_id"])
        elif _one_object_over_time(items):
            for item in items:
                item["auto_selected"] = True
                auto.add(item["candidate_id"])
        else:
            unresolved = True
    if selected:
        selection_required = False
    else:
        selection_required = unresolved or (text_unselected and not pending and not candidates)
    if any(
        item["candidate_id"] in selected and item["area_pixels"] <= 0
        for item in candidates
    ):
        raise SegmentationError(
            "The selected object has no visible pixels; correct the prompt"
        )
    # Unselected text proposals may be visualized, but cannot be approved/exported.
    active = [
        item
        for item in candidates
        if not item.get("requires_selection")
        or item["candidate_id"] in selected
        or item["candidate_id"] in auto
        or selection_required
    ]
    if candidates:
        for target in ("replace", "protect"):
            (root / target).mkdir(exist_ok=True)
            chosen = [item["candidate_id"] for item in active if item["target"] == target]

            def write(index: int, target: str = target, chosen: list[str] = chosen) -> None:
                mask = np.zeros((height, width), dtype=bool)
                for candidate_id in chosen:
                    path = root / "instances" / candidate_id / f"{index:06d}.png"
                    mask |= _mask_array(path, width, height)
                Image.fromarray(mask.astype(np.uint8) * 255).save(
                    root / target / f"{index:06d}.png"
                )

            each_frame(count, write, on_frame, workers)
    return selection_required


def object_masks(root: Path, parsed, provenance: dict, index: int, width: int, height: int) -> dict[int, np.ndarray]:
    """Each object's mask on one frame, from the candidates that take part.

    Objects still waiting for a candidate choice are left out: their mask is
    not decided yet. Run after apply_selection (it marks auto-selected ones).
    """
    selected = set(parsed.selected_candidate_ids)
    masks: dict[int, np.ndarray] = {}
    undecided = set()
    for item in provenance.get("candidates", []):
        object_id = item.get("object_id")
        if object_id is None:
            continue
        if item.get("requires_selection") and not (
            item["candidate_id"] in selected or item.get("auto_selected")
        ):
            undecided.add(object_id)
            continue
        path = root / "instances" / item["candidate_id"] / f"{index:06d}.png"
        mask = masks.setdefault(object_id, np.zeros((height, width), dtype=bool))
        mask |= _mask_array(path, width, height)
    return {key: value for key, value in masks.items() if key not in undecided}


def write_review_overlay(
    root: Path,
    parsed,
    provenance: dict,
    count: int,
    width: int,
    height: int,
    *,
    on_frame: Callable[[], None] | None = None,
    workers: int = 1,
) -> None:
    """Box and SAM score of every track in the result, per frame (overlay.json).

    Shown over the result videos while reviewing; never rendered into exports.
    Run after apply_selection. Scores come from the engine's scores.json.
    """
    selected = set(parsed.selected_candidate_ids)
    scores_path = root / "scores.json"
    scores = (
        json.loads(scores_path.read_text(encoding="utf-8")).get("candidates", {})
        if scores_path.is_file()
        else {}
    )
    tracks = []
    for item in provenance.get("candidates", []):
        if item.get("requires_selection") and not (
            item["candidate_id"] in selected or item.get("auto_selected")
        ):
            continue

        def box(index: int, candidate_id: str = item["candidate_id"]) -> list[float] | None:
            mask = _mask_array(root / "instances" / candidate_id / f"{index:06d}.png", width, height)
            if not mask.any():
                return None
            ys, xs = np.nonzero(mask)
            return [
                round(float(xs.min()) / width, 4),
                round(float(ys.min()) / height, 4),
                round(float(xs.max() - xs.min() + 1) / width, 4),
                round(float(ys.max() - ys.min() + 1) / height, 4),
            ]

        boxes = each_frame(count, box, on_frame, workers)
        row = scores.get(item["candidate_id"]) or [None] * count
        tracks.append({
            "candidate_id": item["candidate_id"],
            "object_id": item.get("object_id"),
            "target": item.get("target"),
            "anchored": bool(item.get("anchored")),
            "boxes": boxes,
            "scores": [row[index] if index < len(row) and boxes[index] else None for index in range(count)],
        })
    (root / "overlay.json").write_text(
        json.dumps({"frame_count": count, "tracks": tracks}, separators=(",", ":")),
        encoding="utf-8",
    )


AUTO_SELECT_MAX_FRACTION = 0.4   # a track that ever covers more of the frame has drifted off the object
AUTO_SELECT_MIN_FRAMES = 3       # a late track seen on fewer frames is detector noise


def auto_select_policies(prompts) -> dict[int, str]:
    """object_id -> auto_select policy of its text prompt (prompts without one are skipped)."""
    policies: dict[int, str] = {}
    for prompt in prompts:
        policy = getattr(prompt, "auto_select", None)
        if policy and getattr(prompt, "text", ""):
            object_id = getattr(prompt, "object_id", None)
            policies.setdefault(object_id if object_id is not None else 1, policy)
    return policies


def _visible_frames(item: dict) -> int:
    return sum(int(end) - int(start) + 1 for start, end in item.get("visible_ranges") or [])


def auto_select_tracks(items: list[dict], policy: str, frame_area: int) -> list[dict]:
    """Choose the tracks of one text object without a human.

    Plausible tracks are seen on at least AUTO_SELECT_MIN_FRAMES frames and never
    cover more than AUTO_SELECT_MAX_FRACTION of the frame (SAM drifting onto the
    table or the robot). "all" keeps every plausible track. "best" keeps the
    most confident detection on the prompt frame (else the longest plausible
    track) and adds tracks that never coexist with what was kept: the object
    left the view and was found again. Returns [] when nothing is plausible;
    the object then shows as missing in the coverage signals.
    """
    plausible = [
        item
        for item in items
        if _visible_frames(item) >= AUTO_SELECT_MIN_FRAMES
        and item.get("area_pixels", 0) <= AUTO_SELECT_MAX_FRACTION * frame_area
    ]
    if not plausible:
        return []
    if policy == "all":
        return plausible
    if policy != "best":
        raise ValueError(f"unknown auto_select policy {policy!r}")
    detected = [item for item in plausible if item.get("detection_score") is not None]
    seed = (
        max(detected, key=lambda item: (item["detection_score"], _visible_frames(item)))
        if detected
        else max(plausible, key=_visible_frames)
    )
    chosen = [seed]
    rest = [item for item in plausible if item is not seed]
    for item in sorted(rest, key=lambda item: int(item.get("first_visible_frame", item.get("frame_index", 0)))):
        if _one_object_over_time(chosen + [item]):
            chosen.append(item)
    return chosen


def _one_object_over_time(items: list[dict]) -> bool:
    """True when the proposals can only be one object seen at different times."""
    if len(items) == 1:
        return True
    frames: set[int] = set()
    for item in items:
        ranges = item.get("visible_ranges")
        if not ranges:
            return False
        for start, end in ranges:
            span = set(range(int(start), int(end) + 1))
            if frames & span:
                return False
            frames |= span
    return True


def selection_review_signals(provenance: dict) -> list[dict]:
    """Automatic choices are never silent: point review at where they start."""
    signals = []
    for item in provenance.get("candidates", []):
        if item.get("reentry") or (item.get("auto_selected") and item.get("late_track")):
            signals.append(
                {
                    "frame_index": int(item.get("first_visible_frame", item.get("frame_index", 0))),
                    "reason": "reentry",
                    "candidate_id": item["candidate_id"],
                }
            )
        elif item.get("auto_selected"):
            signals.append(
                {
                    "frame_index": int(item.get("frame_index", 0)),
                    "reason": "auto_selected",
                    "candidate_id": item["candidate_id"],
                }
            )
    return signals


def object_coverage(provenance: dict, selected_ids, frame_count: int) -> list[dict]:
    """Frames on which each kept/removed object is actually present.

    Only candidates that take part in the result count (explicitly chosen,
    auto-selected, or not subject to selection). Objects whose candidates
    predate per-frame visibility tracking are omitted rather than guessed.
    """
    selected = set(selected_ids or [])
    objects: dict[int, dict] = {}
    for item in provenance.get("candidates", []):
        if item.get("requires_selection") and not (
            item.get("auto_selected") or item["candidate_id"] in selected
        ):
            continue
        entry = objects.setdefault(
            int(item["object_id"]),
            {"target": item.get("target"), "frames": set(), "known": True},
        )
        ranges = item.get("visible_ranges")
        if ranges is None:
            entry["known"] = False
            continue
        for start, end in ranges:
            entry["frames"].update(range(int(start), int(end) + 1))
    result = []
    for object_id, entry in sorted(objects.items()):
        if not entry["known"]:
            continue
        missing: list[list[int]] = []
        for frame in range(frame_count):
            if frame in entry["frames"]:
                continue
            if missing and missing[-1][1] == frame - 1:
                missing[-1][1] = frame
            else:
                missing.append([frame, frame])
        result.append(
            {
                "object_id": object_id,
                "target": entry["target"],
                "visible_frames": len(entry["frames"]),
                "frame_count": frame_count,
                "missing_ranges": missing,
            }
        )
    return result


def coverage_signals(coverage: list[dict]) -> list[dict]:
    """One review signal per object that is missing on some frames."""
    return [
        {
            "frame_index": item["missing_ranges"][0][0],
            "reason": "object_gap",
            "object_id": item["object_id"],
            "missing_frames": item["frame_count"] - item["visible_frames"],
        }
        for item in coverage
        if item["missing_ranges"]
    ]


def apply_object_corrections(root: Path, parsed, provenance, count, width, height):
    """Rasterize exact keyframes BEFORE union so erasure never cuts another track."""
    from datasetui.segmentation.errors import SegmentationError

    if parsed.mode == "object_selection":
        return
    candidates = provenance.get("candidates", [])
    touched = set()
    for correction in parsed.corrections:
        if correction.object_id is None:
            continue
        matching = [
            item
            for item in candidates
            if item["object_id"] == correction.object_id
            and item["target"] == correction.target
        ]
        if not matching:
            if "candidates" in provenance:
                raise SegmentationError(
                    "The corrected object is absent from the tracked masks"
                )
            continue  # Legacy injected engines supply aggregate masks only.
        if len(matching) != 1:
            raise SegmentationError(
                "An object correction must resolve exactly one tracked candidate"
            )
        candidate = matching[0]
        directory = root / "instances" / candidate["candidate_id"]
        path = directory / f"{correction.frame_index:06d}.png"
        mask = _mask_image(path, width, height)
        draw_correction(mask, correction, width, height)
        mask.save(path)
        touched.add(candidate["candidate_id"])
    for candidate in candidates:
        if candidate["candidate_id"] not in touched:
            continue
        candidate["area_pixels"] = -1
        for index in range(count):
            mask = _mask_image(
                root / "instances" / candidate["candidate_id"] / f"{index:06d}.png",
                width,
                height,
            )
            area = int((np.asarray(mask) > 0).sum())
            if area > candidate["area_pixels"]:
                candidate["area_pixels"] = area
                candidate["frame_index"] = index
                mask.save(root / candidate["artifact_name"])


def draw_correction(mask, correction, width, height):
    draw = ImageDraw.Draw(mask)
    radius = correction.radius * width
    fill = 255 if correction.operation == "add" else 0
    for point in correction.points:
        x, y = point.x * (width - 1), point.y * (height - 1)
        draw.ellipse(
            (
                math.floor(x - radius),
                math.floor(y - radius),
                math.ceil(x + radius),
                math.ceil(y + radius),
            ),
            fill=fill,
        )


def apply_protected_regions(
    root: Path,
    parsed,
    count: int,
    width: int,
    height: int,
    *,
    on_frame: Callable[[], None] | None = None,
    workers: int = 1,
    skip_unchanged: bool = False,
) -> None:
    """Draw the manual protection regions into each frame's protect mask.

    ``skip_unchanged`` leaves frames that get no region as they are instead of
    reading and saving them again (the masks before this step are already
    0/255, so their pixels are the same either way).
    """
    from datasetui.segmentation.errors import SegmentationError

    for region in parsed.manual_regions:
        if region.frame_index is not None and region.frame_index >= count:
            raise SegmentationError("Manual protection frame is outside the episode")

    def protect(index: int) -> None:
        regions = [
            region
            for region in parsed.manual_regions
            if not (parsed.camera_mode == "wrist" and region.frame_index != index)
        ]
        if skip_unchanged and not regions:
            return
        path = root / "protect" / f"{index:06d}.png"
        mask = _mask_image(path, width, height)
        draw = ImageDraw.Draw(mask)
        for region in regions:
            if region.box:
                x, y, w, h = region.box
                draw.rectangle(
                    (
                        x * (width - 1),
                        y * (height - 1),
                        (x + w) * (width - 1),
                        (y + h) * (height - 1),
                    ),
                    fill=255,
                )
            else:
                draw.polygon(
                    [
                        (point.x * (width - 1), point.y * (height - 1))
                        for point in region.points
                    ],
                    fill=255,
                )
        mask.save(path)

    each_frame(count, protect, on_frame, workers)


def review_signals(
    root: Path,
    parsed,
    count: int,
    width: int,
    height: int,
    *,
    on_frame: Callable[[], None] | None = None,
    workers: int = 1,
) -> list[dict]:

    def measured(index: int) -> int:
        if parsed.mode == "object_selection":
            has_keep = has_keep_objects(parsed)
            mask = retained_mask(
                parsed.mode,
                read_mask(root, "protect", index, width, height),
                read_mask(root, "replace", index, width, height),
                has_keep=has_keep,
                margin_px=parsed.edge_margin_px,
            )
            # Removal-only reviews measure the removed region, not retained background.
            if not has_keep:
                mask = ~mask
        else:
            target = "protect" if parsed.mode == "protect_foreground" else "replace"
            mask = read_mask(root, target, index, width, height)
        return int(mask.sum())

    signals = []
    previous = None
    for index, area in enumerate(each_frame(count, measured, on_frame, workers)):
        if area == 0:
            signals.append({"frame_index": index, "reason": "empty_mask"})
        elif area == width * height:
            signals.append({"frame_index": index, "reason": "full_frame_mask"})
        elif previous is not None and abs(area - previous) > max(area, previous) * 0.5:
            signals.append({"frame_index": index, "reason": "abrupt_area_change"})
        previous = area
    return signals


def retained_mask(mode, protect, remove, *, has_keep=True, margin_px=0):
    if mode == OBJECT_SELECTION:
        keep = (protect if has_keep else np.ones_like(protect, dtype=bool)) & ~remove
    elif mode == "protect_foreground":
        keep = protect
    elif mode == "replace_background":
        keep = protect | ~remove
    else:
        raise ValueError("Unknown segmentation mode")
    if margin_px <= 0:
        return keep
    # Margins only claim pixels no object owns; where a keep margin meets a
    # remove margin, removal wins (the same precedence as the objects).
    owned = protect | remove
    grown_remove = grow_mask(remove, margin_px) & ~owned
    grown_keep = grow_mask(protect, margin_px) & ~owned & ~grown_remove
    return (keep | grown_keep) & ~grown_remove


def grow_mask(mask: np.ndarray, radius: int) -> np.ndarray:
    """Dilate a boolean mask by a disk of `radius` pixels (row-wise prefix sums)."""
    if radius <= 0 or not mask.any():
        return mask
    height, width = mask.shape
    counts = np.zeros((height, width + 1), dtype=np.int32)
    np.cumsum(mask, axis=1, out=counts[:, 1:])
    columns = np.arange(width)
    spans: dict[int, np.ndarray] = {}
    result = np.zeros_like(mask, dtype=bool)
    for dy in range(-min(radius, height - 1), min(radius, height - 1) + 1):
        reach = math.isqrt(radius * radius - dy * dy)
        if reach not in spans:
            low = np.clip(columns - reach, 0, width)
            high = np.clip(columns + reach + 1, 0, width)
            spans[reach] = (counts[:, high] - counts[:, low]) > 0
        span = spans[reach]
        if dy >= 0:
            result[dy:] |= span[: height - dy]
        else:
            result[:dy] |= span[-dy:]
    return result


def has_keep_objects(spec):
    prompts = spec.get("prompts", []) if isinstance(spec, dict) else spec.prompts
    return any(
        (p.get("target") if isinstance(p, dict) else p.target) == "protect"
        for p in prompts
    )


def brush_hints(correction, width, height):
    """Bounded deterministic coverage of stroke centerline and radius in pixels."""
    points = correction.points
    centers = [
        points[int(i)]
        for i in np.linspace(0, len(points) - 1, min(7, len(points)), dtype=int)
    ]
    offsets = [(0.0, 0.0)] + [
        (math.cos(i * math.pi / 4), math.sin(i * math.pi / 4)) for i in range(8)
    ]
    result = []
    seen = set()
    for center in centers:
        for dx, dy in offsets:
            x = round(min(1.0, max(0.0, center.x + dx * correction.radius)), 6)
            y = round(
                min(1.0, max(0.0, center.y + dy * correction.radius * width / height)),
                6,
            )
            if (x, y) not in seen:
                result.append(
                    {"x": x, "y": y, "label": int(correction.operation == "add")}
                )
                seen.add((x, y))
    return result


def missing_detections(parsed, provenance) -> list[dict]:
    """Objects SAM found on no frame. Reported for review, never fatal.

    A wrist camera often loses an object; the rest of the result still counts.
    """
    if parsed.mode != OBJECT_SELECTION:
        return []
    candidates = provenance.get("candidates", [])
    missing, seen = [], set()
    for prompt in parsed.prompts:
        key = (prompt.object_id, prompt.target)
        if key in seen:
            continue
        seen.add(key)
        if not any(
            c.get("target") == prompt.target
            and (prompt.object_id is None or c.get("object_id") == prompt.object_id)
            and c.get("area_pixels", 0) > 0
            for c in candidates
        ):
            missing.append(
                {
                    "object_id": prompt.object_id,
                    "target": prompt.target,
                    "frame_index": prompt.frame_index,
                }
            )
    return missing


# Below this IoU, SAM's own track disagreed with the confirmed mask on its frame.
ANCHOR_AGREEMENT = 0.8
# A chosen candidate whose place is less than this far inside the object's result
# on the prompt frame was not kept as chosen there.
CHOSEN_PRESENT_SHARE = 0.5


def _chosen_place_missing(member: dict) -> bool:
    """The object's result on the prompt frame covers under half of the chosen
    candidate's own mask (the sample's picture the member was found from).

    The place counts, not the member's own size: a member a hint refined may
    hold its siblings' pixels, and a member upstream no longer tracks at the
    end of an earlier pass ("removed") may still be in the result there. A
    record without the covered pixels is judged by the member's own area."""
    covered = member.get("prompt_frame_covered", member["prompt_frame_area"])
    return covered < CHOSEN_PRESENT_SHARE * member["reference_area"]


def chosen_missing_signals(provenance: dict) -> list[dict]:
    """One per object with a chosen candidate whose place the result does not
    hold on the prompt frame ("chosen_missing_at_prompt"). `candidate_ids`
    names the members found from those candidates as result candidates
    ("2-5"), in SAM id order."""
    signals = []
    for item in (provenance.get("chosen_confirmation") or {}).get("objects", []):
        missing = [
            f"{item['object_id']}-{sam_id}"
            for sam_id in sorted(
                int(member["sam_object_id"]) for member in item.get("members", []) if _chosen_place_missing(member)
            )
        ]
        if missing:
            signals.append(
                {
                    "frame_index": int(item["frame_index"]),
                    "reason": "chosen_missing_at_prompt",
                    "object_id": item["object_id"],
                    "candidate_ids": missing,
                }
            )
    return signals


def detection_signals(provenance: dict, missing: list[dict]) -> list[dict]:
    """Where SAM could not do what was asked; the job continued without it."""
    signals = [
        {
            "frame_index": int(item["frame_index"]),
            "reason": "candidate_fallback",
            "object_id": item["object_id"],
        }
        for item in provenance.get("candidate_fallbacks", [])
    ]
    signals += chosen_missing_signals(provenance)
    signals += [
        {
            "frame_index": int(item["frame_index"]),
            "reason": "anchor_mismatch",
            "object_id": item["object_id"],
            "iou": item["iou"],
        }
        for item in provenance.get("anchor_checks", [])
        if item["iou"] < ANCHOR_AGREEMENT
    ]
    signals += [
        {
            "frame_index": int(item["frame_index"]),
            "reason": "object_not_found",
            "object_id": item["object_id"],
        }
        for item in missing
    ]
    return signals
