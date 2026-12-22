"""Confirmed object masks ("anchors").

A sample shows one frame. When an object looks right there, the user confirms
that mask. Episode runs then start the object from exactly this mask instead
of re-identifying a one-frame detection candidate, which SAM often splits
differently when it grounds the same frame inside a video.

Masks are content addressed and immutable: `jobs_root/segmentation-anchors/
<sha256>.png`, with `<sha256>.json` recording where the mask was confirmed. The
same pixels can be confirmed on several frames (a still object, a fixed camera),
so the record keeps every confirmation in `frames`; its top-level fields are the
first one.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import uuid
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.segmentation.errors import SegmentationGuidanceError

ANCHOR_DIRECTORY = "segmentation-anchors"


def anchors_root(settings: Settings) -> Path:
    return settings.jobs_root / ANCHOR_DIRECTORY


def _safe_file(root: Path, name: str) -> Path:
    path = root / name
    if root.is_symlink() or path.is_symlink() or path.parent != root:
        raise ValueError("확정 마스크를 저장할 위치를 쓸 수 없습니다. 관리자에게 알려 주세요.")
    return path


def _replace(path: Path, data: bytes) -> None:
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_bytes(data)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _write_once(path: Path, data: bytes) -> None:
    if path.exists():
        return
    _replace(path, data)


@contextmanager
def _locked(root: Path, digest: str):
    """Serialise confirmations of one mask across API workers."""
    with _safe_file(root, f".{digest}.lock").open("a+b") as stream:
        fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


_CONFIRMATION_KEYS = ("dataset_id", "video_key", "episode_index", "frame_index", "sample_id", "object_id")


def confirmations(meta: dict[str, Any]) -> list[dict[str, Any]]:
    """Every (dataset, camera, episode, frame) the mask was confirmed on; older
    records have no `frames` and hold exactly one."""
    frames = meta.get("frames")
    if frames:
        return list(frames)
    return [{key: meta[key] for key in _CONFIRMATION_KEYS if key in meta}]


def _record_confirmation(root: Path, digest: str, entry: dict[str, Any]) -> None:
    path = _safe_file(root, f"{digest}.json")
    with _locked(root, digest):
        if path.is_file():
            meta = json.loads(path.read_text(encoding="utf-8"))
            frames = confirmations(meta)
            if any(
                all(frame.get(key) == entry[key] for key in ("dataset_id", "video_key", "episode_index", "frame_index"))
                for frame in frames
            ):
                return
            meta = {**meta, "frames": frames + [entry]}
        else:
            meta = {**entry, "frames": [entry]}
        _replace(path, json.dumps(meta, sort_keys=True).encode())


def encode_anchor_mask(mask: np.ndarray) -> tuple[bytes, str]:
    """A confirmed mask's PNG bytes and their sha256, the digest prompts carry."""
    buffer = BytesIO()
    Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(buffer, format="PNG")
    data = buffer.getvalue()
    return data, hashlib.sha256(data).hexdigest()


def create_anchor(database, settings: Settings, *, sample_id: str, profile_id: str, object_id: int) -> dict[str, Any]:
    """Store the object's mask from a finished sample of this profile."""
    from datasetui.segmentation.frames import verified_file_sha256

    job = database.get_job(str(sample_id))
    if (
        job["kind"] != "segmentation.sample"
        or job["status"] != "succeeded"
        or job["profile_id"] != str(profile_id)
    ):
        raise SegmentationGuidanceError("완료된 본인 샘플의 마스크만 확정할 수 있습니다.")
    result = job["result"] or {}
    spec = job["payload"]["spec"]
    name = f"object-{int(object_id)}.png"
    expected = (result.get("artifacts") or {}).get(name)
    if not expected:
        raise SegmentationGuidanceError(
            f"객체 {object_id}의 샘플 마스크가 없습니다. 후보를 고른 뒤 샘플을 다시 만드세요."
        )
    samples = settings.jobs_root / "segmentation-samples"
    path = _safe_file(samples / str(sample_id), name)
    if samples.is_symlink() or verified_file_sha256(path) != expected:
        raise ValueError("샘플 결과 파일이 바뀌었습니다. 샘플을 다시 만든 뒤 확정하세요.")
    with Image.open(path) as image:
        mask = np.asarray(image.convert("L")) > 0
    if not mask.any():
        raise SegmentationGuidanceError(f"객체 {object_id}의 마스크가 이 프레임에서 비어 있습니다.")
    data, digest = encode_anchor_mask(mask)
    root = anchors_root(settings)
    root.mkdir(parents=True, exist_ok=True)
    meta = {
        "dataset_id": str(spec["dataset_id"]),
        "episode_index": int(spec["episode_index"]),
        "video_key": spec["video_key"],
        "frame_index": int(result["source_frame_index"]),
        "width": int(mask.shape[1]),
        "height": int(mask.shape[0]),
        "sample_id": str(sample_id),
        "object_id": int(object_id),
    }
    _write_once(_safe_file(root, f"{digest}.png"), data)
    _record_confirmation(root, digest, meta)
    return {
        "mask_sha256": digest,
        "object_id": int(object_id),
        "frame_index": meta["frame_index"],
        "area_pixels": int(mask.sum()),
    }


def anchor_meta(settings: Settings, digest: str) -> dict[str, Any]:
    """The mask's record; `frames` always lists its confirmations."""
    path = _safe_file(anchors_root(settings), f"{digest}.json")
    if not path.is_file():
        raise SegmentationGuidanceError("확정한 마스크를 찾을 수 없습니다. 샘플에서 다시 확정하세요.")
    meta = json.loads(path.read_text(encoding="utf-8"))
    return {**meta, "frames": confirmations(meta)}


def load_anchor_masks(settings: Settings, prompts) -> dict[str, np.ndarray]:
    """Masks by digest, verified against their content address."""
    masks = {}
    digests = [getattr(prompt, "anchor_sha256", None) for prompt in prompts]
    if not any(digests):
        return masks
    root = anchors_root(settings)
    for digest in digests:
        if not digest or digest in masks:
            continue
        data = _safe_file(root, f"{digest}.png").read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("확정 마스크 파일이 바뀌었습니다. 해당 프레임의 마스크를 다시 확정하세요.")
        with Image.open(BytesIO(data)) as image:
            masks[digest] = np.asarray(image.convert("L")) > 0
    return masks


def validate_anchor_references(settings: Settings, spec) -> None:
    """An anchor belongs to the dataset camera and its episode frame."""
    for prompt in spec.prompts:
        if not prompt.anchor_sha256:
            continue
        meta = anchor_meta(settings, prompt.anchor_sha256)
        here = [
            frame for frame in meta["frames"]
            if frame["dataset_id"] == str(spec.dataset_id) and frame["video_key"] == spec.video_key
        ]
        if not here:
            raise SegmentationGuidanceError(
                f"객체 {prompt.object_id or ''}의 확정 마스크가 다른 데이터셋·카메라의 것입니다."
            )
        if not any(
            frame["episode_index"] == spec.episode_index and frame["frame_index"] == prompt.frame_index
            for frame in here
        ):
            where = ", ".join(f"에피소드 {f['episode_index']} 프레임 {f['frame_index']}" for f in here[:3])
            raise SegmentationGuidanceError(
                f"객체 {prompt.object_id or ''}의 확정 마스크는 {where}의 것입니다. 이 에피소드에서 다시 확정하세요."
            )
