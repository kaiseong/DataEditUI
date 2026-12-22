"""SAM 3.1 inference engine and its progress/engine factories."""

from __future__ import annotations

import hashlib
import hmac
import importlib.metadata
import json
import logging
import os
import re
import shutil
import stat
import threading
import time
import traceback
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.content_integrity import (
    digest_store_path,
    record_file_sha256,
    recorded_file_sha256,
)
from datasetui.segmentation.contract import PromptPoint, RegionPrompt, SegmentationSpec


def estimated_sam_passes(parsed: SegmentationSpec) -> int:

    groups: dict[Any, list[Any]] = {}
    for index, prompt in enumerate(parsed.prompts):
        groups.setdefault(prompt.object_id or f"p{index}", []).append(prompt)
    for correction in parsed.corrections:
        if correction.object_id in groups:
            groups[correction.object_id].append(groups[correction.object_id][0])
    return _expected_passes(groups) if groups else 1


def engine_progress(engine: Any, progress: Any) -> dict[str, Any]:
    """Forward SAM frame progress when the engine supports it (fixtures may not)."""
    import inspect

    try:
        accepts = "on_progress" in inspect.signature(engine.propagate).parameters
    except (TypeError, ValueError):
        accepts = False
    if not accepts or progress is None:
        return {}

    return {"on_progress": progress}


def default_engine(settings: Settings, *, mixed_spatial: bool = False) -> Any:

    return Sam3Engine(settings, mixed_spatial=mixed_spatial)


SAM3_UPSTREAM_COMMIT = "660a5e9e1b8b4c02c0ad97229b88a09a6e4ff5b7"


MIXED_HINT_POLICY = "instance-box-points-grounding-identity-v3"
# Frames the pinned detector grounds in one batch (builder default 16). Four
# frames peak at 20.0 GB instead of 31.8 GB on a 1632-frame track at the same
# speed, so long episodes fit on a GPU that other programs use too. Results are
# not bit-identical to 16: bf16 batching moved 36 of 1632 frames of a
# low-confidence object (occlusion, leaving the view); the rest kept IoU 0.9985.
DETECTION_BATCH_FRAMES = 4
# A tracking stream response shares the positional encodings of its own frame;
# every this many responses all frames are checked.
POS_ENC_SWEEP_RESPONSES = 32
# Concurrent tracks kept after the first grounding for objects without chosen pieces.
# The builder allows 16; every live track holds per-frame memory for the whole clip.
UNCAPPED_OBJECT_LIMIT_ENV = "DATASETUI_SAM3_UNCAPPED_OBJECT_LIMIT"
DEFAULT_UNCAPPED_OBJECT_LIMIT = 6


def uncapped_object_limit() -> int:
    """Track cap for objects without chosen pieces (env override, builder's limit at most)."""
    try:
        value = int(os.environ.get(UNCAPPED_OBJECT_LIMIT_ENV, DEFAULT_UNCAPPED_OBJECT_LIMIT))
    except ValueError:
        value = DEFAULT_UNCAPPED_OBJECT_LIMIT
    return max(1, value)


# Off by default (not validated on a GPU). When on, an object without chosen
# pieces or a confirmed mask is grounded with the bounded cap above instead of
# the builder's 16, so a low text threshold cannot admit 16 tracks at the first
# grounding (the later cap never goes below what the grounding admitted).
# Objects with chosen pieces keep the unlimited grounding.
CAP_FIRST_GROUNDING_ENV = "DATASETUI_SAM3_CAP_FIRST_GROUNDING"


