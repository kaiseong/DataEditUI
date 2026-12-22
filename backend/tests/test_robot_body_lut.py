from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from datasetui.robot_body import lut as lut_module  # noqa: E402


def _frames(rng, finger_mask, count, noise=40.0):
    """Random bright backgrounds with a dark, still finger blob."""
    for _ in range(count):
        frame = rng.uniform(120.0, 250.0, size=finger_mask.shape)
        frame += rng.normal(0.0, noise, size=finger_mask.shape)
        frame[finger_mask] = 20.0 + rng.normal(0.0, 3.0, size=int(finger_mask.sum()))
        yield np.clip(frame, 0, 255)


def test_finger_lut_from_synthetic_frames():
    rng = np.random.default_rng(0)
    height, width = 64, 48
    open_fingers = np.zeros((height, width), dtype=bool)
    open_fingers[36:, 2:14] = True      # left finger touching the bottom border (336 px)
    open_fingers[36:, 34:46] = True     # right finger
    closed_fingers = np.zeros((height, width), dtype=bool)
    closed_fingers[36:, 14:26] = True
    closed_fingers[36:, 26:38] = True
    accumulator = lut_module.LutAccumulator(width, height)
    for gray in _frames(rng, open_fingers, 400):
        accumulator.add(gray, 0.98)
    for gray in _frames(rng, closed_fingers, 400):
        accumulator.add(gray, 0.02)
    # a bright still object in a sparse transition bin must not become gripper
    for _ in range(20):
        frame = np.full((height, width), 200.0)
        frame[10:20, 10:20] = 240.0
        frame[40:, 10:16] = 20.0
        accumulator.add(frame, 0.5)
    result = lut_module.finalize_lut(accumulator)
    assert set(result.bins) >= {0, 10, 5}
    open_mask = result(0.99)
    assert (open_mask & open_fingers).sum() / open_fingers.sum() > 0.9
    assert (open_mask & ~open_fingers).sum() < 0.1 * open_fingers.sum()
    closed_mask = result(0.0)
    assert (closed_mask & closed_fingers).sum() / closed_fingers.sum() > 0.9
    # the sparse bin is clipped to the hull of its dense neighbours (finger travel region)
    assert 5 in result.sparse
    sparse_mask = result(0.5)
    assert not sparse_mask[10:20, 10:20].any()
    # lookups fall back to the nearest populated bin
    assert np.array_equal(result(0.3), result(0.0)) or np.array_equal(result(0.3), result(0.5))


def test_lut_round_trip(tmp_path: Path):
    masks = {0: np.zeros((8, 6), dtype=bool), 10: np.ones((8, 6), dtype=bool)}
    masks[0][5:, :2] = True
    original = lut_module.LutMasks(
        edges=np.asarray(lut_module.DEFAULT_EDGES), masks=masks, counts=[300] + [0] * 9 + [400], sparse=[]
    )
    written = lut_module.save_lut(tmp_path, original)
    assert {"lut.json", "bin00_mask.png", "bin10_mask.png"} == set(written)
    loaded = lut_module.load_lut(tmp_path)
    assert loaded.bins == [0, 10]
    assert np.array_equal(loaded(0.01), masks[0])
    assert np.array_equal(loaded(0.5), masks[0])  # nearest lower populated bin
    assert np.array_equal(loaded(1.0), masks[10])
    assert loaded.opening_of(10) == 0.975


def test_dark_fraction_targets_keep_moving_edges_and_drop_floating_blobs():
    rng = np.random.default_rng(2)
    height, width = 64, 48
    accumulator = lut_module.LutAccumulator(width, height)
    for index in range(40):
        frame = rng.uniform(150.0, 250.0, size=(height, width))
        shift = index % 3                      # the finger edge moves 2 px inside the bin
        frame[40:, 2 + shift:14 + shift] = 20.0
        frame[46:56, 28:36] = 20.0             # a held cable: dark but floating, clear of the finger and the border
        accumulator.add(frame, 0.98)
    assert accumulator.counts[10] == 40
    fraction = accumulator.dark_fraction(10)
    assert fraction[50, 8] == 1.0 and fraction[50, 40] == 0.0
    targets = lut_module.finger_targets(accumulator, dense_frames=10, sure=0.6, ymin_fraction=0.5)
    assert list(targets) == [10]
    target = targets[10]
    assert target[50, 3:15].all()              # the whole finger incl. the edge that moved
    assert not target[50:, 20:28].any()        # the floating cable is not a finger
    corridor = np.zeros((height, width), dtype=bool)
    corridor[:, 30:] = True
    assert not lut_module.finger_targets(accumulator, dense_frames=10, corridor=corridor)


