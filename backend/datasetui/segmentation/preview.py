"""Episode previews: creation, mask reuse, verification and approval checks."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import shutil
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import UUID

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.content_integrity import (
    ContentIntegrityError,
    copy_verified_files,
    dataset_content_fingerprint,
    digest_store_path,
    fresh_tree_manifest,
)
from datasetui.database import Database
from datasetui.dataset_io.files import read_regular_bytes, write_json_atomic
from datasetui.job_progress import JobProgressReporter, report_progress
from datasetui.segmentation import engine as engine_module
from datasetui.segmentation.contract import (
    PendingPreviewSpec,
    SegmentationSpec,
    SOLID_BACKGROUNDS,
    decode_background,
)
from datasetui.segmentation.engine import engine_progress, estimated_sam_passes
from datasetui.segmentation.errors import (
    SegmentationError,
    SourceContentChangedError,
    frame_limit_refusal,
)
from datasetui.segmentation.media import (
    close_video_writer,
    decode_frame,
    encode_frame,
    iter_video_arrays,
    MAX_IMAGE_PIXELS,
    open_video_writer,
    png_bytes,
    stored_frame_count,
    video_frame_count,
    write_episode_clip,
)
from datasetui.segmentation.paths import output_lock, safe_regular_path
from datasetui.segmentation.selection import (
    apply_legacy_corrections,
    brush_hints,
    has_keep_objects,
    mask_inputs,
    MASK_TARGETS,
    read_mask,
    retained_mask,
    missing_detections,
)
from datasetui.segmentation.source import (
    _episode,
    load_source,
    validate_video_selection,
)
from datasetui.transform_errors import CurationTransformError, RequestRefusedError


# A preview manifest lists the sha256 of every file the preview holds, about
# 95 bytes a file: a 1825-frame clip with 21 objects holds 242,862 files, a
# 22 MiB manifest. Re-renders and exports refuse one above this bound.
MAX_MANIFEST_BYTES = 128 * 1024 * 1024

LOG = logging.getLogger(__name__)


def create_preview(
    database: Database,
    settings: Settings,
    *,
    job_id: str,
    worker_id: str,
    spec: dict[str, Any],
    engine: Any = None,
) -> dict[str, Any]:
    progress = JobProgressReporter(
        database,
        job_id=job_id,
        worker_id=worker_id,
    )
    report_progress(
        progress,
        stage="preparing",
        completed=0,
        total=1,
        unit="items",
        current_item="미리보기 원본 확인",
        force=True,
    )

    def hashed(done: int, total: int) -> None:
        # The first preview of a dataset hashes all of its files.
        report_progress(
            progress,
            stage="preparing",
            completed=done,
            total=total,
            unit="bytes",
            current_item="미리보기 원본 확인 · 전체 내용 해시",
        )

    spec = resolve_preview_spec(database, settings, spec, on_bytes=hashed)
    parsed = SegmentationSpec.model_validate(spec)
    from datasetui.segmentation.candidates import validate_candidate_references
    if any(p.selected_candidates for p in parsed.prompts):
        validate_candidate_references(database, settings, parsed, database.get_job(job_id)["profile_id"])
    from datasetui.segmentation.anchors import validate_anchor_references

    validate_anchor_references(settings, parsed)
    normalized = parsed.model_dump(mode="json")
    dataset_id = str(parsed.dataset_id)
    root, source = load_source(
        database, settings, dataset_id, parsed.fingerprint, on_bytes=hashed
    )
    data, metadata = _episode(source, parsed.episode_index)
    frame_count = len(data)
    maximum = int(getattr(settings, "segmentation_max_frames", 3600))
    refusal = frame_limit_refusal({parsed.episode_index: frame_count}, maximum)
    if refusal is not None:
        raise refusal
    validate_video_selection(source, parsed.video_key, 0, frame_count)
    for hints, name in ((parsed.prompts, "객체 지정"), (parsed.corrections, "보정")):
        for hint in hints:
            if hint.frame_index >= frame_count:
                raise RequestRefusedError(
                    f"{name} 프레임 {hint.frame_index:,}이 에피소드 "
                    f"{parsed.episode_index}({frame_count:,}프레임, 마지막 프레임 "
                    f"{frame_count - 1:,}) 범위를 벗어납니다. 편집기에서 그 프레임의 "
                    "지정을 지우거나 범위 안의 프레임으로 옮기세요."
                )
    from datasetui.job_progress import WeightedProgress

    robot_items = [prompt for prompt in parsed.prompts if prompt.source == "robot_body"]
    keep_items = [prompt for prompt in parsed.prompts if prompt.source == "keep_model"]
    sam_items = [prompt for prompt in parsed.prompts if not prompt.is_engine]
    # Whole-job progress: stages weighted by expected per-frame cost (a robot
    # object costs about a render plus one image detection per frame).
    progress = WeightedProgress(
        progress,
        {
            "preparing": frame_count * 0.3,
            "read": 0 if parsed.source_preview_id else frame_count,
            "segment": 0
            if parsed.source_preview_id or not parsed.prompts
            else (frame_count * 4 * estimated_sam_passes(parsed) if sam_items else 0)
            + frame_count * 3 * len(robot_items)
            + frame_count * 2 * len(keep_items),
            # Mask passes after tracking; grown once the candidates are known.
            "postprocess": frame_count * 2 * _POSTPROCESS_COST,
            "write": frame_count * 1.5,
            "validate": frame_count * 0.3,
            "publish": frame_count * 0.1,
        },
    )

    source_path, source_start = source.video_source(
        parsed.episode_index, parsed.video_key, metadata
    )
    source_path = safe_regular_path(root, source_path)
    clip_seek = bool(getattr(settings, "segmentation_clip_seek", False))
    probe = decode_frame(source_path, source_start)
    height, width = probe.shape[:2]
    if width * height > MAX_IMAGE_PIXELS:
        raise SegmentationError("Video frame exceeds the image pixel limit")
    background = (
        decode_background(parsed.background_base64).resize(
            (width, height), Image.Resampling.LANCZOS
        )
        if parsed.render_mode == "image"
        else Image.new("RGB", (width, height), SOLID_BACKGROUNDS[parsed.render_mode])
    )
    background_bytes = png_bytes(background)
    background_sha256 = hashlib.sha256(background_bytes).hexdigest()
    stored_spec = {**normalized, "background_sha256": background_sha256}
    stored_spec.pop("background_base64", None)
    recipe_hash = canonical_hash(stored_spec)
    report_progress(
        progress,
        stage="preparing",
        completed=1,
        total=1,
        unit="items",
        current_item="미리보기 원본 확인",
    )
    preview_parent = settings.jobs_root / "segmentation"
    preview_parent.mkdir(parents=True, exist_ok=True)
    final = preview_parent / job_id
    if final.exists():
        database.assert_job_lease(job_id, worker_id=worker_id)
        result = _reuse_preview(final, recipe_hash, parsed.fingerprint, job_id)
        report_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="기존 미리보기 재사용",
            force=True,
        )
        return result

    staging = Path(tempfile.mkdtemp(prefix=f".{job_id}-", dir=preview_parent))
    try:

        def lease() -> None:
            database.assert_job_lease(job_id, worker_id=worker_id)

        lease()
        from datasetui.segmentation.selection import (
            apply_object_corrections,
            apply_protected_regions,
            apply_selection,
            mask_inputs,
            review_signals,
        )

        cached_provenance = None
        # The spec the selection step reads (start masks may drop stale choices).
        decided = parsed
        clip_reuse = bool(getattr(settings, "segmentation_clip_reuse", False))
        clip_from = None
        from datasetui.segmentation import start_masks

        start_policy = start_masks.start_policy(settings, engine)
        if parsed.source_preview_id:
            cached_provenance = reuse_masks(
                database,
                settings,
                parsed,
                staging,
                owner_profile_id=database.get_job(job_id)["profile_id"],
                start_policy=start_policy,
            )
            clip_width, clip_height = width, height
        elif clip_reuse and (
            clip_from := reuse_earlier_clip(
                database, settings, parsed, frame_count, staging
            )
        ):
            clip_width, clip_height = width, height
            report_progress(
                progress,
                stage="read",
                completed=frame_count,
                total=frame_count,
                unit="frames",
                current_item=f"에피소드 {parsed.episode_index} · 카메라 {parsed.video_key} · 이전 미리보기 원본 재사용",
                force=True,
            )
        else:
            clip_width, clip_height = write_episode_clip(
                source_path,
                source_start,
                frame_count,
                source.fps,
                staging / "original.mp4",
                lease,
                on_progress=progress,
                current_item=f"에피소드 {parsed.episode_index} · 카메라 {parsed.video_key}",
                seek=clip_seek,
            )
        if (clip_width, clip_height) != (width, height):
            raise SegmentationError("Video dimensions changed while creating preview")
        background.save(staging / "background.png", format="PNG")
        prompt_payload = engine_prompt_payload(parsed, width, height)
        if not parsed.prompts and cached_provenance is None:
            for target in MASK_TARGETS:
                (staging / target).mkdir()
                for index in range(frame_count):
                    Image.new("L", (width, height), 0).save(
                        staging / target / f"{index:06d}.png"
                    )
            cached_provenance = {
                "engine": "manual-protection",
                "candidates": [],
                "frame_count": frame_count,
            }
        report_progress(
            progress,
            stage="segment",
            completed=0,
            total=0,
            unit="items",
            current_item="SAM 3.1 마스크 생성",
            force=True,
        )
        segmenter = engine or engine_module.default_engine(
            settings, mixed_spatial=parsed.mode == "object_selection"
        )
        if cached_provenance is None and (
            isinstance(segmenter, engine_module.Sam3Engine) or robot_items or keep_items
        ):
            # Track only objects whose inputs changed; reuse the others. Robot
            # body objects are produced by the robot engine, SAM objects by SAM.
            from datasetui.segmentation.object_cache import propagate_objects

            robot_tracker, robot_identity = robot_hooks(
                database, settings, parsed, staging, data, frame_count, width, height, lease, progress
            )
            keep_tracker, keep_identity = keep_model_hooks(
                database, settings, parsed, staging, frame_count, width, height, lease, progress
            )
            from datasetui.content_integrity import file_sha256

            identity = {
                "dataset_fingerprint": parsed.fingerprint,
                "episode_index": parsed.episode_index,
                "video_key": parsed.video_key,
                "source_start": int(source_start),
                "frame_count": frame_count,
                "mixed_spatial": parsed.mode == "object_selection",
            }
            # What SAM sees: the clip cut from this file. load_source just
            # hashed it, so its digest is reused, not read again. Off
            # (DATASETUI_SEGMENTATION_TRACK_CACHE_VIDEO_KEY=0): dataset keys only.
            video_identity = (
                {
                    "video_sha256": file_sha256(source_path),
                    "source_start": int(source_start),
                    "frame_count": frame_count,
                    "fps": source.fps,
                    "mixed_spatial": parsed.mode == "object_selection",
                }
                if getattr(settings, "segmentation_track_cache_video_key", False)
                else None
            )

            # Objects chosen on one frame start from the mask the frame sample
            # shows there (DATASETUI_SEGMENTATION_START_FROM_SAMPLE).
            start_record = {"policy": start_policy, "objects": []}
            start_hook = (
                start_masks.start_hook(
                    settings,
                    segmenter,
                    parsed,
                    start_record,
                    read_frame=lambda index: decode_frame(source_path, source_start + index),
                    work_root=preview_parent,
                    check_lease=lease,
                    on_progress=progress,
                )
                if start_policy == start_masks.POLICY
                else None
            )

            def propagate():
                return propagate_objects(
                    settings,
                    segmenter,
                    identity=identity,
                    video_path=staging / "original.mp4",
                    prompts=prompt_payload,
                    frame_count=frame_count,
                    output_dir=staging,
                    check_lease=lease,
                    on_progress=progress,
                    robot_tracker=robot_tracker,
                    robot_identity=robot_identity,
                    video_identity=video_identity,
                    keep_tracker=keep_tracker,
                    keep_identity=keep_identity,
                    start_anchors=start_hook,
                )

            try:
                provenance = propagate()
            except Exception as exc:
                # Both SAM 3 models resident: drop the image detector (cached
                # here or kept in the robot detection process) and retry once.
                if type(exc).__name__ != "OutOfMemoryError":
                    raise
                from datasetui.robot_body.detect import shutdown_cached_detector
                from datasetui.robot_body.episode import stop_detection_process

                if not stop_detection_process() and not robot_items:
                    raise
                shutdown_cached_detector()
                provenance = propagate()
            provenance["start_masks"] = start_record
            decided = start_masks.without_anchored_choices(parsed, start_record)
        else:
            provenance = cached_provenance or segmenter.propagate(
                video_path=staging / "original.mp4",
                prompts=prompt_payload,
                frame_count=frame_count,
                output_dir=staging,
                check_lease=lease,
                **engine_progress(segmenter, progress),
            )
        if not isinstance(provenance, dict):
            raise SegmentationError("Segmentation engine returned invalid provenance")
        report_progress(
            progress,
            stage="segment",
            completed=1,
            total=1,
            unit="items",
            current_item="SAM 3.1 마스크 생성",
            force=True,
        )
        on_frame = _postprocess_progress(
            progress,
            frame_count,
            len(provenance.get("candidates", [])),
            legacy=parsed.mode != "object_selection",
        )
        fast = bool(getattr(settings, "segmentation_fast_postprocess", False))
        workers = _POSTPROCESS_WORKERS if fast else 1
        missing = missing_detections(parsed, provenance)
        provenance["correction_policy"] = (
            "radius-sam-hints-no-raster-v1"
            if parsed.mode == "object_selection"
            else "same-track-whole-stroke-seeds-exact-keyframe-raster-v1"
        )
        apply_object_corrections(
            staging, parsed, provenance, frame_count, width, height
        )
        selection_required = apply_selection(
            staging,
            decided,
            provenance,
            frame_count,
            width,
            height,
            on_frame=on_frame,
            workers=workers,
        )
        from datasetui.segmentation.selection import write_review_overlay

        write_review_overlay(
            staging,
            decided,
            provenance,
            frame_count,
            width,
            height,
            on_frame=on_frame,
            workers=workers,
        )
        apply_legacy_corrections(
            staging,
            parsed,
            frame_count,
            width,
            height,
            include_object_corrections="candidates" not in provenance,
            on_frame=on_frame,
        )
        apply_protected_regions(
            staging,
            parsed,
            frame_count,
            width,
            height,
            on_frame=on_frame,
            workers=workers,
            skip_unchanged=fast,
        )
        signals = review_signals(
            staging, parsed, frame_count, width, height, on_frame=on_frame, workers=workers
        )
        on_frame(finished=True)
        review_blocked = (
            sum(item["reason"] == "empty_mask" for item in signals) == frame_count
        )
        from datasetui.segmentation.selection import (
            coverage_signals,
            detection_signals,
            object_coverage,
            selection_review_signals,
        )

        coverage = (
            []
            if selection_required
            else object_coverage(provenance, decided.selected_candidate_ids, frame_count)
        )
        signals = (
            detection_signals(provenance, missing)
            + selection_review_signals(provenance)
            + coverage_signals(coverage)
            + robot_review_signals(provenance)
            + signals
        )
        _render_preview(
            staging,
            parsed.mode,
            background,
            frame_count,
            source.fps,
            width,
            height,
            lease,
            on_progress=progress,
            has_keep=has_keep_objects(parsed),
            margin_px=parsed.edge_margin_px,
        )
        report_progress(
            progress,
            stage="validate",
            completed=0,
            total=1,
            unit="items",
            current_item="미리보기 결과 검사",
            force=True,
        )
        lease()
        # The stored digests, as load_source used: a re-render hashes the old
        # preview's files in between, which can push the source out of the
        # in-process cache (reading a 64 GB dataset again takes minutes).
        if (
            dataset_content_fingerprint(
                root, reuse_file_digests=True, digest_store=digest_store_path(settings)
            )
            != parsed.fingerprint
        ):
            # Changed while the masks were made (load_source found it as asked).
            raise SourceContentChangedError(dataset_id)
        manifest = {
            "schema_version": 1,
            "preview_id": job_id,
            "recipe_hash": recipe_hash,
            "fingerprint": parsed.fingerprint,
            "frame_count": frame_count,
            "width": width,
            "height": height,
            "fps": source.fps,
            "spec": stored_spec,
            "source": {
                "dataset_id": dataset_id,
                "video_path": source_path.relative_to(root).as_posix(),
                "start_frame": source_start,
                # Informational (no reader): the container's count, or the
                # decoded frames of the whole file when the clip seek is off.
                "total_frames": stored_frame_count(source_path)
                if clip_seek
                else video_frame_count(source_path),
            },
            **({"clip_from_preview": clip_from} if clip_from else {}),
            "model": provenance,
            "mask_input_hash": canonical_hash(mask_inputs(normalized)),
            "selection_required": selection_required,
            "review_signals": signals,
            "review_blocked": review_blocked,
            "object_coverage": coverage,
            "artifacts": _preview_artifact_manifest(staging, remember=fast),
        }
        write_json_atomic(staging / "manifest.json", manifest)
        LOG.info(
            "segmentation preview %s: %d files, %.1f MiB",
            job_id,
            manifest["artifacts"]["file_count"],
            manifest["artifacts"]["total_bytes"] / 1024**2,
        )
        report_progress(
            progress,
            stage="validate",
            completed=1,
            total=1,
            unit="items",
            current_item="미리보기 결과 검사",
        )
        lease()
        report_progress(
            progress,
            stage="publish",
            completed=0,
            total=1,
            unit="items",
            current_item="미리보기 게시",
            force=True,
        )
        with output_lock(settings, f"preview-{job_id}"):
            if final.exists() or final.is_symlink():
                result = _reuse_preview(final, recipe_hash, parsed.fingerprint, job_id)
                report_progress(
                    progress,
                    stage="complete",
                    completed=1,
                    total=1,
                    unit="items",
                    current_item="기존 미리보기 재사용",
                    force=True,
                )
                return result
            database.begin_job_finalization(job_id, worker_id=worker_id)
            staging.rename(final)
        # With fast post-processing, the files the artifact manifest just read
        # are not read again: only manifest.json is.
        artifact_fingerprint = dataset_content_fingerprint(
            final, reuse_file_digests=True, moved_from=staging if fast else None
        )
        result = _preview_result(manifest, artifact_fingerprint)
        if clip_reuse:
            remember_clip(settings, parsed, frame_count, job_id)
        report_progress(
            progress,
            stage="publish",
            completed=1,
            total=1,
            unit="items",
            current_item="미리보기 게시",
        )
        report_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="미리보기 완료",
            force=True,
        )
        return result
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def keep_model_hooks(database, settings, parsed, staging, frame_count, width, height, lease, progress):
    """(tracker, identity) for keep-model objects of this preview, or (None, None)."""
    if not any(prompt.source == "keep_model" for prompt in parsed.prompts):
        return None, None
    import functools

    from datasetui.keep_model import infer

    tracker = functools.partial(
        infer.track_keep_object,
        database,
        settings,
        video_path=staging / "original.mp4",
        frame_count=frame_count,
        width=width,
        height=height,
        check_lease=lease,
        on_progress=progress,
    )
    return tracker, functools.partial(infer.model_identity, database, settings)


def robot_hooks(database, settings, parsed, staging, data, frame_count, width, height, lease, progress):
    """(tracker, identity) for robot body objects of this preview, or (None, None)."""
    if not any(prompt.source == "robot_body" for prompt in parsed.prompts):
        return None, None
    import functools

    from datasetui.robot_body.calibration import verify_calibration
    from datasetui.robot_body.episode import track_robot_object
    from datasetui.robot_body.fuse import fusion_policy

    def identity(items):
        reference = items[0]["robot"]
        row, record = verify_calibration(database, settings, str(reference["calibration_id"]))
        return {
            "fusion_policy": fusion_policy(record, reference["role"]),
            "calibration_sha256": row["record_sha256"],
            "urdf_sha256": record.get("urdf_sha256"),
            "role": reference["role"],
        }

    tracker = functools.partial(
        track_robot_object,
        database,
        settings,
        data=data,
        video_path=staging / "original.mp4",
        frame_count=frame_count,
        width=width,
        height=height,
        check_lease=lease,
        on_progress=progress,
    )
    return tracker, identity


# Cost of one per-frame mask pass (read, combine, write PNGs) relative to the
# plan's other per-frame stages.
_POSTPROCESS_COST = 0.4
# Threads per mask pass with fast post-processing; kept small on shared hosts.
_POSTPROCESS_WORKERS = min(4, os.cpu_count() or 1)
# Part of the key of a reusable preview clip (reuse_earlier_clip): a change to
# how write_episode_clip encodes original.mp4 needs a new value, so that clips
# encoded another way are not reused (they are left where they are).
_CLIP_POLICY = "preview-clip-v1"


def _postprocess_progress(
    progress, frame_count: int, candidate_count: int, *, legacy: bool
):
    """Per-frame progress of the mask passes between tracking and rendering.

    Candidate selection writes both targets, the review overlay reads every
    chosen candidate, legacy corrections (older modes) rewrite both targets,
    then protected regions and review signals take one pass each: at most
    this many frames, since unchosen candidates are skipped. ``finished=True``
    closes the stage at its total.
    """
    passes = (2 if candidate_count else 0) + candidate_count + (2 if legacy else 0) + 2
    total = frame_count * passes
    progress.grow("postprocess", total * _POSTPROCESS_COST)
    done = 0

    def advance(*, finished: bool = False) -> None:
        nonlocal done
        done = total if finished else min(done + 1, total)
        report_progress(
            progress,
            stage="postprocess",
            completed=done,
            total=total,
            unit="frames",
            current_item="마스크 후처리",
            force=finished,
        )

    return advance


def robot_review_signals(provenance: dict[str, Any]) -> list[dict[str, Any]]:
    """Frames an engine asked to be looked at, as runs of consecutive frames:
    hand-overs where the rendered other arm had little SAM 3 support (robot
    engine, "robot_unsupported"), low-confidence keep-model frames
    ("keep_low_confidence") and keep-model frames whose mask jumps from the
    previous frame's ("keep_mask_jump")."""
    frames = provenance.get("review_frames") or []
    by_object: dict[tuple[str, int], list[int]] = {}
    for item in frames:
        reason = str(item.get("reason") or "robot_unsupported")
        by_object.setdefault((reason, int(item["object_id"])), []).append(int(item["frame_index"]))
    signals = []
    for (reason, object_id), indices in sorted(by_object.items(), key=lambda entry: (entry[0][1], entry[0][0])):
        start = previous = None
        for frame in sorted(indices):
            if start is None:
                start = previous = frame
                continue
            if frame == previous + 1:
                previous = frame
                continue
            signals.append({"frame_index": start, "reason": reason, "object_id": object_id, "frames": previous - start + 1})
            start = previous = frame
        if start is not None:
            signals.append({"frame_index": start, "reason": reason, "object_id": object_id, "frames": previous - start + 1})
    return signals


