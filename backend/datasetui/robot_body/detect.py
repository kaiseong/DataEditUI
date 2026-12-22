"""SAM 3 image-mode text detection ("robotic arm") for single frames.

The segmentation engine drives the multiplex *video* predictor; the robot body
pipeline needs per-frame instances without tracking. The pinned SAM 3 source
also ships an image model whose detector weights live in the same multiplex
checkpoint under the `detector.` prefix. The checkpoint is verified exactly like
the video predictor's (Sam3Engine._verified_checkpoint) and loaded strictly.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from datasetui.config import Settings
from datasetui.robot_body.errors import RobotBodyUnavailableError
from datasetui.robot_body.fuse import Detection

logger = logging.getLogger(__name__)

ARM_PROMPT = "robotic arm"
DETECTOR_PREFIX = "detector."
DEFAULT_THRESHOLD = 0.3
# Known difference between the multiplex detector weights and the image model (SAM 3.1 pinned source).
ALLOWED_MISSING_PREFIX = "backbone.vision_backbone.convs.3."
ALLOWED_UNEXPECTED_PREFIXES = (
    "backbone.vision_backbone.interactive_convs.",
    "backbone.vision_backbone.propagation_convs.",
)

_CACHE_LOCK = threading.Lock()
_CACHED_DETECTOR: dict[str, "Sam3ImageDetector"] = {}


@dataclass
class DetectionResult:
    label: np.ndarray                 # uint8 HxW instance labels (1..n by score, 0 none)
    detections: list[Detection]


def _reuse() -> bool:
    from datasetui.segmentation.engine import _reuse_predictor

    return _reuse_predictor()


def _to_numpy(value: Any) -> np.ndarray:
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "float") and getattr(value, "dtype", None) is not None and "bfloat16" in str(value.dtype):
        value = value.float()
    if hasattr(value, "cpu"):
        value = value.cpu()
    return np.asarray(value)


def instances_from_result(result: dict[str, Any], width: int, height: int) -> DetectionResult:
    """Paint instance labels by descending score into empty pixels."""
    masks = _to_numpy(result["masks"])
    scores = _to_numpy(result["scores"]).reshape(-1)
    boxes = _to_numpy(result["boxes"])
    label = np.zeros((height, width), dtype=np.uint8)
    detections: list[Detection] = []
    order = np.argsort(-scores) if len(scores) else []
    for k, index in enumerate(order, start=1):
        if k > 255:
            break
        mask = np.asarray(masks[index], dtype=bool)
        mask = np.squeeze(mask)
        if mask.shape != (height, width):
            from PIL import Image

            mask = np.asarray(
                Image.fromarray(mask.astype(np.uint8) * 255, mode="L").resize((width, height), Image.Resampling.NEAREST)
            ) > 0
        empty = mask & (label == 0)
        label[empty] = k
        detections.append(
            Detection(k=k, score=round(float(scores[index]), 4), area=int(mask.sum()))
        )
    return DetectionResult(label=label, detections=detections)


def _build_image_processor(checkpoint: Path, threshold: float) -> Any:
    try:
        import torch
        from sam3.model_builder import build_sam3_image_model
        from sam3.model.sam3_image_processor import Sam3Processor
    except (ImportError, OSError) as exc:
        raise RobotBodyUnavailableError("SAM 3 이미지 모델 런타임을 불러올 수 없습니다.") from exc
    if not torch.cuda.is_available():
        raise RobotBodyUnavailableError("CUDA 장치가 없어 SAM 3 이미지 탐지를 실행할 수 없습니다.")
    try:
        # Seeded so the tensors the checkpoint does not cover (see below) are the same on every load.
        torch.manual_seed(0)
        model = build_sam3_image_model(checkpoint_path=None, load_from_HF=False, device="cuda")
        state = torch.load(str(checkpoint), map_location="cpu", weights_only=True, mmap=True)
        if isinstance(state, dict) and isinstance(state.get("model"), dict):
            state = state["model"]
        own = model.state_dict()
        detector_state = {
            key[len(DETECTOR_PREFIX):]: value for key, value in state.items() if key.startswith(DETECTOR_PREFIX)
        }
        missing = sorted(set(own) - set(detector_state))
        unexpected = sorted(set(detector_state) - set(own))
        # The multiplex detector carries the tracker-facing FPN branches
        # (interactive_convs / propagation_convs) instead of the image model's
        # fourth FPN level (convs.3). Every shared tensor must match exactly; the
        # four convs.3 tensors keep their seeded initialisation, so results are
        # the same on every load. Anything else is a different checkpoint and
        # fails explicitly.
        if any(not key.startswith(ALLOWED_MISSING_PREFIX) for key in missing) or any(
            not key.startswith(ALLOWED_UNEXPECTED_PREFIXES) for key in unexpected
        ):
            raise RobotBodyUnavailableError(
                f"SAM 3 이미지 모델 가중치가 체크포인트와 맞지 않습니다 (missing {missing[:3]}, unexpected {unexpected[:3]})"
            )
        mismatched = [
            key for key in set(own) & set(detector_state)
            if tuple(own[key].shape) != tuple(detector_state[key].shape)
        ]
        if mismatched:
            raise RobotBodyUnavailableError(f"SAM 3 이미지 모델 가중치 형상이 다릅니다: {mismatched[:3]}")
        result = model.load_state_dict(detector_state, strict=False)
        if set(result.missing_keys) != set(missing) or set(result.unexpected_keys) != set(unexpected):
            raise RobotBodyUnavailableError("SAM 3 이미지 모델 가중치 적재 결과가 예상과 다릅니다.")
        del state
        model.eval()
        processor = Sam3Processor(model, device="cuda", confidence_threshold=threshold)
        processor.datasetui_weights_note = {"missing": missing, "unexpected_prefixes": sorted({k.split(".")[2] for k in unexpected})}
        return processor
    except RobotBodyUnavailableError:
        raise
    except Exception as exc:
        raise RobotBodyUnavailableError(f"SAM 3 이미지 모델을 올리지 못했습니다: {exc}") from exc


class Sam3ImageDetector:
    """Per-frame "robotic arm" instances from the verified SAM 3 checkpoint."""

    def __init__(self, settings: Settings, *, threshold: float = DEFAULT_THRESHOLD):
        self.settings = settings
        self.threshold = threshold
        self._processor: Any = None
        self.checkpoint_sha256: str = ""

    def open(self, check_lease: Callable[[], None]) -> "Sam3ImageDetector":
        """Verify the checkpoint and (re)use the cached processor."""
        from datasetui.segmentation.engine import Sam3Engine

        checkpoint, digest = Sam3Engine(self.settings)._verified_checkpoint(check_lease)
        self.checkpoint_sha256 = digest
        key = f"{checkpoint}:{digest}:{self.threshold}"
        with _CACHE_LOCK:
            cached = _CACHED_DETECTOR.pop(key, None)
            stale = list(_CACHED_DETECTOR.items())
            _CACHED_DETECTOR.clear()
        for _, detector in stale:
            detector.shutdown()
        if cached is not None and _reuse():
            self._processor = cached._processor
        else:
            if cached is not None:
                cached.shutdown()
            self._processor = _build_image_processor(checkpoint, self.threshold)
        self._key = key
        return self

    def detect(self, rgb: np.ndarray, prompt: str = ARM_PROMPT) -> DetectionResult:
        if self._processor is None:
            raise RobotBodyUnavailableError("SAM 3 이미지 탐지기가 열려 있지 않습니다.")
        import torch
        from PIL import Image

        height, width = rgb.shape[:2]
        image = Image.fromarray(np.asarray(rgb, dtype=np.uint8), mode="RGB")
        with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
            state = self._processor.set_image(image)
            result = self._processor.set_text_prompt(prompt, dict(state))
        return instances_from_result(result, width, height)

    def release(self, *, succeeded: bool) -> None:
        """Keep the processor for the next job when allowed, else drop it; free cached CUDA blocks."""
        from datasetui.segmentation.engine import _release_cached_gpu_memory

        if succeeded and _reuse() and self._processor is not None:
            with _CACHE_LOCK:
                _CACHED_DETECTOR[self._key] = self
        else:
            self.shutdown()
        _release_cached_gpu_memory()

    def shutdown(self) -> None:
        self._processor = None


def shutdown_cached_detector() -> None:
    """Drop the cached image model (e.g. before retrying a video-predictor OOM)."""
    from datasetui.segmentation.engine import _release_cached_gpu_memory

    with _CACHE_LOCK:
        stale = list(_CACHED_DETECTOR.values())
        _CACHED_DETECTOR.clear()
    for detector in stale:
        detector.shutdown()
    _release_cached_gpu_memory()


class DetectorSession:
    """Context manager: open on enter, release on exit (dropping the model on failure)."""

    def __init__(self, settings: Settings, check_lease: Callable[[], None], *, detector: Any = None):
        self.settings = settings
        self.check_lease = check_lease
        self.detector = detector
        self._owned = detector is None

    def __enter__(self):
        if self._owned:
            from datasetui.robot_body.episode import stop_detection_process

            stop_detection_process()  # a kept detection process holds its own copy of the model
            self.detector = Sam3ImageDetector(self.settings).open(self.check_lease)
        return self.detector

    def __exit__(self, exc_type, exc, traceback_object):
        if self._owned and isinstance(self.detector, Sam3ImageDetector):
            if exc is not None:
                import traceback

                traceback.clear_frames(traceback_object)
            self.detector.release(succeeded=exc is None)
        return False
