"""An episode apply starts an object from the mask its frame sample shows.

Objects chosen as text + candidates on one frame (with or without the user's
points or Box on that prompt) are otherwise re-identified inside the episode,
and there a refining point can act differently than in the one-frame sample
(the sample shows a small part, the episode keeps the whole piece).
With DATASETUI_SEGMENTATION_START_FROM_SAMPLE on, the apply computes the
sample's mask of such an object on its frame with the sample's own functions
(sample.py) and gives it to the engine as an anchor held in memory, the way the
web confirms a mask (`anchorObject`). Nothing is written under
segmentation-anchors/ and the saved spec is unchanged.

No torch or SAM import here: the engine is called through `segment_frame`.
"""

from __future__ import annotations

import shutil
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

POLICY = "sample-start-v1"
OFF = "off"
# An object starts from its start mask only when the hints on that frame made
# it something else than the candidates the user chose: IoU of the two below
# this value. At or above it re-identification already follows the same object,
# and a start mask can cost coverage (visible frames 567 -> 350 at IoU 1.00,
# 336 -> 320 at 0.78), while objects below it gain (376 -> 520 at IoU 0.23; at
# 0.01 the right object is followed at all).
SAME_AS_CHOSEN_IOU = 0.5


def start_policy(settings, engine=None) -> str:
    """The start policy an apply with this engine follows (None = the default SAM engine)."""
    from datasetui.segmentation.engine import Sam3Engine

    on = getattr(settings, "segmentation_start_from_sample", False)
    return POLICY if on and (engine is None or isinstance(engine, Sam3Engine)) else OFF


def eligibility(parsed) -> list[dict[str, Any]]:
    """Per object id (prompt order): whether it starts from its sample mask, on which frame, and why.

    Eligible: a SAM object without a confirmed mask whose prompt with chosen
    candidates (the earliest, if several) is on frame F, with text on F. Not
    eligible (unchanged): robot body / keep-model objects, confirmed masks,
    fixed regions, member-specific hints, objects without text or without a
    choice. An object with chosen candidates was validated for this episode and
    camera by create_preview, so other episodes of a batch (whose choices are
    removed) never qualify.
    """
    objects: dict[int, list] = {}
    for prompt in parsed.prompts:
        if prompt.object_id is not None:
            objects.setdefault(prompt.object_id, []).append(prompt)
    member_brushes = {
        c.object_id for c in parsed.corrections if c.member_candidate_id and c.object_id is not None
    }
    result = []
    for object_id, prompts in objects.items():
        chosen = sorted((p for p in prompts if p.selected_candidates), key=lambda p: p.frame_index)
        frame = chosen[0].frame_index if chosen else None
        if any(p.is_engine for p in prompts):
            reason = prompts[0].source
        elif any(p.anchor_sha256 for p in prompts):
            reason = "manual_anchor"
        elif any(p.tracking == "fixed" for p in prompts):
            reason = "fixed"
        elif any(p.member_candidate_id for p in prompts) or object_id in member_brushes:
            reason = "member_prompts"
        elif not any(p.text for p in prompts):
            reason = "no_text"
        elif not chosen:
            reason = "no_selection"
        elif len({p.frame_index for p in chosen}) > 1:
            # current_frame_only drops such an object from a one-frame sample.
            reason = "selections_on_several_frames"
        elif not any(p.text for p in prompts if p.frame_index == frame):
            reason = "no_text_on_start_frame"
        else:
            reason = None
        result.append(
            {
                "object_id": object_id,
                "eligible": reason is None,
                "frame_index": frame if reason is None else None,
                "reason": reason or "text_and_chosen_candidates",
            }
        )
    return result


def reuse_compatible(source_record: dict[str, Any] | None, policy: str, parsed) -> bool:
    """Whether a preview whose start masks are `source_record` may lend its masks to `parsed` under `policy`.

    True when both policies give the same masks for this spec: no prompts (SAM
    never ran), the same policy, a source made "off" (or without a record) for
    a spec without an eligible object, or a source made with start masks where
    no object was anchored.
    """
    if not parsed.prompts:
        return True
    record = source_record if isinstance(source_record, dict) else {}
    source = record.get("policy", OFF)
    if source == policy:
        return True
    if policy == POLICY and source == OFF:
        return not any(item["eligible"] for item in eligibility(parsed))
    if policy == OFF and source == POLICY:
        return not any(
            isinstance(item, dict) and item.get("status") == "anchored" for item in record.get("objects") or []
        )
    return False


