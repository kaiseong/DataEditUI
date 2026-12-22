"""A keep-model object's track: YOLO keep-mask predictions on every frame.

The track has the layout of one engine run (segmentation.object_cache): the
object's frame masks in ``protect/`` (``replace/`` is empty), the same masks as
its single candidate's instance, a candidate thumbnail, ``scores.json`` with
the per-frame confidence and the run's provenance. Frames whose confidence is
below LOW_CONFIDENCE (no instance at all counts as 0) are listed in
``review_frames`` with reason ``keep_low_confidence``, and frames whose mask
overlaps the previous frame's by less than JUMP_IOU with reason
``keep_mask_jump``: the model can be confident and still drop or add a whole
region for a frame or two, which only the frame-to-frame overlap shows. The
preview shows both as review signals, so 「신호 없는 검토 대기 일괄 승인」 skips
the videos that have any and only those need a look.
"""

from __future__ import annotations

import os
import shutil
from collections.abc import Callable, Iterable, Sequence
from pathlib import Path
from typing import Any, Protocol

import numpy as np
from PIL import Image

from datasetui.keep_model.errors import KeepModelError

ENGINE = "yolo-keep-model"
INFER_POLICY = "keep-model-infer-v2"
# Instances below this confidence are not part of the keep mask.
INSTANCE_CONFIDENCE = 0.25
# A frame whose best instance is below this needs a look.
LOW_CONFIDENCE = 0.5
BATCH_FRAMES = 8
LEASE_EVERY = 32
# Candidate id suffix of a keep-model object (robot body objects use 9998).
KEEP_SAM_ID = 9997
REVIEW_REASON = "keep_low_confidence"
# A frame whose mask overlaps the previous frame's by less than this needs a look,
# when either mask covers at least JUMP_MIN_SHARE of the frame.
JUMP_IOU = 0.8
JUMP_MIN_SHARE = 0.01
JUMP_REASON = "keep_mask_jump"


class Predictor(Protocol):
    def predict(self, frames: Sequence[np.ndarray]) -> list[tuple[np.ndarray, float]]:
        """(boolean keep mask at the frame's size, best instance confidence) per RGB frame."""


def candidate_id(object_id: int) -> str:
    return f"{object_id}-{KEEP_SAM_ID}"


class UltralyticsPredictor:
    def __init__(self, weights: Path, imgsz: int, cache_root: Path):
        os.environ.setdefault("YOLO_CONFIG_DIR", str(Path(cache_root) / "ultralytics"))
        os.environ.setdefault("YOLO_OFFLINE", "1")
        try:
            from ultralytics import YOLO
        except ImportError as exc:
            raise KeepModelError("GPU 작업자에 ultralytics가 설치되어 있지 않습니다.") from exc
        self.model = YOLO(str(weights))
        if getattr(self.model, "task", None) != "segment":
            raise KeepModelError("YOLO 세그멘테이션(-seg) 모델만 적용할 수 있습니다.")
        self.imgsz = imgsz

    def predict(self, frames):
        # Ultralytics reads numpy images as BGR (the training JPEGs were read by OpenCV).
        results = self.model.predict(
            [np.ascontiguousarray(frame[:, :, ::-1]) for frame in frames],
            imgsz=self.imgsz,
            conf=INSTANCE_CONFIDENCE,
            retina_masks=True,
            verbose=False,
        )
        output = []
        for frame, result in zip(frames, results):
            height, width = frame.shape[:2]
            masks = getattr(result, "masks", None)
            if masks is None or len(masks) == 0:
                output.append((np.zeros((height, width), dtype=bool), 0.0))
                continue
            data = masks.data.cpu().numpy() > 0.5
            union = data.any(axis=0)
            if union.shape != (height, width):
                union = np.asarray(
                    Image.fromarray(union.astype(np.uint8) * 255).resize((width, height), Image.Resampling.NEAREST)
                ) > 0
            output.append((union, float(result.boxes.conf.max().item())))
        return output

    def close(self) -> None:
        self.model = None
        try:
            from datasetui.segmentation.engine import _release_cached_gpu_memory

            _release_cached_gpu_memory()
        except ImportError:
            pass


def load_predictor(weights: Path, imgsz: int, settings) -> Predictor:
    """The predictor of one model; tests replace this function."""
    return UltralyticsPredictor(weights, imgsz, settings.cache_root)


def model_identity(database, settings, items: list[dict[str, Any]]) -> dict[str, Any]:
    """What a keep-model object's track depends on: the verified weights and the policy."""
    from datasetui.keep_model.train import verify_model

    model_id = str(items[0]["keep_model"]["model_id"])
    row, _ = verify_model(database, settings, model_id)
    return {
        "keep_policy": INFER_POLICY,
        "model_id": model_id,
        "weights_sha256": row["weights_sha256"],
        "instance_confidence": INSTANCE_CONFIDENCE,
        "low_confidence": LOW_CONFIDENCE,
        "jump_iou": JUMP_IOU,
    }


def _write_mask(path: Path, mask: np.ndarray) -> None:
    Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(path, format="PNG", compress_level=1)


def _link_or_copy(source: Path, target: Path) -> None:
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


def _ranges(frames: Iterable[int]) -> list[list[int]]:
    ranges: list[list[int]] = []
    for frame in frames:
        if ranges and ranges[-1][1] == frame - 1:
            ranges[-1][1] = frame
        else:
            ranges.append([frame, frame])
    return ranges


def _batches(path: Path, size: int):
    from datasetui.segmentation.media import iter_video_arrays

    batch: list[np.ndarray] = []
    for frame in iter_video_arrays(path):
        batch.append(frame)
        if len(batch) == size:
            yield batch
            batch = []
    if batch:
        yield batch