def cap_first_grounding() -> bool:
    return os.environ.get(CAP_FIRST_GROUNDING_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


# On by default: upstream "masklet confirmation" hides a track until it was
# matched to a detection on 3 consecutive frames, so a chosen object visible in
# the frame sample can stay empty on the first frames of the episode result (its
# raw masks are not empty). When on, the members re-identified from chosen
# candidates are marked CONFIRMED right after re-identification (before any
# propagation) and again right before the final stream; other tracks keep
# upstream's rule. Off = upstream's rule for every track. A re-render
# (source_preview_id) keeps its source's masks either way (only the track cache
# key follows the switch).
CONFIRM_CHOSEN_ENV = "DATASETUI_SAM3_CONFIRM_CHOSEN"
CHOSEN_CONFIRMATION_POLICY = "chosen-confirm-v1"
CHOSEN_CONFIRMATION_OFF = "off"


def confirm_chosen() -> bool:
    return os.environ.get(CONFIRM_CHOSEN_ENV, "1").strip().lower() in {"1", "true", "yes", "on"}


def chosen_confirmation_policy() -> str:
    return CHOSEN_CONFIRMATION_POLICY if confirm_chosen() else CHOSEN_CONFIRMATION_OFF


def confirms_chosen(items) -> bool:
    """Whether one object's prompts (engine order) start from chosen candidates.

    The same test the session makes: a confirmed mask or a fixed region replaces
    the chosen candidates (_anchor_keyframes, _fixed_keyframes), and robot /
    keep-model objects are not SAM sessions. Prompts are dicts or RegionPrompts.
    """
    def get(item, name):
        return item.get(name) if isinstance(item, dict) else getattr(item, name, None)

    if not items or any(get(item, "anchor_sha256") for item in items):
        return False
    if any(get(item, "source") in ("robot_body", "keep_model") for item in items):
        return False
    if next((get(item, "tracking") for item in items if get(item, "tracking")), None) == "fixed":
        return False
    return bool(get(items[0], "selected_candidates"))
# Confirmed masks ("anchors", segmentation/anchors.py). A text detection belongs
# to the confirmed object when at least this share of it lies inside the mask
# (a fixed object: inside its Box), since SAM may split the same thing into
# different pieces inside a video.
ANCHOR_INSIDE_FRACTION = 0.5
# The pieces inside a confirmed mask must cover at least this share of it;
# otherwise tracking the whole confirmed mask is the better start (for a robot
# arm whose two inside pieces covered 8.8%, the mask's own track reached IoU 0.89).
ANCHOR_MIN_COVERAGE = 0.5
# SAM never assigns this id; it names a track made from a confirmed mask alone.
ANCHOR_SAM_ID = 9999


_SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")


_TARGETS = ("replace", "protect")


logger = logging.getLogger("datasetui.sam3")


_BUILD_LOCK = threading.Lock()


# A dedicated GPU worker (rq SimpleWorker, no per-job fork) may keep one loaded
# predictor and the identity of the checkpoint it already verified.
_CACHE_LOCK = threading.Lock()


_CACHED_PREDICTOR: dict[str, Any] = {}


_VERIFIED_CHECKPOINTS: dict[tuple, str] = {}


def _reuse_predictor() -> bool:
    return os.environ.get("DATASETUI_SAM3_REUSE_PREDICTOR", "").strip() == "1"


class Sam3UnavailableError(RuntimeError):
    """SAM 3.1 cannot safely run with the configured local runtime."""


class Sam3InferenceError(RuntimeError):
    """SAM 3.1 returned incomplete or malformed inference output."""


class Sam3PromptMatchError(Sam3InferenceError):
    """Allowlisted guidance failure, never an arbitrary predictor exception."""

    def __init__(self, object_id, matches):
        detail = (
            "일치하는 후보가 없습니다"
            if matches == 0
            else "일치하는 후보가 여러 개입니다"
        )
        super().__init__(
            f"객체 {object_id or '?'}: 텍스트·Box로 찾은 대상과 포함점이 "
            f"하나의 객체로 연결되지 않습니다 ({detail}). "
            "텍스트와 라벨이 같은 대상을 가리키도록 보정하세요. "
            "Point·Box·Brush만 사용하려면 이 객체의 Instruction에서 텍스트를 지우세요."
        )


class Sam3CandidateMatchError(Sam3PromptMatchError):
    """A selected Instruction candidate could not be found again by its mask."""

    def __init__(self, object_id, candidate_id, matches):
        detail = (
            "같은 마스크의 후보가 없습니다"
            if matches == 0
            else "같은 마스크의 후보가 여러 개입니다"
        )
        Sam3InferenceError.__init__(
            self,
            f"객체 {object_id or '?'}: 선택한 후보 {candidate_id}를 다시 찾지 못했습니다 "
            f"({detail}). 이 객체의 탐지 프레임에서 후보 찾기를 다시 실행해 "
            "후보를 새로 선택하세요.",
        )


class Sam3Engine:
    def __init__(self, settings: Settings, *, mixed_spatial: bool = False):
        self.settings = settings
        self.mixed_spatial = mixed_spatial

    def propagate(
        self,
        *,
        video_path: Path,
        prompts: list[dict[str, Any]],
        frame_count: int,
        output_dir: Path,
        check_lease: Callable[[], None],
        on_progress: Callable[[dict[str, Any]], None] | None = None,
        anchor_masks: dict[str, np.ndarray] | None = None,
    ) -> dict[str, Any]:
        """`anchor_masks` ({digest: mask}) are start masks held in memory for this
        run (start_masks.py); other anchor digests are read from their files."""
        if (
            isinstance(frame_count, bool)
            or not isinstance(frame_count, int)
            or frame_count < 1
            or frame_count > self.settings.segmentation_max_frames
        ):
            raise ValueError("frame count exceeds the configured segmentation limit")
        if not 1 <= len(prompts) <= 132:
            raise ValueError(
                "segmentation requires bounded prompts and keyframe corrections"
            )
        if video_path.is_symlink() or not video_path.is_file():
            raise ValueError("segmentation video is unavailable")

        normalized_prompts = [RegionPrompt.model_validate(prompt) for prompt in prompts]
        if any(prompt.frame_index >= frame_count for prompt in normalized_prompts):
            raise ValueError("prompt frame is outside the requested video range")

        checkpoint, checkpoint_sha256 = self._verified_checkpoint(check_lease)
        target_directories = _prepare_output_directories(output_dir)
        check_lease()
        reuse = _reuse_predictor()
        key = f"{checkpoint}:{checkpoint_sha256}"
        predictor = None
        with _CACHE_LOCK:
            cached = list(_CACHED_PREDICTOR.items())
            _CACHED_PREDICTOR.clear()
        for cached_key, cached_predictor in cached:
            if reuse and cached_key == key:
                predictor = cached_predictor
            else:
                try:
                    cached_predictor.shutdown()
                except Exception:
                    logger.error("failed to shut down a stale SAM 3.1 predictor")
        if predictor is None:
            predictor = _build_predictor(checkpoint)
        succeeded = False
        try:
            result = _propagate_masks(
                predictor=predictor,
                video_path=video_path,
                prompts=normalized_prompts,
                frame_count=frame_count,
                target_directories=target_directories,
                checkpoint_sha256=checkpoint_sha256,
                check_lease=check_lease,
                mixed_spatial=self.mixed_spatial,
                candidate_masks=_load_candidate_masks(self.settings, normalized_prompts),
                candidate_sources=_candidate_mask_sources(self.settings, normalized_prompts),
                anchor_masks={
                    **_load_anchor_masks(
                        self.settings,
                        [p for p in normalized_prompts if p.anchor_sha256 not in (anchor_masks or {})],
                    ),
                    **(anchor_masks or {}),
                },
                on_progress=on_progress,
            )
            succeeded = True
            return result
        except BaseException as exc:
            # The propagating traceback keeps every failed frame's locals (the
            # job's GPU tensors) alive, so the release below could not return
            # them (~15 GB for one failed job). Drop those locals first.
            traceback.clear_frames(exc.__traceback__)
            raise
        finally:
            kept = False
            if reuse and succeeded:
                try:
                    # Restore the builder's detection gates for the next job.
                    configure = getattr(predictor, "configure_detection_threshold", None)
                    if callable(configure):
                        configure(None)
                    limit_objects = getattr(predictor, "configure_object_limit", None)
                    if callable(limit_objects):
                        limit_objects(None)
                    with _CACHE_LOCK:
                        _CACHED_PREDICTOR[key] = predictor
                    kept = True
                except Exception:
                    logger.error("failed to keep the SAM 3.1 predictor; reloading next job")
            if not kept:
                # Failed or interrupted jobs never leave partial state behind.
                shutdown = getattr(predictor, "shutdown", None)
                if callable(shutdown):
                    try:
                        shutdown()
                    except Exception:
                        logger.error("failed to shut down the SAM 3.1 predictor")
            _release_cached_gpu_memory()

    def _verified_checkpoint(self, check_lease: Callable[[], None]) -> tuple[Path, str]:
        checkpoint = self.settings.sam3_checkpoint
        expected = self.settings.sam3_checkpoint_sha256.strip().lower()
        if checkpoint is None:
            raise Sam3UnavailableError("SAM 3.1 checkpoint is not configured")
        if not _SHA256_PATTERN.fullmatch(expected):
            raise Sam3UnavailableError("SAM 3.1 checkpoint SHA-256 is not configured")
        try:
            metadata = checkpoint.lstat()
        except OSError as exc:
            raise Sam3UnavailableError("SAM 3.1 checkpoint is unavailable") from exc
        if checkpoint.is_symlink() or not stat.S_ISREG(metadata.st_mode):
            raise Sam3UnavailableError("SAM 3.1 checkpoint path is unsafe")
        identity = (
            str(checkpoint),
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_size,
            metadata.st_mtime_ns,
            metadata.st_ctime_ns,
        )
        if _reuse_predictor() and hmac.compare_digest(
            _VERIFIED_CHECKPOINTS.get(identity, ""), expected
        ):
            check_lease()
            return checkpoint, expected
        # Verified earlier by another process (the robot body detection child,
        # a restarted worker) for this exact file identity: no second full read.
        store = digest_store_path(self.settings)
        if hmac.compare_digest(
            recorded_file_sha256(store, checkpoint, metadata) or "", expected
        ):
            check_lease()
            return checkpoint, expected

        digest = hashlib.sha256()
        try:
            descriptor = os.open(checkpoint, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
            try:
                before = os.fstat(descriptor)
                while chunk := os.read(descriptor, 8 * 1024 * 1024):
                    check_lease()
                    digest.update(chunk)
                after = os.fstat(descriptor)
            finally:
                os.close(descriptor)
        except OSError as exc:
            raise Sam3UnavailableError("SAM 3.1 checkpoint could not be read") from exc
        if (
            before.st_dev,
            before.st_ino,
            before.st_size,
            before.st_mtime_ns,
        ) != (
            after.st_dev,
            after.st_ino,
            after.st_size,
            after.st_mtime_ns,
        ):
            raise Sam3UnavailableError("SAM 3.1 checkpoint changed during verification")
        actual = digest.hexdigest()
        if not hmac.compare_digest(actual, expected):
            raise Sam3UnavailableError("SAM 3.1 checkpoint SHA-256 does not match")
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) == identity[1:5]:
            _VERIFIED_CHECKPOINTS[identity] = actual
            if before.st_ctime_ns == after.st_ctime_ns == identity[5]:
                record_file_sha256(store, checkpoint, metadata, actual)
        check_lease()
        return checkpoint, actual


def _release_cached_gpu_memory() -> None:
    """Return a finished job's cached CUDA blocks: an idle worker keeps only the model.

    The caching allocator otherwise holds the largest job's peak (tens of GB)
    for the life of the worker process.
    """
    try:
        import torch
    except (ImportError, OSError):
        return
    try:
        if torch.cuda.is_available():
            import gc

            gc.collect()
            torch.cuda.empty_cache()
    except Exception:
        logger.error("failed to release cached SAM 3.1 GPU memory")


def release_cached_models() -> None:
    """Shut down the SAM 3.1 models a reusing worker keeps between jobs.

    A job that needs the GPU for something else (keep-model training) calls
    this first; the next SAM job builds its predictor again.
    """
    with _CACHE_LOCK:
        cached = list(_CACHED_PREDICTOR.values())
        _CACHED_PREDICTOR.clear()
    for predictor in cached:
        try:
            predictor.shutdown()
        except Exception:
            logger.error("failed to shut down a cached SAM 3.1 predictor")
    try:
        from datasetui.robot_body.detect import shutdown_cached_detector
        from datasetui.robot_body.episode import stop_detection_process

        stop_detection_process()
        shutdown_cached_detector()
    except ImportError:
        pass
    _release_cached_gpu_memory()


def _build_predictor(checkpoint: Path) -> Any:
    # Let freed blocks be reused across sizes; without it a 1.27 GiB request can
    # fail with 3.5 GB reserved but unusable. Read when CUDA first allocates.
    os.environ.setdefault("PYTORCH_ALLOC_CONF", "expandable_segments:True")
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    try:
        import torch
    except (ImportError, OSError) as exc:
        raise Sam3UnavailableError("SAM 3.1 CUDA runtime is not installed") from exc
    if not torch.cuda.is_available():
        raise Sam3UnavailableError("SAM 3.1 requires an available CUDA GPU")
    _verify_runtime_commit()
    try:
        import sam3.model_builder as model_builder
    except (ImportError, OSError) as exc:
        raise Sam3UnavailableError("SAM 3.1 runtime is not installed") from exc
    predictor = None
    try:
        # This pinned upstream builder passes the COMBINED detector+tracker
        # checkpoint to a bare tracker first. Avoid that partial non-strict load;
        # the official final combined model still loads the verified local file.
        with _BUILD_LOCK:
            tracker_builder = model_builder.build_sam3_multiplex_video_model

            def build_uninitialized_tracker(*args, **kwargs):
                kwargs.update(checkpoint_path=None, load_from_HF=False)
                return tracker_builder(*args, **kwargs)

            model_builder.build_sam3_multiplex_video_model = build_uninitialized_tracker
            try:
                predictor = model_builder.build_sam3_multiplex_video_predictor(
                    checkpoint_path=str(checkpoint),
                    use_fa3=False,
                    use_rope_real=False,
                    compile=False,
                    warm_up=False,
                    async_loading_frames=False,
                )
            finally:
                model_builder.build_sam3_multiplex_video_model = tracker_builder
        state = torch.load(
            str(checkpoint), map_location="cpu", weights_only=True, mmap=True
        )
        if isinstance(state, dict) and isinstance(state.get("model"), dict):
            state = state["model"]
        if not isinstance(state, dict):
            raise Sam3UnavailableError("SAM 3.1 checkpoint is not a state dictionary")
        # Upstream uses strict=False at the final load too. Do not accept missing,
        # unexpected, or differently shaped trained weights in production.
        predictor.model.load_state_dict(state, strict=True)
        del state
        return _MultiplexCompatibilityAdapter(predictor)
    except Sam3UnavailableError:
        if predictor is not None:
            _MultiplexCompatibilityAdapter(predictor).shutdown()
        raise
    except Exception as exc:
        if predictor is not None:
            _MultiplexCompatibilityAdapter(predictor).shutdown()
        raise Sam3UnavailableError(
            "SAM 3.1 predictor could not load the verified checkpoint"
        ) from exc


def _clamp_batched_grounding_to_video(model) -> None:
    """Keep the pinned batched detector inside the video when tracking forward.

    It ends the last detection chunk at start + max_frame_num_to_track without
    clamping to the video, so a forward pass that starts after frame 0 with
    max_frame_num_to_track == num_frames indexes past the final frame
    (IndexError) unless num_frames is a multiple of the chunk size. Only those
    calls change; every in-range chunk is unchanged.
    """
    detector = getattr(model, "detector", None)
    original = getattr(detector, "forward_video_grounding_batched_multigpu", None)
    if original is None or getattr(original, "datasetui_clamped", False):
        return

    def clamped(*args, **kwargs):
        limit = kwargs.get("max_frame_num_to_track")
        frames = kwargs.get("num_frames")
        if limit is not None and frames is not None and not kwargs.get("track_in_reverse"):
            start = kwargs.get("propagate_in_video_start_frame_idx") or 0
            kwargs["max_frame_num_to_track"] = min(limit, frames - start)
        return original(*args, **kwargs)

    clamped.datasetui_clamped = True
    detector.forward_video_grounding_batched_multigpu = clamped


def _keep_bucket_conditioning_on_removal(tracker) -> None:
    """Do not orphan the objects that share a bucket with a removed track.

    The pinned multiplex tracker clears a removed object's input frames; when
    that was the bucket's last conditioning frame it calls
    `_reset_tracking_results`, which wipes the inputs of every object still in
    the bucket. Those objects stay listed but have no conditioning frame, and
    the next frame fails with "No points are provided; please add points
    first". Low detection gates admit and drop many short tracks, so this hit
    ordinary previews.

    For a bucket that keeps objects, skip that reset and keep conditioning
    frames where the remaining objects have inputs (the upstream rule), or the
    frames that were conditioning before. Removals that leave other
    conditioning frames, or empty the bucket, are unchanged.
    """
    remove = getattr(tracker, "remove_objects", None)
    reset = getattr(tracker, "_reset_tracking_results", None)
    if remove is None or reset is None or getattr(remove, "datasetui_patched", False):
        return
    keeping: set[int] = set()  # id() of buckets whose objects outlive a removal

    def guarded_reset(inference_state):
        if id(inference_state) in keeping:
            return None
        return reset(inference_state)

    def remove_objects(inference_state, obj_ids, *args, **kwargs):
        removed = set(obj_ids)
        if not [obj for obj in inference_state["obj_ids"] if obj not in removed]:
            return remove(inference_state, obj_ids, *args, **kwargs)
        output = inference_state["output_dict"]
        conditioning_before = list(output["cond_frame_outputs"])
        tracked_before = dict(inference_state["frames_already_tracked"])
        keeping.add(id(inference_state))
        try:
            result = remove(inference_state, obj_ids, *args, **kwargs)
        finally:
            keeping.discard(id(inference_state))
        if not output["cond_frame_outputs"] and inference_state["obj_ids"]:
            survivor_inputs = sorted(
                {
                    frame
                    for inputs in (
                        *inference_state["point_inputs_per_obj"].values(),
                        *inference_state["mask_inputs_per_obj"].values(),
                    )
                    for frame in inputs
                }
                & set(output["non_cond_frame_outputs"])
            )
            for frame in survivor_inputs or conditioning_before:
                out = output["non_cond_frame_outputs"].pop(frame, None)
                if out is None:
                    continue
                output["cond_frame_outputs"][frame] = out
                consolidated = inference_state["consolidated_frame_inds"]
                consolidated["non_cond_frame_outputs"].discard(frame)
                consolidated["cond_frame_outputs"].add(frame)
                for per_object in inference_state["output_dict_per_obj"].values():
                    object_out = per_object["non_cond_frame_outputs"].pop(frame, None)
                    if object_out is not None:
                        per_object["cond_frame_outputs"][frame] = object_out
                if frame in tracked_before:
                    inference_state["frames_already_tracked"][frame] = tracked_before[frame]
        return result

    remove_objects.datasetui_patched = True
    tracker._reset_tracking_results = guarded_reset
    tracker.remove_objects = remove_objects


def _tracked_object_count(predictor, session_id) -> int:
    """Objects the pinned tracker currently holds in `session_id` (0 when unknown).

    `predictor` is a wrapper chain (_CountingPredictor -> adapter -> pinned); the
    session table lives on the pinned predictor.
    """
    node = predictor
    states = None
    for _ in range(6):
        if node is None:
            break
        candidate = getattr(node, "_all_inference_states", None)
        if isinstance(candidate, dict):
            states = candidate
            break
        node = getattr(node, "predictor", None) or getattr(node, "_predictor", None)
    if states is None:
        return 0
    session = states.get(session_id)
    state = session.get("state") if isinstance(session, dict) else None
    metadata = state.get("tracker_metadata") if isinstance(state, dict) else None
    counts = metadata.get("num_obj_per_gpu") if isinstance(metadata, dict) else None
    try:
        return int(sum(int(count) for count in counts)) if counts is not None else 0
    except (TypeError, ValueError):
        return 0


def _tolerate_object_limit_overflow(model) -> None:
    """Let the pinned tracker keep going when it already holds more objects than its limit.

    `_drop_new_det_with_obj_limit` receives `max_num_objects - prev_obj_num` and
    asserts it is not negative. The count can exceed the limit after the limit is
    lowered for a session (members + 2) or when objects are added outside the
    detection path; the right outcome then is to admit no new detection, which
    is what clamping the count to 0 does. In-range calls are unchanged.
    """
    original = getattr(model, "_drop_new_det_with_obj_limit", None)
    if original is None or getattr(original, "datasetui_tolerant", False):
        return

    def tolerant(new_det_fa_inds, det_scores_np, num_to_keep):
        bounded = max(0, min(int(num_to_keep), len(new_det_fa_inds)))
        return original(new_det_fa_inds, det_scores_np, bounded)

    tolerant.datasetui_tolerant = True
    model._drop_new_det_with_obj_limit = tolerant


class _MultiplexCompatibilityAdapter:
    """Narrow fixes for the pinned predictor's unsupported init kwarg/lifecycle."""

    def __init__(self, predictor):
        self.predictor = predictor
        self.closed = False
        self.original_detection_thresholds = None
        self.original_object_limit = None
        self.shared_image_pos_enc: dict[tuple, Any] = {}
        model = getattr(predictor, "model", None)
        if model is not None and hasattr(model, "batched_grounding_batch_size"):
            model.batched_grounding_batch_size = DETECTION_BATCH_FRAMES
        _clamp_batched_grounding_to_video(model)
        tracker = getattr(getattr(predictor, "model", None), "tracker", None)
        # The pinned tracker is a predictor wrapper that forwards attribute
        # lookups to `.model`; its methods call each other on that inner model.
        _keep_bucket_conditioning_on_removal(getattr(tracker, "model", tracker))
        if model is not None:
            _tolerate_object_limit_overflow(model)

    def configure_detection_threshold(self, threshold):
        # Pinned upstream has separate pruning and new-track admission gates.
        # Set both before starting each independent object session.
        if threshold is None and self.original_detection_thresholds is None:
            return  # Existing recipes retain the pinned builder's own defaults.
        names = ("score_threshold_detection", "new_det_thresh", "image_only_det_thresh")
        if self.original_detection_thresholds is None:
            if not all(hasattr(self.predictor.model, name) for name in names):
                raise Sam3UnavailableError("SAM detector threshold contract changed")
            self.original_detection_thresholds = {name: getattr(self.predictor.model, name) for name in names}
        for name in names:
            setattr(self.predictor.model, name,
                    self.original_detection_thresholds[name] if threshold is None else threshold)

    def configure_object_limit(self, limit):
        """Cap concurrently tracked objects for one session; None restores it.

        Every track keeps per-frame memory for the whole video, so a low
        detection gate that admits up to the builder's 16 short-lived tracks
        costs ~9 GB more on a 1632-frame preview.
        """
        model = self.predictor.model
        if limit is None:
            if self.original_object_limit is not None:
                model.max_num_objects = self.original_object_limit
            return
        if self.original_object_limit is None:
            if not hasattr(model, "max_num_objects"):
                raise Sam3UnavailableError("SAM object limit contract changed")
            self.original_object_limit = model.max_num_objects
        model.max_num_objects = min(int(limit), self.original_object_limit)

    def _confirmation_table(self, session_id):
        """The session's masklet-confirmation table as at the pinned commit:
        (status enum, threshold, ids with an entry, status array, count array,
        re-added ids). Upstream replaces the arrays on every frame, so it is
        looked up anew for each use.

        A track that upstream's hotstart removed and a refinement then added
        again is appended to the tracked ids WITHOUT an entry in the arrays
        (add_sam2_new_points, new-object branch; upstream itself writes the
        entry only `if obj_idx < len(status)`): those trailing ids are returned
        apart. Any other shape fails the job (Sam3UnavailableError).

        "The first len(status) ids are the arrays' ids, in order" rests on
        one process (world_size 1: a re-added id is appended at the very end)
        and on refinement that does not remove the object first
        (use_stateless_refinement off, the builder's default); a model that
        says otherwise fails the job the same way."""
        model = self.predictor.model
        try:
            from sam3.model.sam3_video_base import MaskletConfirmationStatus

            if getattr(model, "use_stateless_refinement", False) or int(getattr(model, "world_size", 1)) != 1:
                raise TypeError("the confirmation arrays may not follow the tracked ids' order")
            threshold = int(model.masklet_confirmation_consecutive_det_thresh)
            metadata = self.predictor._all_inference_states[session_id]["state"]["tracker_metadata"]
            table = metadata["rank0_metadata"]["masklet_confirmation"]
            ids = np.asarray(metadata["obj_ids_all_gpu"]).reshape(-1)
            status, count = table["status"], table["consecutive_det_num"]
            if not (isinstance(status, np.ndarray) and isinstance(count, np.ndarray)
                    and status.ndim == 1 and status.shape == count.shape and len(ids) >= len(status)):
                raise TypeError("confirmation arrays do not match the tracked ids")
        except (ImportError, AttributeError, KeyError, TypeError, ValueError) as exc:
            raise Sam3UnavailableError("SAM masklet confirmation contract changed") from exc
        readded = {int(sam_id) for sam_id in ids[len(status):]}
        return MaskletConfirmationStatus, threshold, ids[: len(status)], status, count, readded

    def confirm_objects(self, session_id, sam_ids, *, missing_ok: bool = False) -> bool:
        """Mark `sam_ids` CONFIRMED in the session's masklet-confirmation state.

        Called right after the chosen members are re-identified (before any
        propagation fills upstream's output cache) and again right before the
        final stream: upstream then shows these tracks from the prompt frame on
        instead of after 3 consecutive detection matches. Returns False when
        upstream's confirmation is off (nothing is hidden). A state that is not
        shaped as at the pinned commit, or a track missing from it, fails the
        job (Sam3UnavailableError), like the threshold and object-limit
        contracts; `missing_ok` skips a track that has no entry any more
        (upstream's hotstart removed it during an earlier propagation, whether
        or not a refinement added it again afterwards).
        """
        if getattr(self.predictor.model, "masklet_confirmation_enable", None) is False:
            return False
        status_enum, threshold, ids, status, count, readded = self._confirmation_table(session_id)
        confirmed = int(status_enum.CONFIRMED.value)
        positions = {}
        for sam_id in sam_ids:
            found = np.nonzero(ids == int(sam_id))[0]
            if found.size == 0 and missing_ok:
                continue
            if found.size != 1 or int(sam_id) in readded:
                raise Sam3UnavailableError(
                    f"SAM masklet confirmation contract changed: chosen track {int(sam_id)} is not tracked once"
                )
            positions[int(sam_id)] = int(found[0])
        for position in positions.values():
            status[position] = confirmed
            count[position] = threshold
        return True

    def confirmation_state(self, session_id, sam_ids) -> dict[int, dict[str, Any]]:
        """Read back each track's status and consecutive_det_num: "confirmed",
        "unconfirmed", "removed" when it is no longer tracked, or "readded"
        when it is tracked again without an entry (removed by upstream, then
        added again by a refinement: no confirmation rule applies to it)."""
        status_enum, _, ids, status, count, readded = self._confirmation_table(session_id)
        names = {int(member.value): member.name.lower() for member in status_enum}
        states: dict[int, dict[str, Any]] = {}
        for sam_id in sam_ids:
            found = np.nonzero(ids == int(sam_id))[0]
            if found.size > 1 or (found.size and int(sam_id) in readded):
                raise Sam3UnavailableError(
                    f"SAM masklet confirmation contract changed: chosen track {int(sam_id)} is tracked twice"
                )
            if found.size == 0:
                states[int(sam_id)] = {
                    "status": "readded" if int(sam_id) in readded else "removed",
                    "consecutive_det_num": None,
                }
                continue
            value = int(status[found[0]])
            states[int(sam_id)] = {
                "status": names.get(value, str(value)),
                "consecutive_det_num": int(count[found[0]]),
            }
        return states

    def _share_image_pos_enc(self, session_id, frame_index: int | None = None) -> bool:
        """Store one copy of the image positional encoding per session.

        The pinned tracker keeps it in every frame's output although it depends
        only on the image size (it already does this for `maskmem_pos_enc`):
        ~4 GB on a 1632-frame preview. A frame's tensor is swapped only when
        `torch.equal` to the shared copy, so every value read stays the same.

        ``frame_index`` checks only that frame's outputs (the ones a stream
        response just added) instead of every frame so far; returns whether
        any were found.
        """
        session = self.predictor._all_inference_states.get(session_id, {})
        tracker_states = session.get("state", {}).get("sam2_inference_states", ())
        if not tracker_states:
            return False
        import torch

        found = False
        for tracker_state in tracker_states:
            containers = [
                tracker_state.get("output_dict", {}),
                *tracker_state.get("output_dict_per_obj", {}).values(),
            ]
            for container in containers:
                for kind in ("cond_frame_outputs", "non_cond_frame_outputs"):
                    outputs = container.get(kind, {})
                    if frame_index is None:
                        frame_outputs = outputs.values()
                    else:
                        out = outputs.get(frame_index)
                        frame_outputs = () if out is None else (out,)
                    for out in frame_outputs:
                        value = out.get("image_pos_enc")
                        if not torch.is_tensor(value):
                            continue
                        found = True
                        key = (session_id, tuple(value.shape), value.dtype, value.device)
                        shared = self.shared_image_pos_enc.get(key)
                        if shared is value:
                            continue
                        if shared is None:
                            self.shared_image_pos_enc[key] = out["image_pos_enc"] = value.clone()
                        elif torch.equal(shared, value):
                            out["image_pos_enc"] = shared
        return found

    def handle_request(self, request):
        if request.get("type") == "close_session":
            session_id = request.get("session_id")
            self.shared_image_pos_enc = {
                key: value
                for key, value in self.shared_image_pos_enc.items()
                if key[0] != session_id
            }
        if request.get("type") != "start_session":
            if (
                request.get("type") == "add_prompt"
                and request.get("points") is not None
            ):
                session = self.predictor._all_inference_states.get(
                    request.get("session_id"), {}
                )
                state = session.get("state", {})
                # Pinned _build_sam2_output erroneously returns {} for a frame
                # absent from this map, discarding VALID refined mask logits.
                # Point-only sessions have no prior VG cache. Empty containers
                # permit its normal merge; no image/mask predictions are added.
                cache = state.setdefault("cached_frame_outputs", {})
                for index in range(int(state.get("num_frames", 0))):
                    cache.setdefault(index, {})
            return self.predictor.handle_request(request)
        if request.get("offload_state_to_cpu", False):
            raise Sam3InferenceError(
                "Pinned multiplex model does not support state offload"
            )
        state = self.predictor.model.init_state(
            resource_path=request["resource_path"],
            offload_video_to_cpu=request.get("offload_video_to_cpu", False),
            async_loading_frames=self.predictor.async_loading_frames,
        )
        session_id = request.get("session_id") or str(uuid.uuid4())
        now = time.time()
        self.predictor._all_inference_states[session_id] = {
            "state": state,
            "session_id": session_id,
            "start_time": now,
            "last_use_time": now,
        }
        return {"session_id": session_id}

    def handle_stream_request(self, request):
        session = self.predictor._all_inference_states.get(
            request.get("session_id"), {}
        )
        count = session.get("state", {}).get("num_frames")
        if (
            request.get("propagation_direction", "both") == "both"
            and count
            and request.get("start_frame_index") == count - 1
        ):
            # The pinned action-history parser treats a propagation begun at an
            # endpoint as complete. Start at the LAST endpoint backwards, not
            # forwards (which would process only its single conditioning frame).
            requests = [
                {**request, "propagation_direction": "backward"},
                {**request, "propagation_direction": "forward"},
            ]
        else:
            requests = [request]
        session_id = request.get("session_id")
        for part in requests:
            for position, response in enumerate(self.predictor.handle_stream_request(part)):
                # Each response adds its frame's outputs: check just those.
                # Every pass's first response, every POS_ENC_SWEEP_RESPONSES-th
                # one and a response whose frame has no outputs check all
                # frames, so prompt frames and any other new output are still
                # shared. A pass still costs about frames^2 /
                # POS_ENC_SWEEP_RESPONSES checks: quadratic, but that many
                # times fewer than checking all frames on every response.
                frame_index = _stream_frame_index(response)
                if (
                    position % POS_ENC_SWEEP_RESPONSES == 0
                    or frame_index is None
                    or not self._share_image_pos_enc(session_id, frame_index)
                ):
                    self._share_image_pos_enc(session_id)
                yield response
        self._share_image_pos_enc(session_id)

    def shutdown(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.predictor.shutdown()
        finally:
            context = getattr(self.predictor, "bf16_context", None)
            if context is not None:
                context.__exit__(None, None, None)


def _verify_runtime_commit() -> None:
    installed_commit = os.environ.get("DATASETUI_SAM3_COMMIT", "").strip().lower()
    if not installed_commit:
        try:
            direct_url = importlib.metadata.distribution("sam3").read_text(
                "direct_url.json"
            )
            document = json.loads(direct_url or "{}")
            installed_commit = str(
                document.get("vcs_info", {}).get("commit_id", "")
            ).lower()
        except (importlib.metadata.PackageNotFoundError, OSError, ValueError):
            installed_commit = ""
    if installed_commit != SAM3_UPSTREAM_COMMIT:
        raise Sam3UnavailableError(
            "SAM 3.1 runtime does not match the pinned upstream commit"
        )


def _propagate_masks(
    *,
    predictor: Any,
    video_path: Path,
    prompts: list[RegionPrompt],
    frame_count: int,
    target_directories: dict[str, Path],
    checkpoint_sha256: str,
    check_lease: Callable[[], None],
    mixed_spatial: bool = False,
    candidate_masks=None,
    anchor_masks=None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    candidate_sources=None,
) -> dict[str, Any]:
    dimensions: tuple[int, int] | None = None
    grouped: dict[int, list[RegionPrompt]] = {}
    for index, prompt in enumerate(prompts):
        grouped.setdefault(prompt.object_id or index + 33, []).append(prompt)
    tracker = None
    if on_progress is not None:
        tracker = _StreamProgress(on_progress, frame_count, _expected_passes(grouped), len(grouped))
        predictor = _CountingPredictor(predictor, tracker)
    candidates: dict[str, dict[str, Any]] = {}
    output_root = next(iter(target_directories.values())).parent
    instances = output_root / "instances"
    instances.mkdir(exist_ok=True)
    fallbacks: list[dict[str, Any]] = []
    anchor_checks: list[dict[str, Any]] = []
    # Objects started from chosen candidates: their members, whether they were
    # confirmed, and their area on the prompt frame (review signal).
    confirm_policy = chosen_confirmation_policy()
    confirm_objects = (
        getattr(predictor, "confirm_objects", None)
        if confirm_policy == CHOSEN_CONFIRMATION_POLICY
        else None
    )
    chosen_records: list[dict[str, Any]] = []
    # SAM's per-frame object scores, for the review overlay (scores.json).
    track_scores: dict[tuple[int, int, int], float] = {}
    best_scores: dict[tuple[int, int], float] = {}
    anchor_masks = anchor_masks or {}
    for group_number, (group_id, keyframes) in enumerate(grouped.items(), start=1):
        anchors, mode = _group_anchors(keyframes)
        region_box = None
        if mode == "fixed":
            # Camera-attached (a wrist camera's gripper): found on every frame,
            # only inside the object's Labeling Box; it may change shape there.
            # Confirmed masks only fix their own frames (enforced after tracking).
            region_box, keyframes = _fixed_keyframes(group_id, keyframes)
        elif anchors:
            keyframes = _anchor_keyframes(keyframes, anchors, anchor_masks, mode, mixed_spatial)
        for attempt in range(2):
            retry = False
            prompt = keyframes[0]
            if tracker is not None:
                tracker.group = group_number
            check_lease()
            session_id: str | None = None
            detection_scores = {}
            threshold = prompt.confidence_threshold if prompt.text else None
            configure = getattr(predictor, "configure_detection_threshold", None)
            if callable(configure):
                # Chosen candidates passed the threshold when they were selected.
                # Re-identifying them (re-encoded clip, other frames) must not fail
                # on small score jitter; identity is decided by mask IoU instead.
                configure(
                    _reidentify_threshold(threshold)
                    if threshold is not None
                    and (prompt.selected_candidates or prompt.anchor_sha256)
                    else threshold
                )
            limit_objects = getattr(predictor, "configure_object_limit", None)
            if callable(limit_objects):
                # The first grounding must see every detection: a chosen piece
                # can score lower than unrelated ones (pieces inside a confirmed
                # mask have ranked 9th and 12th of 16).
                limit_objects(
                    uncapped_object_limit()
                    if cap_first_grounding()
                    and not prompt.selected_candidates
                    and not prompt.anchor_sha256
                    else None
                )
            try:
                started = predictor.handle_request(
                    {
                        "type": "start_session",
                        "resource_path": str(video_path),
                        "offload_video_to_cpu": True,
                    }
                )
                session_id = _session_id(started)
                # Upstream's confirmation is on (the first confirmation said so).
                upstream_confirms: list[bool] = []

                def confirm_members(sam_ids, session_id=session_id, upstream_confirms=upstream_confirms):
                    # Right after re-identification, before any propagation fills
                    # upstream's output cache (a prime is a full propagation that
                    # hides and caches out UNCONFIRMED tracks; a later partial pass
                    # serves unrefined members from that cache).
                    if callable(confirm_objects) and sam_ids:
                        upstream_confirms.append(bool(confirm_objects(session_id, sorted(set(sam_ids)))))

                prompted, explicit_ids = _add_initial_prompt(
                    predictor,
                    session_id,
                    prompt,
                    frame_count,
                    check_lease,
                    mixed_spatial=mixed_spatial,
                    reference_masks={**(candidate_masks or {}), **anchor_masks},
                    region_box=region_box,
                    confirm_members=confirm_members,
                )
                grounding_masks =prompted.get("grounding_masks", {}) if isinstance(prompted, dict) else {}
                for sam_id, grounding_mask in grounding_masks.items():
                    _write_mask(output_root / f"grounding-{group_id}-{sam_id}.png", grounding_mask)
                matching_object_ids = (
                    explicit_ids
                    if explicit_ids is not None
                    else (None if prompt.text else _prompt_object_ids(prompted))
                )
                member_ids = prompted.get("member_ids", {}) if isinstance(prompted, dict) else {}
                # Members re-identified from the candidates chosen in the sample
                # (not the members of a confirmed mask or a fixed region).
                chosen_refs = {ref.candidate_id: ref for ref in prompt.selected_candidates}
                chosen_members = {key: int(value) for key, value in member_ids.items() if key in chosen_refs}
                if callable(limit_objects):
                    # A chosen group keeps its members plus re-entry tracks that are
                    # never visible together with them; other objects get a bounded
                    # stray-track cap (16 concurrent tracks over 1632 frames take
                    # ~48 GB). Never below what the grounding already admitted: the
                    # pinned planner asserts when tracked objects exceed the limit
                    # (a text at threshold 0.1 can admit 4-8 tracks against a cap of 3).
                    desired = len(set(member_ids.values())) + 2 if member_ids else uncapped_object_limit()
                    limit_objects(max(desired, _tracked_object_count(predictor, session_id)))
                refined_ids = set(prompted.get("refined_ids", [])) if isinstance(prompted, dict) else set()
                if threshold is not None and not member_ids and (prompt.points or prompt.box is not None):
                    refined_ids.update(explicit_ids or ())
                if threshold is not None:
                    detection_scores = _detection_scores(prompted)
                    gate = _reidentify_threshold(threshold) if member_ids else threshold
                    eligible = {key for key, value in detection_scores.items() if value >= gate}
                    matching_object_ids = eligible if matching_object_ids is None else matching_object_ids & eligible
                    # A text-only object may be outside the camera on its prompt
                    # frame (other episodes re-detect from frame 0). Let tracks the
                    # detector admits later (new_det_thresh == threshold) qualify.
                    if not matching_object_ids and not (
                        prompt.text and not member_ids and len(keyframes) == 1
                    ):
                        from datasetui.segmentation.errors import SegmentationGuidanceError
                        raise SegmentationGuidanceError(
                            f"객체 {group_id}: 최소 SAM 탐지 점수 {threshold:.2f} 이상인 후보가 없습니다. 문구나 기준을 조정하세요.")
                # Corrections belong to the same predictor session/object. Apply every
                # keyframe before propagating once; never union an old track with its
                # correction from an independent inference session.
                correction_ids = (
                    explicit_ids
                    if explicit_ids is not None
                    else _prompt_object_ids(prompted)
                )
                if threshold is not None:
                    correction_ids &= matching_object_ids
                requires_selection = not bool(member_ids) and (bool(prompt.text) or len(correction_ids) > 1)
                if len(keyframes) > 1 and (
                    prompt.text or (prompt.box is not None and not mixed_spatial)
                ):
                    _prime_semantic_track(
                        predictor, session_id, prompt.frame_index, frame_count, check_lease
                    )
                prompted_frames = {prompt.frame_index}
                for keyframe in keyframes[1:]:
                    if member_ids:
                        member = _selected_member(member_ids, keyframe.member_candidate_id)
                        request = _instance_prompt_request(session_id, keyframe, member)
                        request["clear_old_points"] = keyframe.frame_index not in prompted_frames
                        predictor.handle_request(request)
                        refined_ids.add(member)
                        prompted_frames.add(keyframe.frame_index)
                        continue
                    if threshold is not None and not member_ids:
                        # Cross-episode reuse has no durable instance IDs. Resolve
                        # each correction geometrically without dropping its peers.
                        member = _resolve_correction_object(predictor, session_id, prompt,
                            keyframe, frame_count, check_lease)
                        if member not in matching_object_ids:
                            raise Sam3PromptMatchError(group_id, 0)
                        request = _instance_prompt_request(session_id, keyframe, member)
                        request["clear_old_points"] = keyframe.frame_index not in prompted_frames
                        predictor.handle_request(request)
                        refined_ids.add(member)
                        prompted_frames.add(keyframe.frame_index)
                        continue
                    if len(correction_ids) != 1:
                        correction_ids = {
                            _resolve_correction_object(
                                predictor,
                                session_id,
                                prompt,
                                keyframe,
                                frame_count,
                                check_lease,
                            )
                        }
                        matching_object_ids = correction_ids
                    request = _instance_prompt_request(
                        session_id, keyframe, next(iter(correction_ids))
                    )
                    if mixed_spatial:
                        request["clear_old_points"] = (
                            keyframe.frame_index not in prompted_frames
                        )
                        prompted_frames.add(keyframe.frame_index)
                    matching_object_ids = correction_ids
                    predictor.handle_request(request)
                # After the last refinement, right before the final stream: a
                # refine sets its member UNCONFIRMED again (upstream
                # add_sam2_new_points). Confirm the members again and record what
                # the table says now. A member without an entry is no longer
                # tracked at the end of an earlier propagation (upstream's
                # hotstart removal on the first reverse frame, whatever its
                # confirmation; "removed": what that propagation wrote for it
                # from about the prompt frame to the end stays in the output
                # cache and in the result; before the prompt frame it is empty
                # and a new track may hold the thing). When its own hint row then
                # added it again ("readded"), the final stream propagates it by
                # that refinement, which no confirmation rule hides. Neither
                # fails the job.
                member_states: dict[int, dict[str, Any]] = {}
                if chosen_members and any(upstream_confirms):
                    sam_ids = sorted(set(chosen_members.values()))
                    confirm_objects(session_id, sam_ids, missing_ok=True)
                    member_states = predictor.confirmation_state(session_id, sam_ids)
                    not_confirmed = [
                        sam_id for sam_id, state in member_states.items()
                        if state["status"] not in ("confirmed", "removed")
                        and not (state["status"] == "readded" and sam_id in refined_ids)
                    ]
                    if not_confirmed:
                        raise Sam3UnavailableError(
                            "SAM masklet confirmation contract changed: chosen tracks "
                            f"{not_confirmed} are not CONFIRMED before the final propagation"
                        )
                seen_frames: set[int] = set()
                # Concept tracks that appear only later (entering or re-entering the
                # camera) receive new SAM IDs. Record them; decide after the stream.
                admit_late = bool(prompt.text) and matching_object_ids is not None
                # IDs SAM already returned at the prompt are decided (kept or
                # deliberately excluded); only genuinely new tracks are "late".
                try:
                    prompt_ids = _prompt_object_ids(prompted) | set(detection_scores)
                except Sam3InferenceError:
                    prompt_ids = set(detection_scores)
                prompt_ids |= set(member_ids.values()) if member_ids else set()
                late_ids: set[int] = set()
                areas: dict[tuple[int, int], int] = {}
                stream = predictor.handle_stream_request(
                    {
                        "type": "propagate_in_video",
                        "session_id": session_id,
                        "start_frame_index": keyframes[-1].frame_index,
                        "max_frame_num_to_track": frame_count,
                        "propagation_direction": "both",
                    }
                )
                for response in stream:
                    check_lease()
                    frame_index, mask = _response_mask(
                        response, frame_count, matching_object_ids
                    )
                    seen_frames.add(frame_index)
                    current_dimensions = (mask.shape[1], mask.shape[0])
                    if dimensions is None:
                        dimensions = current_dimensions
                    elif dimensions != current_dimensions:
                        raise Sam3InferenceError(
                            "SAM 3.1 returned inconsistent mask dimensions"
                        )
                    outputs = _field(response, "outputs")
                    ids = _to_numpy(_field(outputs, "out_obj_ids")).reshape(-1)
                    try:
                        probs = _to_numpy(_field(outputs, "out_probs")).reshape(-1)
                        frame_probs = dict(zip(ids.tolist(), probs.tolist(), strict=True))
                    except (Sam3InferenceError, ValueError):
                        frame_probs = {}
                    kept_ids: list[int] = []
                    for raw_id in ids.tolist():
                        sam_id = int(raw_id)
                        if sam_id < 0:
                            raise Sam3InferenceError(
                                "SAM 3.1 returned a negative object ID"
                            )
                        if (
                            matching_object_ids is not None
                            and sam_id not in matching_object_ids
                        ):
                            if not admit_late or sam_id in prompt_ids:
                                continue
                            late_ids.add(sam_id)
                        kept_ids.append(sam_id)
                    # A stream may revisit a frame in the reverse pass. Overwrite
                    # this track's last result rather than preserving rejected
                    # pixels: a known candidate this response does not write
                    # gets an empty mask (the others get theirs below).
                    written = {f"{group_id}-{sam_id}" for sam_id in kept_ids}
                    for candidate in candidates.values():
                        if (
                            candidate["object_id"] == group_id
                            and candidate["candidate_id"] not in written
                        ):
                            _write_mask(
                                instances
                                / candidate["candidate_id"]
                                / f"{frame_index:06d}.png",
                                np.zeros(mask.shape, dtype=bool),
                            )
                            areas[(candidate["sam_object_id"], frame_index)] = 0
                    for sam_id in kept_ids:
                        _, instance_mask = _response_mask(response, frame_count, {sam_id})
                        if sam_id in frame_probs:
                            score = float(frame_probs[sam_id])
                            track_scores[(group_id, sam_id, frame_index)] = score
                            key = (group_id, frame_index)
                            best_scores[key] = max(score, best_scores.get(key, 0.0))
                        candidate_id = f"{group_id}-{sam_id}"
                        directory = instances / candidate_id
                        directory.mkdir(exist_ok=True)
                        _write_mask(directory / f"{frame_index:06d}.png", instance_mask)
                        area = int(instance_mask.sum())
                        areas[(sam_id, frame_index)] = area
                        if (
                            candidate_id not in candidates
                            or area > candidates[candidate_id]["area_pixels"]
                        ):
                            artifact = f"candidate-{candidate_id}.png"
                            _write_mask(output_root / artifact, instance_mask)
                            candidates[candidate_id] = {
                                "candidate_id": candidate_id,
                                "detection_score": detection_scores.get(sam_id),
                                "score_source": "text_detection" if sam_id in detection_scores else None,
                                "detection_frame_index": prompt.frame_index if sam_id in detection_scores else None,
                                "manually_refined": sam_id in refined_ids if (member_ids or threshold is not None) else bool(prompt.points or prompt.box or len(keyframes) > 1),
                                "object_id": group_id,
                                "sam_object_id": sam_id,
                                "target": prompt.target,
                                "frame_index": frame_index,
                                "area_pixels": area,
                                "artifact_name": artifact,
                                "requires_selection": requires_selection,
                            }
                if seen_frames != set(range(frame_count)):
                    raise Sam3InferenceError("SAM 3.1 did not return every requested frame")
                if late_ids:
                    _resolve_late_tracks(
                        candidates,
                        group_id=group_id,
                        late_ids=late_ids,
                        initial_ids=set(matching_object_ids or ()),
                        capacity=len(set(member_ids.values())) if member_ids else None,
                        areas=areas,
                        instances=instances,
                        output_root=output_root,
                    )
                if chosen_members:
                    # `confirmed` and each member's status come from the table as
                    # read right before the final stream (none with the switch off
                    # or upstream's confirmation off).
                    confirmed_members = sum(
                        state["status"] == "confirmed" for state in member_states.values()
                    )
                    # What the object's result holds on the prompt frame: the chosen
                    # members' masks together. A member a hint refined may take over
                    # its siblings' pixels (three chosen cable pieces at 12-82 % of
                    # their own size, their places 97-98 % inside the object), so the
                    # place counts, not the member's size.
                    prompt_union = _members_union(
                        instances, group_id, chosen_members.values(), prompt.frame_index
                    )
                    chosen_records.append(
                        {
                            "object_id": group_id,
                            "frame_index": prompt.frame_index,
                            "confirmed": bool(member_states) and confirmed_members == len(member_states),
                            "confirmed_members": confirmed_members,
                            "members": [
                                {
                                    "candidate_id": key,
                                    "sam_object_id": sam_id,
                                    "status_before_final": member_states.get(sam_id, {}).get("status"),
                                    "consecutive_det_num": member_states.get(sam_id, {}).get("consecutive_det_num"),
                                    # The sample's picture the member was re-identified from.
                                    "reference": (candidate_sources or {}).get(
                                        (str(chosen_refs[key].sample_id), key)),
                                    "reference_area": int(np.count_nonzero(
                                        (candidate_masks or {})[(str(chosen_refs[key].sample_id), key)])),
                                    "prompt_frame_area": int(areas.get((sam_id, prompt.frame_index), 0)),
                                    # pixels of the reference inside the object's result there
                                    "prompt_frame_covered": _covered_pixels(
                                        (candidate_masks or {})[(str(chosen_refs[key].sample_id), key)],
                                        prompt_union,
                                    ),
                                }
                                for key, sam_id in chosen_members.items()
                            ],
                        }
                    )
                if region_box is not None:
                    region = _box_mask(region_box, (dimensions[1], dimensions[0]))
                    _clip_to_region(group_id, region, candidates, instances, frame_count, check_lease)
                if anchors:
                    anchor_checks.extend(
                        _enforce_anchors(
                            group_id, keyframes[0], anchors, anchor_masks,
                            candidates, instances, output_root,
                        )
                    )
            except Sam3CandidateMatchError:
                # The chosen candidate is not reproduced when SAM grounds this frame
                # inside the episode video (single-frame candidate search can split a
                # weak concept differently). Start from the chosen mask itself.
                if attempt:
                    fallback = None
                elif region_box is not None:
                    fallback = _region_box_keyframes(keyframes, region_box)
                else:
                    fallback = _candidate_area_keyframes(
                        keyframes, candidate_masks or {}, mixed_spatial, anchor_masks
                    )
                if fallback is None:
                    raise
                fallbacks.append(
                    {
                        "object_id": group_id,
                        "frame_index": prompt.frame_index,
                        "candidate_ids": [ref.candidate_id for ref in prompt.selected_candidates],
                        "reason": "region_not_detected"
                        if region_box is not None
                        else "anchor_not_detected"
                        if prompt.anchor_sha256
                        else "candidate_not_reidentified",
                    }
                )
                keyframes = fallback
                retry = True
            finally:
                if session_id is not None:
                    try:
                        predictor.handle_request(
                            {"type": "close_session", "session_id": session_id}
                        )
                    except Exception:
                        logger.error("failed to close a SAM 3.1 predictor session")
            if not retry:
                break

    if dimensions is None:
        raise Sam3InferenceError("SAM 3.1 returned no mask dimensions")
    width, height = dimensions
    zero_mask = np.zeros((height, width), dtype=bool)
    # Rebuild proposal thumbnails from FINAL tracks, not an earlier forward pass.
    visible: dict[str, list[int]] = {key: [] for key in candidates}
    for candidate in candidates.values():
        candidate["area_pixels"] = -1
    for frame_index in range(frame_count):
        check_lease()
        for target in _TARGETS:
            path = target_directories[target] / f"{frame_index:06d}.png"
            aggregate = zero_mask.copy()
            for candidate in candidates.values():
                if candidate["target"] != target:
                    continue
                instance = (
                    instances / candidate["candidate_id"] / f"{frame_index:06d}.png"
                )
                if not instance.exists():
                    _write_mask(instance, zero_mask)
                with Image.open(instance) as image:
                    instance_mask = np.asarray(image) > 0
                aggregate |= instance_mask
                area = int(instance_mask.sum())
                if area > 0:
                    visible[candidate["candidate_id"]].append(frame_index)
                if area > candidate["area_pixels"]:
                    candidate["area_pixels"] = area
                    candidate["frame_index"] = frame_index
                    _write_mask(output_root / candidate["artifact_name"], instance_mask)
            _write_mask(path, aggregate)
    for key, frames in visible.items():
        candidates[key]["visible_ranges"] = _frame_ranges(frames)
    _write_track_scores(output_root, candidates, track_scores, best_scores, frame_count)

    check_lease()
    return {
        "engine": "sam3.1-multiplex",
        "hint_policy": MIXED_HINT_POLICY if mixed_spatial else "semantic-resolve-v1",
        "upstream_commit": SAM3_UPSTREAM_COMMIT,
        "checkpoint_sha256": checkpoint_sha256,
        "detection_batch_frames": DETECTION_BATCH_FRAMES,
        "candidate_fallbacks": fallbacks,
        "anchor_checks": anchor_checks,
        "chosen_confirmation": {"policy": confirm_policy, "objects": chosen_records},
        "frame_count": frame_count,
        "prompt_count": len(prompts),
        "session_count": len(grouped),
        "candidates": list(candidates.values()),
        "dimensions": {"width": width, "height": height},
        "mask_values": [0, 255],
        "targets": list(_TARGETS),
    }


def _candidate_area_keyframes(keyframes, candidate_masks, mixed_spatial, anchor_masks=None):
    """Re-seed a chosen group from the union of its chosen candidate masks.

    Box plus interior points as SAM instance geometry (no text), so tracking
    starts from exactly what the user picked. None if no mask is available.
    """
    first = keyframes[0]
    masks = [
        candidate_masks.get((str(ref.sample_id), ref.candidate_id))
        for ref in first.selected_candidates
    ]
    if first.anchor_sha256:
        masks.append((anchor_masks or {}).get(first.anchor_sha256))
    masks = [mask for mask in masks if mask is not None and mask.any()]
    if not masks:
        return None
    geometry = _mask_geometry_prompt(first, np.logical_or.reduce(masks), mixed_spatial, first.frame_index)
    rest = [keyframe.model_copy(update={"member_candidate_id": None}) for keyframe in keyframes[1:]]
    return [geometry, *rest]


def _mask_geometry_prompt(base, union, mixed_spatial, frame_index):
    """Box plus interior points of a mask, as text-free SAM instance geometry."""
    height, width = union.shape
    ys, xs = np.nonzero(union)
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
    points = []
    for gy in np.linspace(y0, y1, 6)[1:-1]:
        for gx in np.linspace(x0, x1, 6)[1:-1]:
            if union[int(round(gy)), int(round(gx))]:
                points.append({"x": float(gx) / width, "y": float(gy) / height, "label": 1})
    if not points:
        centre = np.argmin((xs - xs.mean()) ** 2 + (ys - ys.mean()) ** 2)
        points = [{"x": float(xs[centre]) / width, "y": float(ys[centre]) / height, "label": 1}]
    box = (
        x0 / width,
        y0 / height,
        min((x1 - x0 + 1) / width, 1 - x0 / width),
        min((y1 - y0 + 1) / height, 1 - y0 / height),
    )
    return base.model_copy(
        update={
            "frame_index": frame_index,
            "text": "",
            "confidence_threshold": None,
            "selected_candidates": [],
            "member_candidate_id": None,
            "anchor_sha256": None,
            "points": [PromptPoint.model_validate(point) for point in points[:8]],
            "box": box if mixed_spatial else None,
        }
    )


def _load_anchor_masks(settings, prompts):
    from datasetui.segmentation.anchors import load_anchor_masks

    return load_anchor_masks(settings, prompts)


def _group_anchors(keyframes):
    """(confirmed (frame, digest) pairs by frame, tracking mode) of one object."""
    anchors = sorted({(k.frame_index, k.anchor_sha256) for k in keyframes if k.anchor_sha256})
    mode = next((k.tracking for k in keyframes if k.tracking), None)
    if mode is None:
        mode = "in_out" if any(k.text for k in keyframes) else "continuous"
    return anchors, mode


def _anchor_keyframes(keyframes, anchors, anchor_masks, mode, mixed_spatial):
    """Start an object from its confirmed masks instead of chosen candidates.

    in_out with text: ground the text on the confirmed frame and keep the
    detections inside the mask (re-entries join later); other confirmed frames
    re-anchor that track. Otherwise: track from the masks' geometry.
    """
    text = next((k for k in keyframes if k.text), None)
    primary = next(((f, d) for f, d in anchors if text and f == text.frame_index), anchors[0])
    base = text or keyframes[0]
    spatial = [k for k in keyframes if not k.text and not k.anchor_sha256]
    if mode == "in_out" and text:
        initial = text.model_copy(
            update={
                "frame_index": primary[0],
                # Detections inside this mask belong to the object.
                "anchor_sha256": primary[1],
                "selected_candidates": [],
                "member_candidate_id": None,
                "points": [],
                "box": None,
            }
        )
        member = "anchor"
    else:
        initial = _mask_geometry_prompt(base, anchor_masks[primary[1]], mixed_spatial, primary[0])
        member = None
    rest = [
        _mask_geometry_prompt(base, anchor_masks[digest], mixed_spatial, frame)
        for frame, digest in anchors
        if (frame, digest) != primary
    ] + spatial
    return [initial, *(k.model_copy(update={"member_candidate_id": member}) for k in rest)]


def _fixed_keyframes(group_id, keyframes):
    """A fixed object's region (its Labeling Box) and the keyframes that find it.

    With text, the text is grounded and the detections inside the Box are the
    object (re-entries join later); without, the Box itself is SAM geometry.
    """
    keyframes = [
        k.model_copy(update={"anchor_sha256": None})
        for k in keyframes
        if k.text or k.points or k.box is not None
    ]
    text = next((k for k in keyframes if k.text), None)
    boxed = [k for k in keyframes if k.box is not None]
    if not boxed:
        from datasetui.segmentation.errors import SegmentationGuidanceError

        raise SegmentationGuidanceError(
            f"객체 {group_id}: 고정 영역은 Labeling Box로 정합니다. 찾을 영역에 Box를 그리세요."
        )
    source = text if text is not None and text.box is not None else boxed[0]
    if text is None:
        return source.box, keyframes
    initial = text.model_copy(
        update={
            "points": [],
            "box": None,
            "selected_candidates": [],
            "member_candidate_id": None,
        }
    )
    # The Box is the region, not SAM geometry; other hints refine the object.
    rest = [
        k.model_copy(
            update={
                "text": "",
                "confidence_threshold": None,
                "selected_candidates": [],
                "member_candidate_id": "region",
                "box": None if k is source else k.box,
            }
        )
        for k in keyframes
    ]
    return source.box, [initial, *(k for k in rest if k.points or k.box is not None)]


def _region_box_keyframes(keyframes, box):
    """Start a fixed object from its Box alone when no detection is inside it."""
    first = keyframes[0]
    geometry = first.model_copy(
        update={
            "text": "",
            "confidence_threshold": None,
            "selected_candidates": [],
            "member_candidate_id": None,
            "points": [],
            "box": box,
        }
    )
    return [geometry, *(k.model_copy(update={"member_candidate_id": None}) for k in keyframes[1:])]


def _box_mask(box, shape):
    """A normalized (x, y, width, height) box as a mask of `shape` (height, width)."""
    height, width = shape
    x, y, w, h = box
    region = np.zeros(shape, dtype=bool)
    region[
        int(np.floor(y * height)) : int(np.ceil((y + h) * height)),
        int(np.floor(x * width)) : int(np.ceil((x + w) * width)),
    ] = True
    return region


def _clip_to_region(group_id, region, candidates, instances, frame_count, check_lease):
    """A fixed object exists only inside its region on every frame."""
    for candidate in candidates.values():
        if candidate["object_id"] != group_id:
            continue
        for frame_index in range(frame_count):
            path = instances / candidate["candidate_id"] / f"{frame_index:06d}.png"
            if not path.exists():
                continue
            with Image.open(path) as image:
                mask = np.asarray(image) > 0
            if (mask & ~region).any():
                _write_mask(path, mask & region)
        check_lease()


def _ground_anchor(predictor, session_id, prompt, frame_count, reference_masks):
    """Text detections that lie inside the confirmed mask are this object."""
    anchor = reference_masks.get(prompt.anchor_sha256)
    if anchor is None:
        raise Sam3InferenceError("Confirmed mask is unavailable")

    def reference(shape):
        if shape != anchor.shape:
            raise Sam3InferenceError("Confirmed mask dimensions changed")
        return anchor

    return _ground_inside(
        predictor, session_id, prompt, frame_count, reference,
        gate=_reidentify_threshold(prompt.confidence_threshold or 0),
        min_coverage=ANCHOR_MIN_COVERAGE, member="anchor", label="확정 마스크",
    )


def _ground_region(predictor, session_id, prompt, frame_count, box):
    """Text detections that lie inside a fixed object's Box are this object."""
    return _ground_inside(
        predictor, session_id, prompt, frame_count, lambda shape: _box_mask(box, shape),
        gate=prompt.confidence_threshold or 0,
        min_coverage=0, member="region", label="고정 영역",
    )


def _ground_inside(predictor, session_id, prompt, frame_count, reference, *, gate, min_coverage, member, label):
    """Ground the text alone; members are the detections mostly inside `reference`.

    `reference(shape)` gives the mask; the inside detections must cover at
    least `min_coverage` of it. Member keys are `member`, `member-1`, ... by
    overlap, largest first.
    """
    request = _prompt_request(session_id, prompt)
    request.update(points=None, point_labels=None, bounding_boxes=None, bounding_box_labels=None)
    grounded = predictor.handle_request(request)
    grounding_masks = _grounding_masks(grounded, frame_count)
    scores = _detection_scores(grounded)
    inside = []
    target = None
    for sam_id, score in scores.items():
        if score < gate:
            continue
        _, mask = _response_mask(grounded, frame_count, {sam_id})
        if target is None:
            target = reference(mask.shape)
        area = np.count_nonzero(mask)
        overlap = np.count_nonzero(mask & target)
        if area and overlap / area >= ANCHOR_INSIDE_FRACTION:
            inside.append((overlap, sam_id))
    if not inside:
        raise Sam3CandidateMatchError(prompt.object_id, label, 0)
    covered = np.zeros(target.shape, dtype=bool)
    for _, sam_id in inside:
        covered |= _response_mask(grounded, frame_count, {sam_id})[1] & target
    if np.count_nonzero(covered) < min_coverage * np.count_nonzero(target):
        raise Sam3CandidateMatchError(prompt.object_id, label, 0)
    inside.sort(reverse=True)
    members = {member: inside[0][1]}
    members.update({f"{member}-{n}": sam_id for n, (_, sam_id) in enumerate(inside[1:], start=1)})
    return {
        **grounded,
        "grounding_masks": grounding_masks,
        "original_detection_scores": scores,
        "member_ids": members,
        "refined_ids": [],
    }, set(members.values())


def _anchor_candidate(group_id, prompt, frame_index, instances, output_root):
    """A track for an object that exists only as its confirmed mask."""
    candidate_id = f"{group_id}-{ANCHOR_SAM_ID}"
    (instances / candidate_id).mkdir(exist_ok=True)
    return {
        "candidate_id": candidate_id,
        "detection_score": None,
        "score_source": None,
        "detection_frame_index": frame_index,
        "manually_refined": True,
        "object_id": group_id,
        "sam_object_id": ANCHOR_SAM_ID,
        "target": prompt.target,
        "frame_index": frame_index,
        "area_pixels": 0,
        "artifact_name": f"candidate-{candidate_id}.png",
        "requires_selection": False,
        "anchored": True,
    }


def _enforce_anchors(group_id, prompt, anchors, anchor_masks, candidates, instances, output_root):
    """The object is exactly its confirmed mask on each confirmed frame.

    The best matching track takes the mask, the object's other tracks are
    cleared there. Returns how closely SAM agreed (IoU) for review.
    """
    group = [c for c in candidates.values() if c["object_id"] == group_id]
    checks = []
    for frame_index, digest in anchors:
        anchor = anchor_masks[digest]
        union = np.zeros(anchor.shape, dtype=bool)
        best, best_iou = None, -1.0
        for candidate in group:
            path = instances / candidate["candidate_id"] / f"{frame_index:06d}.png"
            if path.exists():
                with Image.open(path) as image:
                    mask = np.asarray(image) > 0
            else:
                mask = np.zeros(anchor.shape, dtype=bool)
            union |= mask
            both = np.count_nonzero(mask | anchor)
            iou = np.count_nonzero(mask & anchor) / both if both else 0.0
            if iou > best_iou:
                best, best_iou = candidate, iou
        both = np.count_nonzero(union | anchor)
        agreement = np.count_nonzero(union & anchor) / both if both else 0.0
        if best is None:
            best = _anchor_candidate(group_id, prompt, frame_index, instances, output_root)
            candidates[best["candidate_id"]] = best
            group.append(best)
        for candidate in group:
            _write_mask(
                instances / candidate["candidate_id"] / f"{frame_index:06d}.png",
                anchor if candidate is best else np.zeros(anchor.shape, dtype=bool),
            )
        checks.append({"object_id": group_id, "frame_index": frame_index, "iou": round(float(agreement), 3)})
    return checks


def _write_track_scores(output_root, candidates, track_scores, best_scores, frame_count):
    """Per-frame SAM score of each candidate (None where it has none).

    Frames a candidate took over from a joined re-entry track use the best score
    of the object's tracks on that frame. Tracks made from a confirmed mask
    alone have no SAM score.
    """
    scores = {}
    for candidate in candidates.values():
        group, sam_id = candidate["object_id"], candidate.get("sam_object_id")
        row = []
        for frame in range(frame_count):
            value = track_scores.get((group, sam_id, frame))
            if value is None and sam_id != ANCHOR_SAM_ID:
                value = best_scores.get((group, frame))
            row.append(None if value is None else round(value, 3))
        scores[candidate["candidate_id"]] = row
    (output_root / "scores.json").write_text(
        json.dumps({"frame_count": frame_count, "candidates": scores}, separators=(",", ":")),
        encoding="utf-8",
    )


def _expected_passes(grouped: dict[int, list[RegionPrompt]]) -> int:
    """Estimated full-clip propagation passes (for progress only)."""
    passes = 0
    for keyframes in grouped.values():
        prompt = keyframes[0]
        passes += 1
        if len(keyframes) > 1 or (prompt.text and (prompt.points or prompt.box is not None)):
            passes += 1
        if prompt.text and not prompt.selected_candidates:
            passes += len(keyframes) - 1
    return max(1, passes)


class _StreamProgress:
    def __init__(self, report, frame_count: int, passes: int, groups: int):
        self.report, self.frame_count, self.groups = report, frame_count, groups
        self.total = frame_count * passes
        self.done = 0
        self.group = 1

    def frame(self) -> None:
        self.done += 1
        self.total = max(self.total, self.done)
        self.report(
            {
                "stage": "segment",
                "completed": self.done,
                "total": self.total,
                "unit": "frames",
                "current_item": f"SAM 추적 · 객체 {self.group}/{self.groups}",
            }
        )


class _CountingPredictor:
    """Count streamed frames without changing predictor behaviour."""

    def __init__(self, predictor, tracker: _StreamProgress):
        self._predictor = predictor
        self._tracker = tracker

    def __getattr__(self, name):
        return getattr(self._predictor, name)

    def handle_request(self, request):
        return self._predictor.handle_request(request)

    def handle_stream_request(self, request):
        for response in self._predictor.handle_stream_request(request):
            self._tracker.frame()
            yield response


def _reidentify_threshold(threshold: float) -> float:
    """Detection gate used only to find already-selected candidates again.

    Half the gate the candidates were chosen under, and never above it: a
    candidate picked at 0.02 under a 0.01 gate must still be eligible.
    """
    return float(threshold) * 0.5


def _frame_ranges(frames: list[int]) -> list[list[int]]:
    """Inclusive [start, end] runs of visible frames."""
    ranges: list[list[int]] = []
    for frame in frames:
        if ranges and frame == ranges[-1][1] + 1:
            ranges[-1][1] = frame
        else:
            ranges.append([frame, frame])
    return ranges


def _resolve_late_tracks(
    candidates: dict[str, dict[str, Any]],
    *,
    group_id: int,
    late_ids: set[int],
    initial_ids: set[int],
    capacity: int | None,
    areas: dict[tuple[int, int], int],
    instances: Path,
    output_root: Path,
) -> None:
    """Keep concept tracks that first appear after the prompt frame.

    Selected groups (``capacity`` = number of chosen objects) accept a new track
    only while it never coexists with ``capacity`` already accepted tracks: the
    object left the camera and SAM re-detected it under a new ID. Unselected
    text objects keep every late track as an ordinary selectable candidate.
    Accepted re-entries are flagged so review can show them explicitly.
    """

    def frames(sam_id: int) -> set[int]:
        return {frame for (key, frame), area in areas.items() if key == sam_id and area > 0}

    occupancy: dict[int, int] = {}
    for sam_id in initial_ids:
        for frame in frames(sam_id):
            occupancy[frame] = occupancy.get(frame, 0) + 1
    rejected = []
    for sam_id in sorted(late_ids, key=lambda key: (min(frames(key), default=1 << 30), key)):
        candidate = candidates.get(f"{group_id}-{sam_id}")
        if candidate is None:
            continue
        visible = frames(sam_id)
        accepted = bool(visible) and (
            capacity is None or all(occupancy.get(frame, 0) < capacity for frame in visible)
        )
        if not accepted:
            rejected.append(candidate["candidate_id"])
            continue
        for frame in visible:
            occupancy[frame] = occupancy.get(frame, 0) + 1
        candidate["late_track"] = True
        candidate["first_visible_frame"] = min(visible)
        if capacity is not None:
            candidate["reentry"] = True
            candidate["requires_selection"] = False
    for candidate_id in rejected:
        candidate = candidates.pop(candidate_id)
        shutil.rmtree(instances / candidate_id, ignore_errors=True)
        (output_root / candidate["artifact_name"]).unlink(missing_ok=True)


def _prepare_output_directories(output_dir: Path) -> dict[str, Path]:
    if output_dir.is_symlink():
        raise ValueError("segmentation output path is unsafe")
    output_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, Path] = {}
    for target in _TARGETS:
        directory = output_dir / target
        if directory.is_symlink():
            raise ValueError("segmentation output path is unsafe")
        directory.mkdir(exist_ok=True)
        if any(directory.iterdir()):
            raise ValueError("segmentation output directory must be empty")
        result[target] = directory
    return result


def _resolve_correction_object(
    predictor, session_id, initial, correction, frame_count, check_lease
):
    """Resolve a geometric correction IN this session, never by stale cached IDs."""
    positive = [point for point in correction.points if point.label == 1]
    if not positive and correction.box is None:
        from datasetui.segmentation.errors import SegmentationGuidanceError

        raise SegmentationGuidanceError(
            f"객체 {initial.object_id or '?'}: 제외 힌트만으로는 어느 후보를 보정할지 알 수 없습니다. "
            "해당 프레임에서 대상 안쪽에 포함점이나 좁은 Box를 함께 지정하세요."
        )
    response_at_frame = None
    for response in predictor.handle_stream_request(
        {
            "type": "propagate_in_video",
            "session_id": session_id,
            "start_frame_index": initial.frame_index,
            "max_frame_num_to_track": frame_count,
            "propagation_direction": "both",
        }
    ):
        check_lease()
        if int(_field(response, "frame_index")) == correction.frame_index:
            response_at_frame = response
    if response_at_frame is None:
        raise Sam3InferenceError("SAM 3.1 omitted the object correction frame")
    matches = []
    for object_id in _prompt_object_ids(response_at_frame):
        _, mask = _response_mask(response_at_frame, frame_count, {object_id})
        height, width = mask.shape
        hit = bool(positive) and all(
            mask[round(point.y * (height - 1)), round(point.x * (width - 1))]
            for point in positive
        )
        if not positive and correction.box is not None:
            x, y, box_width, box_height = correction.box
            hit = bool(
                mask[
                    round(y * (height - 1)) : round((y + box_height) * (height - 1))
                    + 1,
                    round(x * (width - 1)) : round((x + box_width) * (width - 1)) + 1,
                ].any()
            )
        if hit:
            matches.append(object_id)
    if len(matches) != 1:
        raise Sam3PromptMatchError(initial.object_id, len(matches))
    return matches[0]


def _stream_frame_index(response: Any) -> int | None:
    """The frame a tracking stream response is for, or None if it names none."""
    try:
        value = _field(response, "frame_index")
    except Sam3InferenceError:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)):
        return None
    return int(value)