def test_render_lut_unions_the_bin_openings_and_round_trips(tmp_path: Path):
    height, width = 64, 48
    calls: list[float] = []

    def render(opening: float) -> np.ndarray:
        calls.append(opening)
        mask = np.zeros((height, width), dtype=bool)
        column = int(round(10 + 20 * opening))     # the finger slides with the opening
        mask[40:, column:column + 4] = True
        return mask

    result = lut_module.render_lut(render, lut_module.DEFAULT_EDGES, [0] * 11, dilate_px=1, samples_per_bin=3)
    assert result.source == "render" and result.dilate_px == 1 and result.bins == list(range(11))
    assert calls[:3] == [0.0, 0.025, 0.05]
    bin5 = result(0.5)
    assert bin5[50, 18:24].all()                   # openings 0.45..0.55 -> columns 19..21 (+4 wide, dilated)
    assert not bin5[:38].any()
    written = lut_module.save_lut(tmp_path, result)
    assert len(written) == 12
    loaded = lut_module.load_lut(tmp_path)
    assert loaded.source == "render" and loaded.dilate_px == 1
    assert np.array_equal(loaded(0.5), bin5)


def test_dark_targets_join_their_bins_and_window_masks_span_bins():
    from datasetui.robot_body.lut import add_dark_targets, render_lut, window_mask

    def fingers(opening):
        mask = np.zeros((40, 30), dtype=bool)
        mask[30:, int(2 + 10 * opening)] = True
        return mask

    lut = render_lut(fingers, (0.0, 0.2, 0.4, 0.6), [5, 5, 5], dilate_px=0, samples_per_bin=1)
    held = np.zeros((40, 30), dtype=bool)
    held[30:35, 4:12] = True                 # a held part on bin 1's finger (column 4) and beside it
    held[5:10, 20:25] = True                 # a dark blob apart from the finger (a cable, a shadow)
    grown = add_dark_targets(lut, {1: held, 7: held}, dilate_px=1)
    assert grown.masks[1][29:36, 5:12].all() and grown.masks[1][lut.masks[1]].all()
    assert not grown.masks[1][:20].any()     # the detached blob is not added
    assert not grown.masks[1][20:28, 20:].any()
    assert np.array_equal(grown.masks[0], lut.masks[0]) and np.array_equal(grown.masks[2], lut.masks[2])
    assert not lut.masks[1][20, 20]          # the input lookup is unchanged
    assert np.array_equal(window_mask(lut, 0.1, 0.1), lut(0.1))
    assert np.array_equal(window_mask(lut, 0.1, 0.5), lut.masks[0] | lut.masks[1] | lut.masks[2])
    assert np.array_equal(window_mask(lut, -1.0, 9.0), lut.masks[0] | lut.masks[1] | lut.masks[2])