def fresh_spec(parsed):
    """`parsed` as a new segmentation instead of a re-render of its source preview.

    Spec-level choices of eligible objects name episode candidates of the source
    run, which a start mask replaces; they are dropped (the object is chosen
    again if it still needs a choice). Other choices stay.
    """
    eligible = {str(item["object_id"]) for item in eligibility(parsed) if item["eligible"]}
    return parsed.model_copy(
        update={
            "source_preview_id": None,
            "selected_candidate_ids": [
                item for item in parsed.selected_candidate_ids if item.split("-", 1)[0] not in eligible
            ],
        }
    )


def start_frames(parsed) -> dict[int, list[int]]:
    """{frame F: [object ids starting there]} of the eligible objects."""
    frames: dict[int, list[int]] = {}
    for item in eligibility(parsed):
        if item["eligible"]:
            frames.setdefault(item["frame_index"], []).append(item["object_id"])
    return dict(sorted(frames.items()))


def attach_start_anchors(payload: list[dict[str, Any]], anchors: dict[int, tuple[int, str]]) -> list[dict[str, Any]]:
    """Engine prompts with each object's start mask attached as the web's anchorObject does.

    `anchors` = {object_id: (frame F, digest)}. On every item of the object the
    chosen candidates and member hint are dropped and the digest goes on its text
    prompt on F. Its other items on F (points, Box or brush of that frame) are
    left out: the start mask already holds their effect, and giving them again
    after the episode grounding could turn the object into something else.
    Items on other frames stay and act as corrections. Other objects are
    untouched.
    """
    attached: set[int] = set()
    result = []
    for item in payload:
        object_id = item.get("object_id")
        if object_id not in anchors:
            result.append(item)
            continue
        frame, digest = anchors[object_id]
        item = dict(item)
        if "selected_candidates" in item:
            item["selected_candidates"] = []
        if "member_candidate_id" in item:
            item["member_candidate_id"] = None
        if item.get("frame_index") == frame:
            if object_id in attached or not item.get("text"):
                continue
            item["anchor_sha256"] = digest
            attached.add(object_id)
        result.append(item)
    return result


def chosen_union(settings, parsed, object_id: int, frame_index: int, shape) -> np.ndarray | None:
    """The union of the candidates chosen for `object_id` on `frame_index` (their own masks), or None.

    The same reference masks the engine re-identifies the choice with
    (`_load_candidate_masks`: the sample's grounding or candidate picture).
    """
    from datasetui.segmentation.engine import _load_candidate_masks

    prompts = [
        prompt
        for prompt in parsed.prompts
        if prompt.object_id == object_id and prompt.frame_index == frame_index and prompt.selected_candidates
    ]
    if not prompts:
        return None
    try:
        references = _load_candidate_masks(settings, prompts)
    except (OSError, ValueError, AttributeError):  # no readable reference: nothing to compare with
        return None
    union = np.zeros(shape, dtype=bool)
    found = False
    for mask in references.values():
        if mask.shape == union.shape:
            union |= mask
            found = True
    return union if found else None