def engine_prompt_payload(parsed, width: int, height: int) -> list[dict[str, Any]]:
    """SAM prompts for a whole-episode run: object prompts, then object brushes."""
    payload = [item.model_dump(mode="json") for item in parsed.prompts]
    for correction in parsed.corrections:
        if correction.object_id is not None:
            # Cover the WHOLE stroke with bounded SAM seeds. The full stroke
            # and radius are rasterized exactly at its keyframe after SAM.
            seeds = [
                correction.points[int(index)]
                for index in np.linspace(
                    0,
                    len(correction.points) - 1,
                    min(64, len(correction.points)),
                    dtype=int,
                )
            ]
            payload.append(
                {
                    "object_id": correction.object_id,
                    "member_candidate_id": correction.member_candidate_id,
                    "frame_index": correction.frame_index,
                    "target": correction.target,
                    "points": brush_hints(correction, width, height)
                    if parsed.mode == "object_selection"
                    else [
                        {
                            "x": p.x,
                            "y": p.y,
                            "label": 1 if correction.operation == "add" else 0,
                        }
                        for p in seeds
                    ],
                }
            )
    return payload


def _render_preview(
    root: Path,
    mode: str,
    background: Image.Image,
    frame_count: int,
    fps: float,
    width: int,
    height: int,
    check_lease: Callable[[], None],
    *,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    has_keep: bool = True,
    margin_px: int = 0,
) -> None:
    composite, composite_stream = open_video_writer(
        root / "composite.mp4", fps, width, height
    )
    mask_video, mask_stream = open_video_writer(root / "mask.mp4", fps, width, height)
    background_array = np.asarray(background, dtype=np.uint8)
    seen = 0
    report_progress(
        on_progress,
        stage="write",
        completed=0,
        total=frame_count,
        unit="frames",
        current_item="미리보기 영상 생성",
        force=True,
    )
    try:
        for frame_index, original in enumerate(
            iter_video_arrays(root / "original.mp4")
        ):
            if frame_index >= frame_count:
                break
            replace = read_mask(root, "replace", frame_index, width, height)
            protect = read_mask(root, "protect", frame_index, width, height)
            selected = ~retained_mask(
                mode, protect, replace, has_keep=has_keep, margin_px=margin_px
            )
            output = np.where(selected[:, :, None], background_array, original)
            mask_rgb = np.repeat(
                (selected.astype(np.uint8) * 255)[:, :, None], 3, axis=2
            )
            encode_frame(composite, composite_stream, output)
            encode_frame(mask_video, mask_stream, mask_rgb)
            seen += 1
            report_progress(
                on_progress,
                stage="write",
                completed=seen,
                total=frame_count,
                unit="frames",
                current_item="미리보기 영상 생성",
            )
            if seen % 32 == 0:
                check_lease()
    finally:
        close_video_writer(composite, composite_stream)
        close_video_writer(mask_video, mask_stream)
    if seen != frame_count:
        raise SegmentationError("Preview rendering lost source frames")