def test_still_lut_follows_the_own_opening_in_the_fitted_bins_only(tmp_path: Path):
    from datasetui.robot_body.lut import STILL_STEP, add_dark_targets, render_lut, still_lut

    def fingers(opening):
        mask = np.zeros((40, 300), dtype=bool)
        mask[30:, int(round(1000 * opening)) : int(round(1000 * opening)) + 3] = True   # 10 px per 0.01 of opening
        return mask

    rendered = render_lut(fingers, (0.0, 0.1, 0.2, 0.3), [5, 5, 5], dilate_px=0, samples_per_bin=3)
    held = np.zeros((40, 300), dtype=bool)
    held[30:35, 150:170] = True                       # a held part on bin 1's finger at opening 0.15
    lut = add_dark_targets(rendered, {1: held}, dilate_px=0)
    still = still_lut(fingers, lut, {0, 2}, dilate_px=0)
    assert STILL_STEP == 0.01 and len(still.masks) == 100 and still.edges[-1] == lut.edges[-1]
    assert still.source == "render_still"
    # opening 0.05 in fitted bin 0: fingers rendered at 0.045, 0.055 and 0.065 only, not across the coarse bin
    cols, coarse = np.nonzero(still(0.05)[35])[0], np.nonzero(lut(0.05)[35])[0]
    assert (cols.min(), cols.max()) == (45, 67) and (coarse.min(), coarse.max()) == (0, 102)
    # bin 1 (not fitted, the held part) keeps its coarse mask; fitted bin 2 is narrowed
    assert np.array_equal(still(0.12), lut(0.12)) and still(0.12)[32, 150:170].all()
    assert not np.array_equal(still(0.25), lut(0.25))
    written = lut_module.save_lut(tmp_path, still)
    assert len(written) == 101
    assert np.array_equal(lut_module.load_lut(tmp_path)(0.12), still(0.12))


def test_finger_reach_measures_both_ways_in_the_bottom_band_only():
    from datasetui.robot_body.lut import finger_reach

    render = np.zeros((40, 60), dtype=bool)
    render[20:, 10:20] = True
    fingers = np.zeros((40, 60), dtype=bool)
    fingers[20:, 12:23] = True          # 3 px further out on the right, 2 px inside on the left
    fingers[34:, 40:50] = True          # a dark blob apart from the render: not finger
    fingers[0:30, 21:23] = True         # above the bottom band: not measured
    reach = finger_reach(render, fingers, corridor_px=5)
    assert len(reach["short"]) == 8 and set(reach["short"]) == {3.0} and set(reach["wide"]) == {2.0}
    assert finger_reach(render, np.zeros_like(render), corridor_px=5) is None


def test_finger_tops_of_two_fingers_and_of_one_joined_mask():
    from datasetui.robot_body.lut import finger_tops, tops_tilt_deg

    mask = np.zeros((64, 48), dtype=bool)
    mask[40:, 4:10] = True
    mask[36:, 38:44] = True
    tops = finger_tops(mask, min_component_px=10)
    assert [top for top, _ in tops] == [40, 36] and tops[0][1] < tops[1][1]
    assert tops_tilt_deg(tops) < 0
    mask[60:, :] = True                       # joined by the gripper body at the bottom
    assert [top for top, _ in finger_tops(mask, min_component_px=10)] == [40, 36]
    assert finger_tops(np.zeros((64, 48), dtype=bool)) is None


def _two_fingers(opening: float, height: int = 160, width: int = 120) -> np.ndarray:
    """Two 10 px wide finger plates in the bottom of a wrist view that move apart by 40 px per unit of opening."""
    mask = np.zeros((height, width), dtype=bool)
    left = int(round(45 - 40 * opening))
    mask[110:, left: left + 10] = True
    mask[110:, width - left - 10: width - left] = True
    return mask


def _picture(fingers: np.ndarray, background: float = 200.0) -> np.ndarray:
    gray = np.full(fingers.shape, background)
    gray[fingers] = 20.0
    return gray


