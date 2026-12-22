"""Candidate thumbnails: the source frame where a candidate is largest, as
JPEG. The confirmation queue crops around the candidate with the mask tinted;
the editor's keep-object choice shows only the candidate's own pixels (fill):
the whole frame, or for a small candidate a window around it in the frame's
own shape, so every thumbnail of a camera has one size."""

from __future__ import annotations

import re
from io import BytesIO

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.database import Database

CANDIDATE_ID = re.compile(r"^[0-9]+-[0-9]+$")
MAX_WIDTH = 360
CROP_MARGIN = 0.5          # bbox grows by this fraction of its size on each side
MIN_CROP_PX = 160
TINT = np.array([0.0, 120.0, 255.0])
FILL_MIN_CROP_PX = 96      # fill: smallest window side, so a tiny candidate is zoomed up to ~5x
FILL_ZOOM_BELOW = 0.5      # fill: zoom in only when the window is at most half the frame


def _erode(mask: np.ndarray, iterations: int) -> np.ndarray:
    """Binary erosion with a 4-connected cross, numpy only (the api image has no scipy)."""
    out = mask
    for _ in range(iterations):
        shrunk = out.copy()
        shrunk[1:, :] &= out[:-1, :]
        shrunk[:-1, :] &= out[1:, :]
        shrunk[:, 1:] &= out[:, :-1]
        shrunk[:, :-1] &= out[:, 1:]
        # pixels on the image border lose their missing neighbour, as scipy does
        shrunk[0, :] = shrunk[-1, :] = False
        shrunk[:, 0] = shrunk[:, -1] = False
        out = shrunk
    return out


def _fill_window(mask: np.ndarray) -> tuple[int, int, int, int] | None:
    """(top, bottom, left, right) of a window around a small candidate, in the
    frame's own shape and inside the frame; None when the candidate is big
    enough to be seen in the whole frame."""
    height, width = mask.shape
    ys, xs = np.nonzero(mask)
    # 1st-99th percentile: a few stray mask pixels far away (SAM leaves some)
    # must not widen the window to the whole frame
    y0, y1 = (float(value) for value in np.percentile(ys, (1, 99)))
    x0, x1 = (float(value) for value in np.percentile(xs, (1, 99)))
    y1, x1 = y1 + 1, x1 + 1
    need_h = max((y1 - y0) * (1 + 2 * CROP_MARGIN), FILL_MIN_CROP_PX)
    need_w = max((x1 - x0) * (1 + 2 * CROP_MARGIN), FILL_MIN_CROP_PX)
    scale = max(need_h / height, need_w / width)
    if scale > FILL_ZOOM_BELOW:
        return None
    window_h, window_w = round(height * scale), round(width * scale)
    top = min(max(round((y0 + y1 - window_h) / 2), 0), height - window_h)
    left = min(max(round((x0 + x1 - window_w) / 2), 0), width - window_w)
    return top, top + window_h, left, left + window_w


def render_candidate_thumbnail(
    frame: np.ndarray, mask: np.ndarray | None, *, fill: bool = False
) -> bytes:
    """JPEG bytes: `frame` (HxWx3 uint8) cropped around `mask` (HxW bool) with the
    mask tinted and outlined. Without a mask the whole frame is returned, scaled.
    ``fill``: the mask's pixels as they are and black elsewhere (black all over
    without a mask), on the whole frame or, for a small candidate, on a window
    around it in the frame's shape; always the size the whole frame gets."""
    height, width = frame.shape[:2]
    canvas = frame.astype(np.float32)
    if fill:
        shown = mask if mask is not None and mask.shape == (height, width) else None
        if shown is None:
            canvas[:] = 0.0
        else:
            canvas[~shown] = 0.0
            window = _fill_window(shown) if shown.any() else None
            if window is not None:
                top, bottom, left, right = window
                canvas = canvas[top:bottom, left:right]
    elif mask is not None and mask.shape == (height, width) and mask.any():
        canvas[mask] = canvas[mask] * 0.55 + TINT * 0.45
        edge = mask ^ _erode(mask, 2)
        canvas[edge] = 255.0
        ys, xs = np.nonzero(mask)
        y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        pad_y = max(int((y1 - y0) * CROP_MARGIN), (MIN_CROP_PX - (y1 - y0)) // 2, 0)
        pad_x = max(int((x1 - x0) * CROP_MARGIN), (MIN_CROP_PX - (x1 - x0)) // 2, 0)
        y0, y1 = max(0, y0 - pad_y), min(height, y1 + pad_y)
        x0, x1 = max(0, x0 - pad_x), min(width, x1 + pad_x)
        canvas = canvas[y0:y1, x0:x1]
    image = Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), mode="RGB")
    if fill:
        size = (min(width, MAX_WIDTH), max(1, round(height * min(width, MAX_WIDTH) / width)))
        if image.size != size:
            image = image.resize(size, Image.Resampling.LANCZOS)
    elif image.width > MAX_WIDTH:
        image = image.resize((MAX_WIDTH, max(1, round(image.height * MAX_WIDTH / image.width))), Image.Resampling.LANCZOS)
    output = BytesIO()
    image.save(output, format="JPEG", quality=82)
    return output.getvalue()


def candidate_thumbnail(
    database: Database,
    settings: Settings,
    preview_id: str,
    candidate_id: str,
    frame_index: int,
    *,
    fill: bool = False,
) -> bytes:
    """Thumbnail of one candidate of a finished preview on `frame_index`
    (``fill``: see render_candidate_thumbnail).

    The frame comes from the preview's own original.mp4 (hash-verified like the
    other artifacts); the mask from the candidate's per-frame instance file.
    """
    import secrets

    from datasetui.segmentation.frames import safe_snapshot_path, verified_file_sha256
    from datasetui.segmentation.media import decode_frame
    from datasetui.segmentation.preview import preview_directory

    if not CANDIDATE_ID.fullmatch(candidate_id):
        raise ValueError("후보 번호가 올바르지 않습니다.")
    job = database.get_job(preview_id)
    if job["kind"] != "segmentation.preview" or job["status"] != "succeeded":
        raise ValueError("미리보기가 아직 완료되지 않았습니다.")
    result = job.get("result") or {}
    frame_count = int(result.get("frame_count") or 0)
    if frame_index < 0 or (frame_count and frame_index >= frame_count):
        raise ValueError("프레임 번호가 미리보기 범위를 벗어났습니다.")
    root = preview_directory(settings, preview_id)
    video = root / "original.mp4"
    expected = result.get("artifact_hashes", {}).get("original.mp4")
    if video.is_symlink() or not video.is_file() or not expected or not secrets.compare_digest(
        verified_file_sha256(video), expected
    ):
        raise ValueError("미리보기 영상이 변경되었습니다. 새 미리보기를 생성하세요.")
    frame = decode_frame(video, frame_index)
    mask_path = safe_snapshot_path(root, root / "instances" / candidate_id / f"{frame_index:06d}.png")
    mask = None
    if mask_path.is_file():
        with Image.open(mask_path) as image:
            mask = np.asarray(image.convert("L")) > 0
    return render_candidate_thumbnail(frame, mask, fill=fill)