def canonical_hash(value: Any) -> str:
    encoded = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


def read_manifest(root: Path) -> dict[str, Any]:
    try:
        value = json.loads(
            read_regular_bytes(root / "manifest.json", max_bytes=MAX_MANIFEST_BYTES)
        )
    except Exception as exc:
        raise SegmentationError("Preview manifest is unavailable") from exc
    if not isinstance(value, dict):
        raise SegmentationError("Preview manifest is invalid")
    return value


def _preview_artifact_manifest(root: Path, *, remember: bool = False) -> dict[str, Any]:
    """Every preview file but manifest.json, read again, in path order
    (``remember`` keeps the digests for the published fingerprint)."""
    try:
        manifest = fresh_tree_manifest(
            root,
            order="path",
            exclude_names=frozenset({"manifest.json"}),
            include_files=True,
            remember=remember,
        )
    except ContentIntegrityError as exc:
        raise SegmentationError("Preview artifact is unsafe") from exc
    files = manifest.pop("files")
    return {
        **manifest,
        "file_sha256": {relative: digest for relative, (_, digest) in files.items()},
    }


def _reuse_preview(
    root: Path, recipe_hash: str, fingerprint: str, preview_id: str
) -> dict[str, Any]:
    manifest = read_manifest(root)
    if (
        manifest.get("preview_id") != preview_id
        or manifest.get("recipe_hash") != recipe_hash
        or manifest.get("fingerprint") != fingerprint
        or manifest.get("artifacts") != _preview_artifact_manifest(root)
    ):
        raise SegmentationError("Preview output conflicts with an earlier attempt")
    return _preview_result(manifest, dataset_content_fingerprint(root, reuse_file_digests=True), reused=True)