def test_fine_lut_draws_the_bare_fingers_per_step_over_the_whole_range(tmp_path: Path):
    from scipy import ndimage

    from datasetui.robot_body.lut import FINE_STEP, fine_lut, load_fine_lut, save_fine_lut

    calls: list[float] = []

    def render(opening: float) -> np.ndarray:
        calls.append(opening)
        return _two_fingers(opening)

    fine = fine_lut(render, dilate_px=2)
    assert FINE_STEP == 0.01 and fine.masks.bins == list(range(100)) and fine.masks.source == "render_fine"
    assert len(set(calls)) == len(calls)   # each opening is rendered once
    for index in (0, 13, 37, 99):          # every bin, also the ones a v3 still lookup copied from its coarse bin
        low, high = max(index * 0.01 - 0.005, 0.0), min(index * 0.01 + 0.015, 1.0)
        union = np.logical_or.reduce([_two_fingers(o) for o in np.linspace(low, high, 3)])
        assert np.array_equal(fine.masks.masks[index], ndimage.binary_dilation(union, iterations=2))
    # the outer-edge table: rows of the bottom quarter, the bare fingers' outer columns at the bin's centre
    row = int(np.nonzero(fine.rows == 130)[0][0])
    assert fine.left[30, row] == int(round(45 - 40 * 0.305)) and fine.right[30, row] == 120 - fine.left[30, row] - 1
    assert (fine.left[:, fine.rows < 110] == -1).all()
    # union over a range of bins; bins are clipped to the table
    assert np.array_equal(fine.union(10, 12), fine.masks.masks[10] | fine.masks.masks[11] | fine.masks.masks[12])
    assert np.array_equal(fine.union(-3, 0), fine.masks.masks[0]) and fine.bin(1.0) == 99 and fine.bin(-0.2) == 0
    written = save_fine_lut(tmp_path, fine)
    assert "edges.json" in written and len(written) == 102
    loaded = load_fine_lut(tmp_path)
    assert np.array_equal(loaded.left, fine.left) and np.array_equal(loaded.rows, fine.rows)
    assert np.array_equal(loaded.union(20, 25), fine.union(20, 25))


def test_fine_window_range_takes_the_picture_when_a_part_stops_the_fingers():
    from datasetui.robot_body.lut import fine_lut

    fine = fine_lut(_two_fingers, dilate_px=2)
    blocked = _picture(_two_fingers(0.3))       # the fingers stopped at 0.3 on a part ...
    # ... while the state says 0.10 (steady): the picture's opening replaces the state's, +-1 bin
    first, last, source = fine.window_range(0.10, 0.10, blocked)
    steps, near_low, near_high = fine.seen(blocked, 0.10)
    assert source == "image" and (first, last) == (near_low - 1, near_high + 1) and first <= 29 and last >= 31 and last - first <= 20   # 0.4 px per bin here
    # the fingers where the state says: no change
    assert fine.window_range(0.30, 0.30, blocked) == (30, 30, "state")
    assert fine.window_range(0.10, 0.10, None) == (10, 10, "state")
    # no fingers to see (a dark or a flat picture): the state's openings
    assert fine.seen(np.full(blocked.shape, 30.0), 0.10) is None
    assert fine.window_range(0.10, 0.10, np.full(blocked.shape, 30.0)) == (10, 10, "state")
    assert fine.window_range(0.10, 0.10, np.full(blocked.shape, 200.0)) == (10, 10, "state")
    # a moving frame keeps the openings of its window and adds the picture's
    assert fine.window_range(0.05, 0.12, blocked) == (5, last, "image")
    # the picture is only searched from 3 bins under the state's lowest opening upward
    closed = _picture(_two_fingers(0.02))
    assert fine.window_range(0.30, 0.30, closed) == (30, 30, "state")
    steps = fine.steps(blocked, [10, 30])
    assert steps[1] > 100 and steps[0] < 40


def test_fine_window_range_without_fingers_in_the_picture_adds_the_hold_bins():
    """A held frame (outside the fitted bins) whose picture shows no fingers: the state's bins plus the hold_bins the
    calibration measured (wider, not a cut finger); a fitted (closed / open) frame or a lookup without hold_bins
    keeps the state's bins."""
    from datasetui.robot_body.lut import fine_lut

    fine = fine_lut(_two_fingers, dilate_px=2)
    dark = np.full((160, 120), 30.0)
    assert fine.window_range(0.14, 0.14, dark, held=True) == (14, 14, "state")      # no hold_bins measured
    fine.hold_bins = (-1, 13)
    assert fine.window_range(0.14, 0.14, dark, held=True) == (13, 27, "unseen")
    assert fine.window_range(0.14, 0.14, None, held=True) == (13, 27, "unseen")    # no picture at all
    assert fine.window_range(0.14, 0.14, dark, held=False) == (14, 14, "state")
    assert fine.window_range(0.10, 0.20, dark, held=True) == (9, 33, "unseen")      # a moving frame: its window too
    assert fine.window_range(0.95, 0.99, dark, held=True) == (94, 99, "unseen")     # clipped to the table
    fine.hold_bins = (2, 5)                                                         # always keeps the state's bins
    assert fine.window_range(0.14, 0.14, dark, held=True) == (14, 19, "unseen")
    # the fingers visible where the state says: the hold_bins are not added
    assert fine.window_range(0.30, 0.30, _picture(_two_fingers(0.3)), held=True)[2] == "state"
    assert fine.window_range(0.30, 0.30, _picture(_two_fingers(0.3)), held=True)[:2] == (30, 30)