def _session_id(response: Any) -> str:
    value = _field(response, "session_id")
    if not isinstance(value, str) or not value:
        raise Sam3InferenceError("SAM 3.1 did not return a session identifier")
    return value


def _prompt_request(session_id: str, prompt: RegionPrompt) -> dict[str, Any]:
    request: dict[str, Any] = {
        "type": "add_prompt",
        "session_id": session_id,
        "frame_index": prompt.frame_index,
        "text": prompt.text or None,
        "points": [[point.x, point.y] for point in prompt.points] or None,
        "point_labels": [point.label for point in prompt.points] or None,
        "bounding_boxes": [list(prompt.box)] if prompt.box is not None else None,
        "bounding_box_labels": [1] if prompt.box is not None else None,
        "obj_id": 1,
        "rel_coordinates": True,
    }
    return request


def _instance_prompt_request(session_id, prompt, object_id):
    """Instance corrections must not reset semantic state with another box prompt."""
    request = _prompt_request(session_id, prompt)
    request.update(
        text=None, bounding_boxes=None, bounding_box_labels=None, obj_id=object_id
    )
    points = request["points"] or []
    labels = request["point_labels"] or []
    if prompt.box is not None:
        x, y, width, height = prompt.box
        # Official SAM prompt encoder embeds labels2/3 as the box corners.
        points = [[x, y], [x + width, y + height]] + points
        labels = [2, 3] + labels
    request["points"], request["point_labels"] = points, labels
    return request


