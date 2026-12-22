"""Single-frame samples (optionally tracked from a detection frame)."""

from __future__ import annotations

import hashlib
import shutil
import tempfile
from io import BytesIO
from pathlib import Path
from uuid import UUID

import av
import numpy as np
from PIL import Image
from pydantic import Field

from datasetui.segmentation.contract import (
    SegmentationSpec,
    SOLID_BACKGROUNDS,
    StrictModel,
    decode_background,
    validate_initial_guidance,
)
from datasetui.segmentation.errors import SegmentationGuidanceError
from datasetui.segmentation.selection import (
    brush_hints,
    has_keep_objects,
    retained_mask,
    detection_signals,
    missing_detections,
)


class SampleSpec(SegmentationSpec):
    fingerprint: None = None
    source_preview_id: None = None
    frame_token: UUID
    frame_index: int = Field(ge=0, le=999_999)
    selected_candidate_ids: list[str] = Field(default_factory=list, max_length=0)


class SampleCreate(StrictModel):
    profile_id: UUID
    idempotency_key: str = Field(min_length=1, max_length=160)
    spec: SampleSpec


class AnchorCreate(StrictModel):
    profile_id: UUID
    object_id: int = Field(ge=1, le=32)


def current_frame_only(parsed: SampleSpec, frame_index: int | None = None) -> tuple[SampleSpec, list[int]]:
    """Keep only what a sample of the viewed frame can show by itself.

    An object whose chosen candidates were found on another frame is left out
    (it is checked by playing the episode result), so a sample never has to
    re-identify or track it here. Returns the kept spec and the left-out ids.
    `frame_index` defaults to the sample's frame (an episode spec has none).
    """
    viewed = parsed.frame_index if frame_index is None else frame_index
    omitted = sorted(
        {
            p.object_id
            for p in parsed.prompts
            if (p.selected_candidates or p.anchor_sha256)
            and p.frame_index != viewed
            and p.object_id is not None
        }
    )
    if not omitted:
        return parsed, []
    kept = parsed.model_copy(
        update={
            "prompts": [p for p in parsed.prompts if p.object_id not in omitted],
            "corrections": [c for c in parsed.corrections if c.object_id not in omitted],
        }
    )
    return kept, omitted


def frame_guidance(parsed: SampleSpec, frame_index: int | None = None):
    """Retain object text, but never leak spatial hints from another frame.

    The viewed frame becomes frame 0 of the one-frame sample clip.
    `frame_index` defaults to the sample's frame (an episode spec has none).
    """
    current = 0
    viewed = parsed.frame_index if frame_index is None else frame_index
    if any(p.selected_candidates for p in parsed.prompts):
        # Preserve member-specific hints instead of unioning them into one prompt.
        # Chosen candidates here were found on this frame (see current_frame_only).
        # Robot body objects are not sampled: their masks come from the episode state.
        selected = [
            p.model_copy(update={"frame_index": current})
            for p in parsed.prompts
            if (p.text or p.frame_index == viewed) and not p.is_engine
        ]
        corrections = [c.model_copy(update={"frame_index": current}) for c in parsed.corrections
                       if c.frame_index == viewed]
        return parsed.model_copy(update={"prompts": selected, "corrections": corrections})
    objects = {}
    for prompt in parsed.prompts:
        key = (prompt.object_id, prompt.target)
        entry = objects.setdefault(
            key,
            {
                "object_id": prompt.object_id,
                "target": prompt.target,
                "frame_index": current,
                "text": "",
                "confidence_threshold": prompt.confidence_threshold,
                "selected_candidates": [r.model_dump(mode="json") for r in prompt.selected_candidates],
                "member_candidate_id": prompt.member_candidate_id,
                "points": [],
                "box": None,
            },
        )
        if prompt.text:
            entry["text"] = prompt.text
            entry["confidence_threshold"] = prompt.confidence_threshold
            entry["selected_candidates"] = [r.model_dump(mode="json") for r in prompt.selected_candidates]
        if prompt.frame_index == viewed:
            entry["member_candidate_id"] = prompt.member_candidate_id
            entry["points"].extend(point.model_dump() for point in prompt.points)
            entry["box"] = prompt.box or entry["box"]
    prompts = [
        item
        for item in objects.values()
        if item["text"] or item["points"] or item["box"]
    ]
    corrections = [
        item.model_copy(update={"frame_index": current})
        for item in parsed.corrections
        if item.frame_index == viewed
    ]
    regions = [
        item.model_copy(update={"frame_index": current})
        for item in parsed.manual_regions
        if item.frame_index is None or item.frame_index == viewed
    ]
    from datasetui.segmentation.contract import RegionPrompt, seed_brush_objects

    parsed_prompts = [RegionPrompt.model_validate(item) for item in prompts]
    if parsed.mode == "object_selection":
        parsed_prompts = seed_brush_objects(parsed_prompts, corrections)
    guidance = parsed.model_copy(
        update={
            "prompts": parsed_prompts,
            "corrections": corrections,
            "manual_regions": regions,
        }
    )

    validate_initial_guidance(guidance)
    return guidance