def track_keep_object(
    database,
    settings,
    *,
    prompts: list[dict[str, Any]],
    output_dir: Path,
    video_path: Path,
    frame_count: int,
    width: int,
    height: int,
    check_lease: Callable[[], None],
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Predict every frame of one keep-model object; returns the run's provenance."""
    from datasetui.job_progress import report_progress
    from datasetui.keep_model.train import get_record, release_gpu_models, verify_model

    if len(prompts) != 1 or prompts[0].get("source") != "keep_model":
        raise KeepModelError("YOLO 보존 모델 객체는 객체당 모델 지시 하나만 가질 수 있습니다.")
    prompt = prompts[0]
    object_id = int(prompt["object_id"])
    model_id = str(prompt["keep_model"]["model_id"])
    row, weights = verify_model(database, settings, model_id)
    imgsz = int((get_record(settings, model_id).get("options") or {}).get("imgsz", 640))

    cid = candidate_id(object_id)
    instances = output_dir / "instances" / cid
    for directory in (instances, output_dir / "protect", output_dir / "replace"):
        directory.mkdir(parents=True, exist_ok=True)
    blank = output_dir / "replace" / "000000.png"
    _write_mask(blank, np.zeros((height, width), dtype=bool))
    report_progress(on_progress, stage="segment", completed=0, total=frame_count, unit="frames",
                    current_item=f"YOLO 보존 모델 · 객체 {object_id}", force=True)

    # The SAM models a reusing worker keeps would compete for the GPU.
    release_gpu_models()
    predictor = load_predictor(weights, imgsz, settings)
    confidences: list[float] = []
    visible: list[int] = []
    low: list[int] = []
    jumps: list[int] = []
    previous = None
    best = (-1, 0)
    best_mask = None
    index = 0
    try:
        for batch in _batches(video_path, BATCH_FRAMES):
            if index + len(batch) > frame_count:
                batch = batch[: frame_count - index]
            if not batch:
                break
            predictions = predictor.predict(batch)
            if len(predictions) != len(batch):
                raise KeepModelError("YOLO 보존 모델이 프레임마다 결과를 내지 않았습니다.")
            for frame, (mask, confidence) in zip(batch, predictions):
                if mask.shape != (height, width) or frame.shape[:2] != (height, width):
                    raise KeepModelError("YOLO 결과의 크기가 영상과 다릅니다.")
                protect = output_dir / "protect" / f"{index:06d}.png"
                _write_mask(protect, mask)
                _link_or_copy(protect, instances / f"{index:06d}.png")
                if index:
                    _link_or_copy(blank, output_dir / "replace" / f"{index:06d}.png")
                area = int(mask.sum())
                if area:
                    visible.append(index)
                if area > best[0]:
                    best, best_mask = (area, index), mask
                confidence = round(float(confidence), 4)
                confidences.append(confidence)
                if confidence < LOW_CONFIDENCE:
                    low.append(index)
                    previous = None     # the frame after a flagged one is not compared with it
                else:
                    if previous is not None and max(area, int(previous.sum())) >= JUMP_MIN_SHARE * width * height:
                        union = int(np.logical_or(mask, previous).sum())
                        if union and int(np.logical_and(mask, previous).sum()) / union < JUMP_IOU:
                            jumps.append(index)
                    previous = mask
                index += 1
                if index % LEASE_EVERY == 0:
                    check_lease()
                report_progress(on_progress, stage="segment", completed=index, total=frame_count, unit="frames",
                                current_item=f"YOLO 보존 모델 · 객체 {object_id}")
    finally:
        close = getattr(predictor, "close", None)
        if close is not None:
            close()
    if index != frame_count:
        raise KeepModelError("원본 영상이 에피소드 전체를 담고 있지 않습니다.")
    _write_mask(output_dir / f"candidate-{cid}.png", best_mask if best_mask is not None else np.zeros((height, width), dtype=bool))
    import json

    (output_dir / "scores.json").write_text(
        json.dumps({"frame_count": frame_count, "candidates": {cid: confidences}}, separators=(",", ":")), encoding="utf-8"
    )
    check_lease()
    candidate = {
        "candidate_id": cid,
        "detection_score": None,
        "score_source": "keep_model",
        "detection_frame_index": None,
        "manually_refined": False,
        "object_id": object_id,
        "sam_object_id": KEEP_SAM_ID,
        "target": "protect",
        "frame_index": int(best[1]),
        "area_pixels": max(0, int(best[0])),
        "artifact_name": f"candidate-{cid}.png",
        "requires_selection": False,
        "visible_ranges": _ranges(visible),
        "source": "keep_model",
    }
    mean = round(float(np.mean(confidences)), 4) if confidences else None
    return {
        "engine": ENGINE,
        "infer_policy": INFER_POLICY,
        "model_id": model_id,
        "model_name": row["name"],
        "weights_sha256": row["weights_sha256"],
        "frame_count": frame_count,
        "prompt_count": len(prompts),
        "session_count": 0,
        "candidates": [candidate],
        "candidate_fallbacks": [],
        "anchor_checks": [],
        "dimensions": {"width": width, "height": height},
        "mask_values": [0, 255],
        "targets": ["replace", "protect"],
        "frame_confidence_mean": mean,
        "low_confidence_frames": len(low),
        "mask_jump_frames": len(jumps),
        "review_frames": [{"frame_index": frame, "object_id": object_id, "reason": REVIEW_REASON} for frame in low]
        + [{"frame_index": frame, "object_id": object_id, "reason": JUMP_REASON} for frame in jumps],
    }