def _add_initial_prompt(
    predictor, session_id, prompt, frame_count, check_lease, *, mixed_spatial=False,
    reference_masks=None, region_box=None, confirm_members=None,
):
    """`confirm_members(sam_ids)` is called with the members re-identified
    from chosen candidates, before this function propagates anything."""
    if region_box is not None and prompt.text:
        return _ground_region(predictor, session_id, prompt, frame_count, region_box)
    if prompt.anchor_sha256 and prompt.text:
        return _ground_anchor(predictor, session_id, prompt, frame_count, reference_masks or {})
    if prompt.selected_candidates:
        request = _prompt_request(session_id, prompt)
        request.update(points=None, point_labels=None, bounding_boxes=None, bounding_box_labels=None)
        grounded = predictor.handle_request(request)
        grounding_masks = _grounding_masks(grounded, frame_count)
        scores = _detection_scores(grounded)
        eligible = {
            key
            for key, score in scores.items()
            if score >= _reidentify_threshold(prompt.confidence_threshold or 0)
        }
        members = {}
        for ref in prompt.selected_candidates:
            reference = (reference_masks or {}).get((str(ref.sample_id), ref.candidate_id))
            if reference is None:
                raise Sam3InferenceError("Selected candidate mask is unavailable")
            matches = []
            for sam_id in eligible:
                _, mask = _response_mask(grounded, frame_count, {sam_id})
                if mask.shape != reference.shape:
                    raise Sam3InferenceError("Candidate source dimensions changed")
                union = np.count_nonzero(mask | reference)
                iou = np.count_nonzero(mask & reference) / union if union else 0
                if iou >= 0.5:
                    matches.append(sam_id)
            if len(matches) != 1 or matches[0] in members.values():
                raise Sam3CandidateMatchError(prompt.object_id, ref.candidate_id, len(matches))
            members[ref.candidate_id] = matches[0]
        if confirm_members is not None:
            # Before the prime below: it is a full propagation that would hide
            # the unrefined members and cache them out for the final stream.
            confirm_members(members.values())
        if prompt.points or prompt.box is not None:
            member = _selected_member(members, prompt.member_candidate_id)
            _prime_semantic_track(predictor, session_id, prompt.frame_index, frame_count, check_lease)
            predictor.handle_request(_instance_prompt_request(session_id, prompt, member))
        return {**grounded, "grounding_masks": grounding_masks, "original_detection_scores": scores, "member_ids": members, "refined_ids": [member] if (prompt.points or prompt.box is not None) else []}, set(members.values())
    # A labeling box is SAM instance geometry, not a semantic detector gate.
    # Encode its corners with labels 2/3 alongside +/- points in one request.
    if mixed_spatial and not prompt.text:
        request = _instance_prompt_request(session_id, prompt, 1)
        request["clear_old_points"] = True
        return predictor.handle_request(request), {1}
    request = _prompt_request(session_id, prompt)
    if not (prompt.points or (prompt.text and prompt.box is not None)) or (not prompt.text and prompt.box is None):
        explicit_ids = {int(request["obj_id"])} if prompt.points else None
        response = predictor.handle_request(request)
        if prompt.text and prompt.confidence_threshold is not None:
            response = {**response, "grounding_masks": _grounding_masks(response, frame_count)}
        return response, explicit_ids
    # The official multiplex API forbids points together with text/boxes.
    # Ground concepts first, resolve the user's geometry in THAT session, then
    # add an instance correction without discarding the grounded track state.
    request.update(points=None, point_labels=None)
    if prompt.text:
        request.update(bounding_boxes=None, bounding_box_labels=None)
    grounded = predictor.handle_request(request)
    grounding_masks = _grounding_masks(grounded, frame_count) if prompt.text and prompt.confidence_threshold is not None else {}
    object_ids = _prompt_object_ids(grounded)
    original_scores = _detection_scores(grounded) if prompt.confidence_threshold is not None else None
    if original_scores is not None:
        object_ids &= {key for key, value in original_scores.items() if value >= prompt.confidence_threshold}
        if not object_ids:
            from datasetui.segmentation.errors import SegmentationGuidanceError
            raise SegmentationGuidanceError("최소 SAM 탐지 점수 이상인 후보가 없습니다.")
    _prime_semantic_track(
        predictor, session_id, prompt.frame_index, frame_count, check_lease
    )
    if len(object_ids) != 1:
        object_ids = {
            _resolve_correction_object(
                predictor, session_id, prompt, prompt, frame_count, check_lease
            )
        }
    refined = predictor.handle_request(
        _instance_prompt_request(session_id, prompt, next(iter(object_ids)))
    )
    if original_scores is not None:
        refined = {**refined, "original_detection_scores": original_scores}
    return {**refined, "grounding_masks": grounding_masks}, object_ids