def review_signal_counts(signals: Any) -> dict[str, int]:
    """Review signals per reason. The result keeps them, so a batch's summary
    polls read these few counts instead of every signal (up to one per frame)."""
    counts: dict[str, int] = {}
    for signal in signals if isinstance(signals, list) else []:
        reason = signal.get("reason") if isinstance(signal, dict) else None
        if isinstance(reason, str):
            counts[reason] = counts.get(reason, 0) + 1
    return counts


def _preview_result(
    manifest: dict[str, Any], artifact_fingerprint: str, *, reused: bool = False
) -> dict[str, Any]:
    provenance = manifest["model"]
    model = str(provenance.get("model") or provenance.get("engine") or "SAM 3.1")
    file_hashes = manifest["artifacts"]["file_sha256"]
    return {
        "preview_id": manifest["preview_id"],
        "recipe_hash": manifest["recipe_hash"],
        "fingerprint": manifest["fingerprint"],
        "frame_count": manifest["frame_count"],
        "model": model,
        "model_provenance": provenance,
        "mask_input_hash": manifest.get("mask_input_hash"),
        "candidates": provenance.get("candidates", []),
        "selection_required": manifest.get("selection_required", False),
        "review_signals": manifest.get("review_signals", []),
        "review_signal_counts": review_signal_counts(manifest.get("review_signals", [])),
        "review_warnings": manifest.get("review_signals", []),
        "review_blocked": manifest.get("review_blocked", False),
        "object_coverage": manifest.get("object_coverage", []),
        "render_mode": manifest["spec"].get("render_mode", "image"),
        "artifact_fingerprint": artifact_fingerprint,
        "artifact_hashes": {
            name: file_hashes[name]
            for name in file_hashes
            if name in ("original.mp4", "composite.mp4", "mask.mp4", "overlay.json")
            or name.startswith("candidate-")
        },
        "reused": reused,
    }