def compute_start_masks(
    settings,
    segmenter,
    parsed,
    *,
    read_frame: Callable[[int], np.ndarray],
    work_root: Path,
    check_lease: Callable[[], None],
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    frames: dict[int, list[int]] | None = None,
) -> tuple[dict[int, tuple[int, str]], dict[str, np.ndarray], list[dict[str, Any]]]:
    """The frame sample's mask of each eligible object on its start frame.

    Returns ({object_id: (F, digest)}, {digest: mask}, records). Per frame F:
    current_frame_only and frame_guidance of F (as create_sample), only the
    objects starting on F, one one-frame session per object (`segment_frame`,
    the sample's cache when it is on), then `decided_object_masks`. An object
    with an empty or undecided mask, and every object of F after a guidance /
    inference error on F, is re-identified from its chosen candidates instead;
    out-of-memory and lease errors propagate.
    `frames` defaults to start_frames(parsed).
    """
    from datasetui.segmentation.anchors import encode_anchor_mask
    from datasetui.segmentation.engine import Sam3InferenceError, _release_cached_gpu_memory
    from datasetui.segmentation.errors import SegmentationError, SegmentationGuidanceError
    from datasetui.segmentation.sample import (
        current_frame_only,
        decided_object_masks,
        frame_guidance,
        segment_frame,
    )

    frames = start_frames(parsed) if frames is None else frames
    # A sample spec never carries spec-level choices (they name episode tracks).
    spec = parsed.model_copy(update={"selected_candidate_ids": []})
    anchors: dict[int, tuple[int, str]] = {}
    masks: dict[str, np.ndarray] = {}
    records: list[dict[str, Any]] = []
    for frame_index, object_ids in frames.items():
        if on_progress is not None:
            on_progress(
                {
                    "stage": "segment",
                    "completed": 0,
                    "total": 0,
                    "unit": "items",
                    "current_item": f"시작 마스크 · 프레임 {frame_index} · 객체 {', '.join(map(str, object_ids))}",
                }
            )
        check_lease()
        wanted = set(object_ids)
        try:
            kept, _ = current_frame_only(spec, frame_index)
            guidance = frame_guidance(kept, frame_index)
            guidance = guidance.model_copy(
                update={
                    "prompts": [p for p in guidance.prompts if p.object_id in wanted],
                    "corrections": [c for c in guidance.corrections if c.object_id in wanted],
                    "manual_regions": [],
                }
            )
            image = Image.fromarray(read_frame(frame_index), mode="RGB")
            staging = Path(tempfile.mkdtemp(prefix=".start-mask-", dir=work_root))
            try:
                provenance = segment_frame(settings, segmenter, guidance, image, staging, check_lease=check_lease)
                decided = decided_object_masks(staging, guidance, provenance, *image.size)
            finally:
                shutil.rmtree(staging, ignore_errors=True)
        except (SegmentationGuidanceError, SegmentationError, Sam3InferenceError) as exc:
            records += [
                {"object_id": i, "frame_index": frame_index, "status": "unavailable", "reason": type(exc).__name__}
                for i in object_ids
            ]
            continue
        cache = provenance.get("object_cache") or {}
        for object_id in object_ids:
            record = {"object_id": object_id, "frame_index": frame_index}
            if cache:
                record["sample_cache"] = "reused" if object_id in cache.get("reused", []) else "tracked"
            mask = decided.get(object_id)
            if mask is None:
                records.append({**record, "status": "undecided"})
                continue
            if not mask.any():
                records.append({**record, "status": "empty"})
                continue
            mask = mask.astype(bool)
            chosen = chosen_union(settings, parsed, object_id, frame_index, mask.shape)
            if chosen is not None:
                overlap = int((mask & chosen).sum()) / max(1, int((mask | chosen).sum()))
                record["chosen_iou"] = round(overlap, 4)
                if overlap >= SAME_AS_CHOSEN_IOU:
                    # The hints left the chosen candidates as they were: no start mask needed.
                    records.append({**record, "status": "same_as_chosen", "area_pixels": int(mask.sum())})
                    continue
            _, digest = encode_anchor_mask(mask)
            anchors[object_id] = (frame_index, digest)
            masks[digest] = mask
            records.append(
                {**record, "status": "anchored", "area_pixels": int(mask.sum()), "mask_sha256": digest}
            )
        # One-frame sessions leave their tensors until collected: give the
        # memory back before the next one and before the episode sessions.
        _release_cached_gpu_memory()
    return anchors, masks, records


def without_anchored_choices(parsed, record: dict[str, Any] | None):
    """The spec the result's selection step reads.

    Preview-level candidate choices (`selected_candidate_ids`, "<object>-<n>")
    of an object that started from a start mask name candidates of a run that
    did not happen, and such an object waits for no choice: they are left out,
    so apply_selection does not refuse the result for an unknown candidate.
    """
    anchored = {
        str(item.get("object_id"))
        for item in (record or {}).get("objects") or []
        if isinstance(item, dict) and item.get("status") == "anchored"
    }
    if not anchored or not parsed.selected_candidate_ids:
        return parsed
    return parsed.model_copy(
        update={
            "selected_candidate_ids": [
                item for item in parsed.selected_candidate_ids if item.split("-", 1)[0] not in anchored
            ]
        }
    )


def start_hook(settings, segmenter, parsed, record: dict[str, Any], **kwargs):
    """`propagate_objects(start_anchors=...)` for one apply; fills `record["objects"]`.

    kwargs go to compute_start_masks (read_frame, work_root, check_lease, on_progress).
    Until the hook runs, the record says so: propagate_objects without a track
    cache tracks every object without a start mask and never calls it.
    """
    record["objects"] = [
        {
            "object_id": item["object_id"],
            "frame_index": None,
            "status": "not_run" if item["eligible"] else "not_eligible",
            "reason": "track_cache_off" if item["eligible"] else item["reason"],
        }
        for item in eligibility(parsed)
    ]

    def hook(prompts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, np.ndarray]]:
        anchors, masks, computed = compute_start_masks(settings, segmenter, parsed, **kwargs)
        by_id = {item["object_id"]: item for item in computed}
        record["objects"] = [
            by_id.get(item["object_id"])
            or {
                "object_id": item["object_id"],
                "frame_index": None,
                "status": "not_eligible",
                "reason": item["reason"],
            }
            for item in eligibility(parsed)
        ]
        return attach_start_anchors(prompts, anchors), masks

    return hook