def _prime_semantic_track(predictor, session_id, frame_index, frame_count, check_lease):
    # Multiplex interactive propagation merges SAM2 predictions with the full
    # semantic VG cache. Follow the official notebook: propagate the grounded
    # concept before refining its instance, even if only one object was found.
    seen = set()
    for response in predictor.handle_stream_request(
        {
            "type": "propagate_in_video",
            "session_id": session_id,
            "start_frame_index": frame_index,
            "max_frame_num_to_track": frame_count,
            "propagation_direction": "both",
        }
    ):
        check_lease()
        seen.add(int(_field(response, "frame_index")))
    if seen != set(range(frame_count)):
        raise Sam3InferenceError(
            "SAM 3.1 semantic initialization did not cover all frames"
        )


def _candidate_mask_file(settings, ref) -> tuple[Path, Path]:
    """(sample folder, picture) a chosen candidate is re-identified from: the
    sample's grounding mask, else its candidate picture."""
    root = settings.jobs_root / "segmentation-samples" / str(ref.sample_id)
    grounding = root / f"grounding-{ref.candidate_id}.png"
    return root, grounding if grounding.exists() else root / f"candidate-{ref.candidate_id}.png"


def _load_candidate_masks(settings, prompts):
    from datasetui.segmentation.frames import safe_snapshot_path
    masks = {}
    for prompt in prompts:
        for ref in prompt.selected_candidates:
            path = safe_snapshot_path(*_candidate_mask_file(settings, ref))
            with Image.open(path) as image:
                masks[(str(ref.sample_id), ref.candidate_id)] = np.asarray(image.convert("L")) > 0
    return masks