def robot_sample_prompts(parsed: SampleSpec) -> list[dict]:
    """Robot body objects of the spec; their mask comes from the frame's robot state."""
    return [p.model_dump(mode="json") for p in parsed.prompts if p.source == "robot_body"]


def segment_frame(settings, segmenter, guidance, frame: Image.Image, staging: Path, *, check_lease, on_progress=None) -> dict:
    """SAM 3.1 on one frame: `guidance` (frame_guidance, rebased to frame 0) on a
    one-frame clip of `frame`, written to `staging`. Returns the engine provenance.

    The frame sample and an episode apply that starts from the sample's mask
    (start_masks.py) both call this, so both see the same masks: the same clip,
    prompts and, with the sample cache, the same cache entries.
    """
    from datasetui.segmentation.engine import MIXED_HINT_POLICY, Sam3Engine, engine_progress

    current = 0
    width, height = frame.size
    # Only the viewed frame is supplied to SAM.
    with av.open(str(staging / "input.mp4"), mode="w") as output:
        stream = output.add_stream("libx264", rate=1)
        stream.width, stream.height, stream.pix_fmt = width, height, "yuv420p"
        video_frame = av.VideoFrame.from_ndarray(np.asarray(frame), format="rgb24")
        video_frame.pts = 0
        for packet in stream.encode(video_frame):
            output.mux(packet)
        for packet in stream.encode():
            output.mux(packet)
    prompts = [item.model_dump(mode="json") for item in guidance.prompts]
    for correction in guidance.corrections:
        if correction.object_id is not None:
            seeds = [
                correction.points[int(index)]
                for index in np.linspace(
                    0,
                    len(correction.points) - 1,
                    min(64, len(correction.points)),
                    dtype=int,
                )
            ]
            prompts.append(
                {
                    "object_id": correction.object_id,
                    "member_candidate_id": correction.member_candidate_id,
                    "target": correction.target,
                    "frame_index": current,
                    "points": brush_hints(correction, width, height)
                    if guidance.mode == "object_selection"
                    else [
                        {
                            "x": p.x,
                            "y": p.y,
                            "label": int(correction.operation == "add"),
                        }
                        for p in seeds
                    ],
                }
            )
    if not prompts:
        provenance = {"engine": "manual-protection", "candidates": []}
        for target in ("protect", "replace"):
            (staging / target).mkdir()
            Image.new("L", frame.size).save(staging / target / "000000.png")
        return provenance
    if getattr(settings, "segmentation_sample_cache", False) and isinstance(segmenter, Sam3Engine):
        # The same frame and object prompts give the same masks: a new
        # background, margin or render mode reuses them, and an edit
        # re-runs SAM only for the objects it changed.
        from datasetui.segmentation.object_cache import (
            SAMPLE_MAX_ENTRIES,
            SAMPLE_POLICY,
            propagate_objects,
            sample_cache_root,
        )

        return propagate_objects(
            settings,
            segmenter,
            identity={
                "sample_policy": SAMPLE_POLICY,
                "frame_sha256": hashlib.sha256(np.asarray(frame).tobytes()).hexdigest(),
                "width": width,
                "height": height,
                # input.mp4 is this frame through PyAV's encoder
                "encoder": f"pyav-{av.__version__}",
                "mixed_spatial": guidance.mode == "object_selection",
                # how spatial hints are applied (kept in the provenance
                # later candidate choices are checked against)
                "hint_policy": MIXED_HINT_POLICY,
            },
            video_path=staging / "input.mp4",
            prompts=prompts,
            frame_count=1,
            output_dir=staging,
            check_lease=check_lease,
            on_progress=on_progress,
            root=sample_cache_root(settings),
            keep=SAMPLE_MAX_ENTRIES,
            grounding_masks=True,
        )
    return segmenter.propagate(
        video_path=staging / "input.mp4",
        prompts=prompts,
        frame_count=1,
        output_dir=staging,
        check_lease=check_lease,
        **engine_progress(segmenter, on_progress),
    )