def preview_directory(settings: Settings, preview_id: str) -> Path:
    preview_id = str(UUID(preview_id))
    root = settings.jobs_root / "segmentation"
    path = root / preview_id
    if root.is_symlink() or path.is_symlink():
        raise ValueError("미리보기 경로가 올바르지 않습니다.")
    return path


def verified_preview(
    database: Database,
    settings: Settings,
    preview_id: str,
    *,
    verify_source: bool = True,
    verify_artifacts: bool = True,
    artifact_fingerprint: Callable[[], str] | None = None,
):
    """A finished preview and its result. ``verify_artifacts=False`` skips
    hashing the preview files: requests use it before queueing a job that
    verifies them again before reading them. ``artifact_fingerprint`` gives
    the files' fingerprint from the caller (tree_fingerprints, several
    previews at once) instead of hashing them here."""
    job = database.get_job(preview_id)
    if job["kind"] != "segmentation.preview" or job["status"] != "succeeded":
        raise ValueError("완료된 미리보기가 필요합니다.")
    result = job["result"]
    path = preview_directory(settings, preview_id)
    if not result or (
        verify_artifacts
        and result.get("artifact_fingerprint")
        != (
            artifact_fingerprint()
            if artifact_fingerprint is not None
            else dataset_content_fingerprint(path, reuse_file_digests=True)
        )
    ):
        raise ValueError("미리보기 파일이 변경되었습니다. 다시 생성하세요.")
    provenance = result.get("model_provenance") or {}
    if (
        provenance.get("engine") == "sam3.1-multiplex"
        and "candidates" not in provenance
    ):
        raise ValueError(
            "객체 선택 이전 버전의 미리보기입니다. 새 미리보기를 생성하세요."
        )
    from datasetui.segmentation.source import load_source

    if verify_source:
        load_source(
            database,
            settings,
            job["payload"]["spec"]["dataset_id"],
            result["fingerprint"],
        )
    return effective_preview_job(job), result