def _candidate_mask_sources(settings, prompts) -> dict[tuple[str, str], str]:
    """Which file each chosen candidate's reference came from, as
    `segmentation-samples/<sample id>/<file>` (the provenance record)."""
    return {
        (str(ref.sample_id), ref.candidate_id):
            f"segmentation-samples/{ref.sample_id}/{_candidate_mask_file(settings, ref)[1].name}"
        for prompt in prompts
        for ref in prompt.selected_candidates
    }


def _detection_scores(response):
    """Read semantic scores only; never infer confidence from masks or area."""
    if isinstance(response, dict) and "original_detection_scores" in response:
        return response["original_detection_scores"]
    outputs = _field(response, "outputs")
    ids = _to_numpy(_field(outputs, "out_obj_ids")).reshape(-1)
    scores = _to_numpy(_field(outputs, "out_probs")).reshape(-1)
    if len(ids) != len(scores) or not np.isfinite(scores).all() or np.any((scores < 0) | (scores > 1)):
        raise Sam3InferenceError("SAM returned invalid detection scores")
    return {int(key): float(value) for key, value in zip(ids, scores, strict=True)}


def _prompt_object_ids(response: Any) -> set[int]:
    outputs = _field(response, "outputs")
    object_ids = _to_numpy(_field(outputs, "out_obj_ids")).reshape(-1)
    try:
        return {int(value) for value in object_ids.tolist()}
    except (TypeError, ValueError) as exc:
        raise Sam3InferenceError("SAM 3.1 returned invalid object identifiers") from exc


