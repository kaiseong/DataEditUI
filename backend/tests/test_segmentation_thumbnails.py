from io import BytesIO

import numpy as np
import pytest
from PIL import Image

from datasetui.segmentation.thumbnails import MAX_WIDTH, candidate_thumbnail, render_candidate_thumbnail


def test_render_candidate_thumbnail_crops_around_the_mask_and_tints_it():
    frame = np.full((480, 640, 3), 200, dtype=np.uint8)
    mask = np.zeros((480, 640), dtype=bool)
    mask[300:380, 100:160] = True
    data = render_candidate_thumbnail(frame, mask)
    image = Image.open(BytesIO(data))
    assert image.format == "JPEG"
    assert image.width <= MAX_WIDTH
    # the crop is a window around the mask, not the whole 4:3 frame
    assert 0.8 < image.width / image.height < 1.6
    pixels = np.asarray(image.convert("RGB")).astype(float)
    assert pixels[..., 2].mean() > pixels[..., 0].mean() + 5   # tinted blue where the mask is


def test_render_without_mask_returns_the_scaled_frame():
    frame = np.full((480, 640, 3), 120, dtype=np.uint8)
    image = Image.open(BytesIO(render_candidate_thumbnail(frame, None)))
    assert image.width == MAX_WIDTH and image.height == 270


def test_candidate_thumbnail_rejects_malformed_candidate_ids():
    with pytest.raises(ValueError, match="후보 번호"):
        candidate_thumbnail(None, None, "00000000-0000-0000-0000-000000000000", "../x", 0)


def test_fill_shows_only_the_candidates_pixels_on_the_whole_frame():
    # A smooth frame: its colours survive the downscale and JPEG.
    ys, xs = np.mgrid[0:480, 0:640]
    frame = np.stack(
        [60 + xs * 180 // 640, 60 + ys * 180 // 480, np.full_like(xs, 150)], axis=-1
    ).astype(np.uint8)
    mask = np.zeros((480, 640), dtype=bool)
    mask[100:300, 200:400] = True
    image = Image.open(BytesIO(render_candidate_thumbnail(frame, mask, fill=True)))
    # the whole frame (scaled to MAX_WIDTH), not a crop around the candidate
    assert (image.width, image.height) == (MAX_WIDTH, 270)
    pixels = np.asarray(image.convert("RGB").resize((640, 480))).astype(float)
    inside = pixels[120:280, 220:380]
    expected = frame[120:280, 220:380].astype(float)
    assert np.abs(inside - expected).mean() < 8    # the frame's own colours (JPEG)
    outside = np.concatenate([pixels[:80].ravel(), pixels[320:].ravel()])
    assert outside.mean() < 3                        # black away from the candidate


def test_fill_without_a_mask_is_black():
    frame = np.full((480, 640, 3), 200, dtype=np.uint8)
    image = Image.open(BytesIO(render_candidate_thumbnail(frame, None, fill=True)))
    assert (image.width, image.height) == (MAX_WIDTH, 270)
    assert np.asarray(image.convert("L")).max() < 5


@pytest.mark.parametrize("top, left", [(230, 310), (0, 0), (456, 612)])
def test_fill_zooms_in_on_a_small_candidate_in_the_frames_shape(top, left):
    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    frame[top : top + 24, left : left + 28] = (220, 40, 40)
    mask = np.zeros((480, 640), dtype=bool)
    mask[top : top + 24, left : left + 28] = True
    image = Image.open(BytesIO(render_candidate_thumbnail(frame, mask, fill=True)))
    # the size the whole frame gets, so one camera's thumbnails line up
    assert (image.width, image.height) == (MAX_WIDTH, 270)
    pixels = np.asarray(image.convert("RGB")).astype(float)
    red = (pixels[..., 0] > 120) & (pixels[..., 1] < 100)
    # 0.2 % of the frame; zoomed it fills a few % of the thumbnail, wherever it is
    assert red.mean() > 0.02


def test_fill_zoom_ignores_a_few_stray_pixels_far_away():
    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    frame[300:400, 400:460] = (220, 40, 40)
    mask = np.zeros((480, 640), dtype=bool)
    mask[300:400, 400:460] = True
    mask[5, 5] = mask[470, 20] = True   # specks: the full bbox would be the whole frame
    image = Image.open(BytesIO(render_candidate_thumbnail(frame, mask, fill=True)))
    assert (image.width, image.height) == (MAX_WIDTH, 270)
    pixels = np.asarray(image.convert("RGB")).astype(float)
    red = (pixels[..., 0] > 120) & (pixels[..., 1] < 100)
    # 2 % of the frame; zoomed about 2x it covers far more of the thumbnail
    assert red.mean() > 0.06