def verify_approval(
    database: Database,
    settings: Settings,
    *,
    preview_id: str,
    profile_id: str,
    approval_token: str,
    verify_source: bool = True,
    verify_artifacts: bool = True,
):
    job, result = verified_preview(
        database,
        settings,
        preview_id,
        verify_source=verify_source,
        verify_artifacts=verify_artifacts,
    )
    if result.get("selection_required"):
        raise ValueError("객체 후보 선택이 완료되지 않았습니다.")
    if result.get("review_blocked"):
        raise ValueError(
            "영상 전체에서 대상 영역이 비어 있습니다. 프롬프트를 보정하세요."
        )
    if job["profile_id"] != profile_id:
        raise ValueError("미리보기를 만든 프로필로 승인하세요.")
    approval = database.get_segmentation_approval(preview_id, profile_id)
    token_hash = hashlib.sha256(approval_token.encode()).hexdigest()
    if (
        approval is None
        or not secrets.compare_digest(approval["token_hash"], token_hash)
        or approval["artifact_fingerprint"] != result["artifact_fingerprint"]
        or approval["recipe_hash"] != result["recipe_hash"]
    ):
        raise ValueError("현재 미리보기를 승인한 뒤 다시 시도하세요.")
    return job, result


def reuse_masks(
    database, settings, parsed, staging: Path, *, owner_profile_id: str, start_policy: str = "off"
) -> dict:
    from datasetui.segmentation.errors import SegmentationError
    from datasetui.segmentation.paths import safe_regular_path

    # The source was verified by create_preview for parsed.fingerprint, which
    # mask_inputs below requires the earlier preview to share.
    job, result = verified_preview(
        database, settings, str(parsed.source_preview_id), verify_source=False
    )
    if job["profile_id"] != owner_profile_id:
        raise SegmentationError("Mask reuse requires the original preview profile")
    previous = SegmentationSpec.model_validate(job["payload"]["spec"])
    if mask_inputs(previous.model_dump(mode="json")) != mask_inputs(
        parsed.model_dump(mode="json")
    ):
        raise SegmentationError(
            "Mask inputs changed; generate a new segmentation preview"
        )
    root = settings.jobs_root / "segmentation" / str(parsed.source_preview_id)
    manifest = read_manifest(root)
    if parsed.mode == "object_selection":
        from datasetui.segmentation.engine import MIXED_HINT_POLICY

        if manifest.get("model", {}).get("hint_policy") != MIXED_HINT_POLICY:
            raise SegmentationError(
                "혼합 힌트 처리 방식이 변경되었습니다. 기존 마스크 재사용 대신 새로 분할하세요."
            )
    # A preview without a start-mask record was made without start masks
    # ("off"). The API sends an incompatible re-render as a new segmentation;
    # one that reaches this point fails rather than mixing masks.
    from datasetui.segmentation.start_masks import reuse_compatible

    if not reuse_compatible(manifest.get("model", {}).get("start_masks"), start_policy, parsed):
        raise SegmentationError(
            "객체 시작 마스크 방식이 바뀌었습니다. 기존 마스크 재사용 대신 새로 분할하세요."
        )
    for name in (
        "original.mp4",
        *[item["artifact_name"] for item in result.get("candidates", [])],
    ):
        shutil.copyfile(safe_regular_path(root, root / name), staging / name)
    if (root / "scores.json").is_file():
        shutil.copyfile(safe_regular_path(root, root / "scores.json"), staging / "scores.json")
    # With candidates, apply_selection rewrites every replace/protect frame
    # from instances/, so only instances/ is copied. Copies, not links: later
    # stages rewrite these files in place.
    names = (
        ("instances",)
        if manifest["model"].get("candidates")
        else ("replace", "protect", "instances")
    )
    for name in names:
        source = root / name
        if source.is_dir():
            # verified_preview fingerprint rejects symlinks before this copy.
            shutil.copytree(source, staging / name)
    return {**manifest["model"], "mask_cache_source": str(parsed.source_preview_id)}