def _response_mask(
    response: Any, frame_count: int, matching_object_ids: set[int] | None
) -> tuple[int, np.ndarray]:
    frame_index = _field(response, "frame_index")
    if (
        isinstance(frame_index, bool)
        or not isinstance(frame_index, (int, np.integer))
        or not 0 <= int(frame_index) < frame_count
    ):
        raise Sam3InferenceError("SAM 3.1 returned an invalid frame index")
    outputs = _field(response, "outputs")
    object_ids = _to_numpy(_field(outputs, "out_obj_ids")).reshape(-1)
    masks = _to_numpy(_field(outputs, "out_binary_masks"))
    if masks.ndim == 2:
        masks = masks[np.newaxis, ...]
    elif masks.ndim == 4 and masks.shape[1] == 1:
        masks = masks[:, 0, :, :]
    if masks.ndim != 3 or masks.shape[0] != object_ids.shape[0]:
        raise Sam3InferenceError("SAM 3.1 returned malformed mask output")
    if masks.shape[1] < 1 or masks.shape[2] < 1:
        raise Sam3InferenceError("SAM 3.1 returned invalid mask dimensions")
    matches = (
        np.ones(object_ids.shape, dtype=bool)
        if matching_object_ids is None
        else np.isin(object_ids, list(matching_object_ids))
    )
    if np.any(matches):
        union = np.any(masks[matches].astype(bool), axis=0)
    else:
        union = np.zeros(masks.shape[1:], dtype=bool)
    return int(frame_index), union