def test_fine_window_range_hold_near_adds_the_pictures_bins_under_a_fitting_state():
    """With hold_near a steady held frame whose state fits the picture also takes the picture's best bins (fingers
    a little more closed than the state); never above `below` bins over the state, never on a moving or fitted
    frame."""
    from datasetui.robot_body.lut import fine_lut

    fine = fine_lut(_two_fingers, dilate_px=2)
    picture = _picture(_two_fingers(0.28))
    steps, near_low, near_high = fine.seen(picture, 0.30)
    assert near_low < 30 and fine.window_range(0.30, 0.30, picture, held=True) == (30, 30, "state")
    fine.hold_near = True
    first, last, source = fine.window_range(0.30, 0.30, picture, held=True)
    assert source == "state" and first == near_low and last == min(max(near_high, 30), 33)   # at most `below` (3) over
    assert fine.window_range(0.30, 0.30, picture, held=False) == (30, 30, "state")
    assert fine.window_range(0.29, 0.33, picture, held=True)[:2] == (29, 33)


def test_load_fine_lut_takes_the_records_image_check_not_the_code_constants(tmp_path: Path, monkeypatch):
    """The apply uses the step and image check the record keeps: changing the module's constants afterwards does not
    change a calibration already made; keys missing in a record switch their step off."""
    from datasetui.robot_body import lut as lut_module
    from datasetui.robot_body.lut import fine_lut, load_fine_lut, save_fine_lut

    save_fine_lut(tmp_path, fine_lut(_two_fingers, dilate_px=2))
    entry = {"step": 0.01, "image_check": {"min_step": 40.0, "ratio": 0.5, "below_bins": 3, "near": 0.9,
                                           "hold_bins": [-2, 13], "hold_near": True}}
    blocked = _picture(_two_fingers(0.3))
    loaded = load_fine_lut(tmp_path, entry)
    assert (loaded.min_step, loaded.ratio, loaded.below, loaded.near) == (40.0, 0.5, 3, 0.9)
    assert loaded.hold_bins == (-2, 13) and loaded.hold_near and loaded.image_check() == entry["image_check"]
    before = loaded.window_range(0.10, 0.10, blocked)
    monkeypatch.setattr(lut_module, "IMAGE_MIN_STEP", 1000.0)
    monkeypatch.setattr(lut_module, "IMAGE_RATIO", 0.0)
    monkeypatch.setattr(lut_module, "IMAGE_BELOW", 0)
    monkeypatch.setattr(lut_module, "FINE_STEP", 0.5)
    again = load_fine_lut(tmp_path, entry)
    assert again.window_range(0.10, 0.10, blocked) == before and before[2] == "image"
    # the record's values rule: a record asking for a higher step threshold sees no fingers here
    strict = load_fine_lut(tmp_path, {"step": 0.01, "image_check": {**entry["image_check"], "min_step": 1000.0}})
    assert strict.window_range(0.10, 0.10, blocked, held=True) == (8, 23, "unseen")
    draft = load_fine_lut(tmp_path, {"step": 0.01, "image_check": {"min_step": 40.0, "ratio": 0.5, "below_bins": 3, "near": 0.9}})
    assert draft.hold_bins is None and draft.hold_near is False