def _clip_pointer(settings: Settings, parsed, frame_count: int) -> Path:
    """Where the id of the last finished preview of a clip is kept
    (DATASETUI_SEGMENTATION_CLIP_REUSE)."""
    key = canonical_hash(
        {
            "policy": _CLIP_POLICY,
            "dataset_id": str(parsed.dataset_id),
            "fingerprint": parsed.fingerprint,
            "episode_index": parsed.episode_index,
            "video_key": parsed.video_key,
            "frame_count": frame_count,
        }
    )
    return Path(settings.cache_root) / "segmentation-clips" / f"{key}.json"


def remember_clip(settings: Settings, parsed, frame_count: int, preview_id: str) -> None:
    """Note ``preview_id`` as the last finished preview of its clip. Only a
    hint: reuse_earlier_clip checks it against the preview's job record."""
    try:
        write_json_atomic(
            _clip_pointer(settings, parsed, frame_count), {"preview_id": preview_id}
        )
    except OSError as exc:
        LOG.warning("segmentation clip of %s is not kept for reuse: %s", preview_id, exc)


def reuse_earlier_clip(
    database: Database, settings: Settings, parsed, frame_count: int, staging: Path
) -> str | None:
    """Copy original.mp4 of the last finished preview of the same clip into
    ``staging`` instead of encoding it again: the preview's job record
    must name the same dataset revision, episode, camera and frame count, and
    the file is hashed while it is copied against the sha256 that record
    keeps from its publication. The preview's id, or None (nothing copied).
    """
    pointer = _clip_pointer(settings, parsed, frame_count)
    if not pointer.is_file():
        return None
    try:
        earlier = str(json.loads(read_regular_bytes(pointer, max_bytes=4096))["preview_id"])
        job = database.get_job(earlier)
        root = preview_directory(settings, earlier)
    except (CurationTransformError, LookupError, TypeError, ValueError) as exc:
        LOG.warning("segmentation clip pointer %s is not usable: %s", pointer.name, exc)
        return None
    spec = (job.get("payload") or {}).get("spec") or {}
    result = job.get("result") or {}
    digest = (result.get("artifact_hashes") or {}).get("original.mp4")
    if (
        job["kind"] != "segmentation.preview"
        or job["status"] != "succeeded"
        or str(spec.get("dataset_id")) != str(parsed.dataset_id)
        or spec.get("episode_index") != parsed.episode_index
        or spec.get("video_key") != parsed.video_key
        or result.get("fingerprint") != parsed.fingerprint
        or result.get("frame_count") != frame_count
        or not isinstance(digest, str)
    ):
        return None
    try:
        size = safe_regular_path(root, root / "original.mp4").stat().st_size
        copy_verified_files(root, staging, {"original.mp4": (size, digest)})
    except (OSError, SegmentationError) as exc:
        (staging / "original.mp4").unlink(missing_ok=True)
        LOG.warning("segmentation clip of %s was not reused: %s", earlier, exc)
        return None
    return earlier


def resolve_preview_spec(database, settings, spec, *, on_bytes=None):
    if spec.get("fingerprint"):
        return spec
    from datasetui.segmentation.frames import read_snapshot_frame
    from datasetui.segmentation.source import load_source

    parsed = PendingPreviewSpec.model_validate(spec)

    def verify():
        read_snapshot_frame(
            database,
            settings,
            str(parsed.dataset_id),
            str(parsed.frame_token),
            parsed.episode_index,
            parsed.video_key,
            0,
            verify_only=True,
        )

    verify()
    _, source = load_source(
        database, settings, str(parsed.dataset_id), on_bytes=on_bytes
    )
    verify()
    result = parsed.model_dump(mode="json", exclude={"frame_token"})
    result["fingerprint"] = source.segmentation_fingerprint
    return result


def effective_preview_job(job):
    """The job with the fingerprint its run verified put into the spec when the
    request had none. The stored job is not changed."""
    spec = job["payload"]["spec"]
    if spec.get("fingerprint") or not job.get("result"):
        return job
    spec = {key: value for key, value in spec.items() if key != "frame_token"}
    spec["fingerprint"] = job["result"]["fingerprint"]
    return {**job, "payload": {**job["payload"], "spec": spec}}