def _field(value: Any, name: str) -> Any:
    if isinstance(value, dict):
        if name not in value:
            raise Sam3InferenceError(f"SAM 3.1 output is missing {name}")
        return value[name]
    try:
        return getattr(value, name)
    except AttributeError as exc:
        raise Sam3InferenceError(f"SAM 3.1 output is missing {name}") from exc


def _to_numpy(value: Any) -> np.ndarray:
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "to"):
        value = value.to("cpu")
    if hasattr(value, "numpy"):
        value = value.numpy()
    try:
        return np.asarray(value)
    except Exception as exc:
        raise Sam3InferenceError("SAM 3.1 returned unreadable output") from exc


def _members_union(instances: Path, group_id, sam_ids, frame_index: int):
    """The masks written for these tracks of one object on one frame, together
    (None when none was written)."""
    union = None
    for sam_id in sorted({int(sam_id) for sam_id in sam_ids}):
        path = instances / f"{group_id}-{sam_id}" / f"{frame_index:06d}.png"
        if not path.is_file():
            continue
        with Image.open(path) as image:
            mask = np.asarray(image) > 0
        union = mask if union is None else union | mask
    return union


def _covered_pixels(reference: np.ndarray, union) -> int:
    """Pixels of `reference` inside `union` (0 without a union of that shape)."""
    if union is None or union.shape != reference.shape:
        return 0
    return int(np.count_nonzero(reference & union))


def _write_mask(path: Path, mask: np.ndarray) -> None:
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(
            temporary, format="PNG"
        )
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _selected_member(members, candidate_id):
    """An unassigned correction is unambiguous only for a singleton group."""
    if candidate_id is None and len(members) == 1:
        return next(iter(members.values()))
    if candidate_id in members:
        return members[candidate_id]
    from datasetui.segmentation.errors import SegmentationGuidanceError
    raise SegmentationGuidanceError("보정할 그룹 내 후보를 선택하세요.")


def _grounding_masks(response, frame_count):
    # Keep immutable semantic identity separate from the corrected display mask.
    return {sam_id: _response_mask(response, frame_count, {sam_id})[1].copy()
            for sam_id in _prompt_object_ids(response)}