def decided_object_masks(staging: Path, guidance, provenance: dict, width: int, height: int) -> dict[int, np.ndarray]:
    """Each decided object's mask on the sampled frame (object-<id>.png of a sample).

    Objects still waiting for a candidate choice are left out (undecided).
    """
    from datasetui.segmentation.selection import apply_object_corrections, apply_selection, object_masks

    apply_object_corrections(staging, guidance, provenance, 1, width, height)
    apply_selection(staging, guidance, provenance, 1, width, height)
    return object_masks(staging, guidance, provenance, 0, width, height)


def create_sample(database, settings, *, job_id, worker_id, spec, engine=None, robot_detector=None):
    from datasetui.job_progress import JobProgressReporter
    from datasetui.segmentation.engine import default_engine
    from datasetui.segmentation.frames import read_snapshot_frame
    from datasetui.segmentation.selection import (
        apply_legacy_corrections,
        apply_protected_regions,
        read_mask,
    )

    progress = JobProgressReporter(database, job_id=job_id, worker_id=worker_id)

    def report(stage, completed, total, message):
        progress(
            {
                "stage": stage,
                "completed": completed,
                "total": total,
                "unit": "frames",
                "current_item": message,
            }
        )

    report("preparing", 0, 0, "선택한 프레임 원본 확인")
    parsed, omitted_objects = current_frame_only(SampleSpec.model_validate(spec))
    from datasetui.segmentation.candidates import validate_candidate_references
    if any(p.selected_candidates for p in parsed.prompts):
        validate_candidate_references(database, settings, parsed, database.get_job(job_id)["profile_id"])
    from datasetui.segmentation.anchors import validate_anchor_references

    validate_anchor_references(settings, parsed)
    guidance = frame_guidance(parsed)
    robot_items = robot_sample_prompts(parsed)
    if robot_items:
        from datasetui.robot_body.calibration import verify_calibration_reference

        verify_calibration_reference(database, settings, parsed)
    if not guidance.prompts and not guidance.manual_regions and not robot_items:
        elsewhere = (
            f" 객체 {', '.join(map(str, omitted_objects))}는 다른 프레임에서 지정되어 이 샘플에서 제외됩니다."
            if omitted_objects
            else ""
        )
        raise SegmentationGuidanceError(
            "현재 프레임에 적용할 텍스트 또는 라벨이 필요합니다." + elsewhere
        )
    from datasetui.job_progress import WeightedProgress
    from datasetui.segmentation.engine import estimated_sam_passes

    count = 1
    progress = WeightedProgress(
        progress,
        {
            "preparing": 1,
            "read": count,
            "segment": count * 4 * estimated_sam_passes(guidance) if guidance.prompts else 0,
            "robot": 3 * len(robot_items),
            "write": 1,
        },
    )

    def lease():
        database.assert_job_lease(job_id, worker_id=worker_id)

    lease()
    raw = read_snapshot_frame(
        database,
        settings,
        str(parsed.dataset_id),
        str(parsed.frame_token),
        parsed.episode_index,
        parsed.video_key,
        parsed.frame_index,
    )
    frame = Image.open(BytesIO(raw)).convert("RGB")
    width, height = frame.size
    parent = settings.jobs_root / "segmentation-samples"
    parent.mkdir(parents=True, exist_ok=True)
    final = parent / job_id
    if parent.is_symlink() or final.exists() or final.is_symlink():
        raise ValueError("Sample output is unavailable")
    staging = Path(tempfile.mkdtemp(prefix=f".{job_id}-", dir=parent))
    try:
        frame.save(staging / "original.png")
        report("read", count, count, "프레임 준비 완료")
        report("segment", 0, 0, "SAM3.1 현재 프레임 추론")
        segmenter = engine or default_engine(
            settings, mixed_spatial=parsed.mode == "object_selection"
        )
        provenance = segment_frame(
            settings, segmenter, guidance, frame, staging, check_lease=lease, on_progress=progress
        )
        robot_objects = []
        if robot_items:
            from datasetui.robot_body.episode import sample_robot_frame
            from datasetui.segmentation.source import load_source

            report("robot", 0, len(robot_items), "로봇 몸체 · 관절 상태로 마스크 계산")
            # Only this frame's state row is read and nothing is bound to the dataset
            # content, so skip the full-tree hash (minutes for a 64 GB dataset on the NAS).
            _, source = load_source(database, settings, str(parsed.dataset_id), verify_content=False)
            data, _metadata = source.episode(parsed.episode_index)
            if parsed.frame_index >= len(data):
                raise SegmentationGuidanceError("선택한 프레임이 에피소드 상태 기록 밖에 있습니다.")
            try:
                state_row = data["observation.state"].iloc[parsed.frame_index]
            except (KeyError, TypeError) as exc:
                raise SegmentationGuidanceError("데이터셋에 observation.state가 없습니다.") from exc
            rgb = np.asarray(frame, dtype=np.uint8)
            for index, item in enumerate(robot_items, start=1):
                robot = sample_robot_frame(
                    database, settings, prompt=item, rgb=rgb, state_row=state_row,
                    check_lease=lease, detector=robot_detector,
                )
                Image.fromarray(robot["mask"].astype("uint8") * 255).save(staging / f"object-{robot['object_id']}.png")
                robot_objects.append({
                    "object_id": robot["object_id"],
                    "role": robot["role"],
                    "calibration_id": robot["calibration_id"],
                    "area_pixels": int(robot["mask"].sum()),
                    "sam_support": robot["score"],
                    "dark_fallback": robot["dark_fallback"],
                    "big_unsupported": robot["big_unsupported"],
                })
                report("robot", index, len(robot_items), f"로봇 몸체 · 객체 {robot['object_id']}")
        missing = missing_detections(guidance, provenance)
        report("write", 0, 1, "샘플 이미지 합성")
        # One file per decided object, so the user can confirm it as an anchor.
        confirmable = decided_object_masks(staging, guidance, provenance, width, height)
        for object_id, object_mask in confirmable.items():
            Image.fromarray(object_mask.astype("uint8") * 255).save(
                staging / f"object-{object_id}.png"
            )
        apply_legacy_corrections(
            staging,
            guidance,
            1,
            width,
            height,
            include_object_corrections="candidates" not in provenance,
        )
        apply_protected_regions(staging, guidance, 1, width, height)
        protect = read_mask(staging, "protect", 0, width, height)
        for item in robot_objects:
            # the robot body is a protect object everywhere, like in the episode result
            with Image.open(staging / f"object-{item['object_id']}.png") as robot_mask:
                protect = protect | (np.asarray(robot_mask.convert("L")) > 0)
        mask = retained_mask(
            parsed.mode,
            protect,
            read_mask(staging, "replace", 0, width, height),
            has_keep=has_keep_objects(guidance) or bool(robot_objects),
            margin_px=parsed.edge_margin_px,
        )
        mask_image = Image.fromarray(mask.astype("uint8") * 255)
        mask_image.save(staging / "mask.png")
        background = (
            decode_background(parsed.background_base64).resize(frame.size)
            if parsed.render_mode == "image"
            else Image.new("RGB", frame.size, SOLID_BACKGROUNDS[parsed.render_mode])
        )
        Image.composite(frame, background, mask_image).save(staging / "composite.png")
        # Recheck only immutable selected source and metadata dependencies.
        read_snapshot_frame(
            database,
            settings,
            str(parsed.dataset_id),
            str(parsed.frame_token),
            parsed.episode_index,
            parsed.video_key,
            parsed.frame_index,
            verify_only=True,
        )
        lease()
        artifacts = {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in staging.glob("*.png")
            if not p.is_symlink()
        }
        report("complete", 1, 1, "샘플 이미지 준비 완료")
        staging.rename(final)
        return {
            "sample_id": job_id,
            "result_type": "segmentation.sample",
            "frame_count": 1,
            "omitted_objects": omitted_objects,
            "object_masks": {
                **{str(object_id): int(object_mask.sum()) for object_id, object_mask in confirmable.items()},
                **{str(item["object_id"]): item["area_pixels"] for item in robot_objects},
            },
            "robot_objects": robot_objects,
            "missing_objects": sorted(
                {item["object_id"] for item in missing if item["object_id"] is not None}
            ),
            "review_signals": [
                {**signal, "frame_index": parsed.frame_index}
                for signal in detection_signals(provenance, missing)
            ],
            "source_frame_index": parsed.frame_index,
            "candidates": provenance.get("candidates", []),
            "model_provenance": provenance,
            "artifacts": artifacts,
        }
    finally:
        if staging.exists():
            shutil.rmtree(staging)

