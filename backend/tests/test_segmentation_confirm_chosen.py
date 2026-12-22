"""Chosen candidates are kept from their prompt frame.

Upstream SAM 3.1 "masklet confirmation" leaves a track out of the output until it
has been matched to a detection on 3 consecutive frames, and the engine writes a
chosen member the response does not carry as an empty mask: of three parts chosen
on frame 0, some would start only many frames later. `_HidingPredictor` plays that rule in
small: member 91 is left out of the responses before frame 2 unless it was
confirmed. The adapter tests use a predictor state shaped like the installed one
(`_all_inference_states[session]['state']['tracker_metadata']`).
"""

from __future__ import annotations

import enum
import json
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from uuid import UUID

import numpy as np
import pytest
from PIL import Image

import datasetui.segmentation.engine as sam3_engine
from datasetui.segmentation import object_cache
from datasetui.segmentation.contract import RegionPrompt, SegmentationSpec
from datasetui.segmentation.preview import canonical_hash, review_signal_counts
from datasetui.segmentation.selection import chosen_missing_signals, detection_signals

H = W = 4
FRAMES = 3
SAMPLE = "00000000-0000-0000-0000-0000000000c1"
LEFT = np.zeros((H, W), dtype=bool)
LEFT[:, :2] = True
RIGHT = ~LEFT
BOX = np.zeros((H, W), dtype=bool)
BOX[0, 0] = True
CHOSEN = {
    "object_id": 2, "frame_index": 0, "target": "protect", "text": "metal part",
    "confidence_threshold": 0.5,
    "selected_candidates": [{"sample_id": SAMPLE, "candidate_id": "2-0"},
                            {"sample_id": SAMPLE, "candidate_id": "2-1"}],
}
POINTS = {"object_id": 3, "frame_index": 0, "target": "protect", "points": [{"x": 0.1, "y": 0.1, "label": 1}]}
REFERENCES = {(SAMPLE, "2-0"): LEFT, (SAMPLE, "2-1"): RIGHT}


def _response(frame, items):
    ids = list(items)
    return {"frame_index": frame, "outputs": {
        "out_obj_ids": np.array(ids, dtype=int), "out_probs": np.array([0.9] * len(ids)),
        "out_binary_masks": np.array([items[i] for i in ids]).reshape(len(ids), H, W)}}


class _HidingPredictor:
    """Text grounds tracks 70 (LEFT) and 91 (RIGHT); 91 is not output before
    frame 2 unless confirmed. Point prompts track their own small box."""

    def __init__(self):
        self.requests = []
        self.sessions = 0
        self.closed = []

    def handle_request(self, request):
        self.requests.append(request)
        if request["type"] == "start_session":
            self.sessions += 1
            self.confirmed, self.tracked = set(), {}
            return {"session_id": f"s{self.sessions}"}
        if request["type"] == "close_session":
            self.closed.append(request["session_id"])
            return {"is_success": True}
        if request.get("text"):
            self.tracked = {70: LEFT, 91: RIGHT}
            return _response(request["frame_index"], self.tracked)
        self.tracked = {request["obj_id"]: BOX}
        return _response(request["frame_index"], self.tracked)

    def handle_stream_request(self, request):
        self.requests.append(request)
        for frame in range(FRAMES):
            yield _response(frame, {
                key: mask for key, mask in self.tracked.items()
                if key != 91 or key in self.confirmed or frame >= 2
            })


class _ConfirmingPredictor(_HidingPredictor):
    def __init__(self):
        super().__init__()
        self.confirm_calls = []

    def confirm_objects(self, session_id, sam_ids, missing_ok=False):
        self.confirm_calls.append((session_id, list(sam_ids)))
        self.requests.append({"type": "confirm", "obj_ids": list(sam_ids)})
        self.confirmed |= set(sam_ids)
        return True

    def confirmation_state(self, session_id, sam_ids):
        return {i: {"status": "confirmed" if i in self.confirmed else "unconfirmed",
                    "consecutive_det_num": 3 if i in self.confirmed else 1} for i in sam_ids}


def _switch(monkeypatch, on):
    monkeypatch.setenv(sam3_engine.CONFIRM_CHOSEN_ENV, "1" if on else "0")


def _propagate(tmp_path, predictor, prompts, name="out"):
    return sam3_engine._propagate_masks(
        predictor=predictor, video_path=tmp_path / "v.mp4",
        prompts=[RegionPrompt.model_validate(item) for item in prompts], frame_count=FRAMES,
        target_directories=sam3_engine._prepare_output_directories(tmp_path / name),
        checkpoint_sha256="a" * 64, check_lease=lambda: None, mixed_spatial=True,
        candidate_masks=REFERENCES,
    )


def _area(root, candidate, frame):
    with Image.open(root / "instances" / candidate / f"{frame:06d}.png") as image:
        return int((np.asarray(image) > 0).sum())


def _files(root):
    return {path.relative_to(root).as_posix(): path.read_bytes()
            for path in sorted(root.rglob("*.png"))}


# --------------------------------------------------------------------------- the switch


@pytest.mark.parametrize(("value", "on"), [(None, True), ("1", True), ("true", True), ("on", True),
                                           ("0", False), ("false", False), ("", False), ("off", False)])
def test_switch_is_on_by_default_and_read_like_the_other_engine_switches(monkeypatch, value, on):
    if value is None:
        monkeypatch.delenv(sam3_engine.CONFIRM_CHOSEN_ENV, raising=False)
    else:
        monkeypatch.setenv(sam3_engine.CONFIRM_CHOSEN_ENV, value)
    assert sam3_engine.confirm_chosen() is on
    assert sam3_engine.chosen_confirmation_policy() == ("chosen-confirm-v1" if on else "off")


# --------------------------------------------------------------------------- the session


def test_chosen_members_are_confirmed_before_propagation_and_kept_from_the_prompt_frame(tmp_path, monkeypatch):
    _switch(monkeypatch, True)
    predictor = _ConfirmingPredictor()
    provenance = _propagate(tmp_path, predictor, [CHOSEN])
    # after re-identification, and again right before the one propagation
    assert predictor.confirm_calls == [("s1", [70, 91]), ("s1", [70, 91])]
    kinds = [r["type"] for r in predictor.requests]
    assert kinds.index("propagate_in_video") > max(i for i, r in enumerate(predictor.requests) if r.get("text"))
    assert kinds.index("confirm") > max(i for i, r in enumerate(predictor.requests) if r.get("text"))
    assert [_area(tmp_path / "out", "2-91", f) for f in range(FRAMES)] == [8, 8, 8]
    assert provenance["chosen_confirmation"] == {"policy": "chosen-confirm-v1", "objects": [{
        "object_id": 2, "frame_index": 0, "confirmed": True, "confirmed_members": 2, "members": [
            {"candidate_id": "2-0", "sam_object_id": 70, "status_before_final": "confirmed",
             "consecutive_det_num": 3, "reference": None, "reference_area": 8, "prompt_frame_area": 8,
             "prompt_frame_covered": 8},
            {"candidate_id": "2-1", "sam_object_id": 91, "status_before_final": "confirmed",
             "consecutive_det_num": 3, "reference": None, "reference_area": 8, "prompt_frame_area": 8,
             "prompt_frame_covered": 8}]}]}
    assert chosen_missing_signals(provenance) == []


class _AbsorbingPredictor(_HidingPredictor):
    """Track 70 holds the whole frame (as a member a hint refined holds its
    siblings' pixels); 91 is still left out before frame 2."""

    def handle_stream_request(self, request):
        self.requests.append(request)
        for frame in range(FRAMES):
            shown = {70: np.ones((H, W), dtype=bool)}
            if frame >= 2:
                shown[91] = RIGHT
            yield _response(frame, shown)


def test_the_record_says_how_much_of_each_chosen_place_the_result_holds(tmp_path, monkeypatch):
    _switch(monkeypatch, False)
    # 91 is empty on the prompt frame and nothing else is where it was chosen
    hidden = _propagate(tmp_path, _HidingPredictor(), [CHOSEN], "hidden")
    members = hidden["chosen_confirmation"]["objects"][0]["members"]
    assert [(m["prompt_frame_area"], m["prompt_frame_covered"]) for m in members] == [(8, 8), (0, 0)]
    assert [s["candidate_ids"] for s in chosen_missing_signals(hidden)] == [["2-91"]]
    # 91 is empty there too, but its place is inside the object's result: nothing is missing
    absorbed = _propagate(tmp_path, _AbsorbingPredictor(), [CHOSEN], "absorbed")
    members = absorbed["chosen_confirmation"]["objects"][0]["members"]
    assert [(m["prompt_frame_area"], m["prompt_frame_covered"]) for m in members] == [(16, 8), (0, 8)]
    assert chosen_missing_signals(absorbed) == []


def test_switch_off_is_the_engine_without_confirmation_bit_for_bit(tmp_path, monkeypatch):
    # The switch on, with a predictor that has no confirmation step.
    _switch(monkeypatch, True)
    earlier = _propagate(tmp_path, _HidingPredictor(), [CHOSEN], "earlier")
    _switch(monkeypatch, False)
    predictor = _ConfirmingPredictor()
    off = _propagate(tmp_path, predictor, [CHOSEN], "off")
    assert predictor.confirm_calls == []
    assert _files(tmp_path / "off") == _files(tmp_path / "earlier")
    assert [_area(tmp_path / "off", "2-91", f) for f in range(FRAMES)] == [0, 0, 8]
    assert {k: v for k, v in off.items() if k != "chosen_confirmation"} == {
        k: v for k, v in earlier.items() if k != "chosen_confirmation"}
    assert off["chosen_confirmation"]["policy"] == "off"
    assert off["chosen_confirmation"]["objects"][0]["confirmed"] is False
    assert off["chosen_confirmation"]["objects"][0]["members"][1]["prompt_frame_area"] == 0
    assert off["chosen_confirmation"]["objects"][0]["members"][1]["status_before_final"] is None


def test_objects_without_chosen_candidates_are_not_confirmed(tmp_path, monkeypatch):
    _switch(monkeypatch, True)
    predictor = _ConfirmingPredictor()
    text_only = {**CHOSEN, "selected_candidates": [], "object_id": 4}
    provenance = _propagate(tmp_path, predictor, [POINTS, text_only])
    assert predictor.confirm_calls == []
    assert provenance["chosen_confirmation"] == {"policy": "chosen-confirm-v1", "objects": []}


def test_only_the_chosen_members_are_confirmed(tmp_path, monkeypatch):
    # One of two grounded tracks chosen: the other track keeps upstream's rule.
    _switch(monkeypatch, True)
    predictor = _ConfirmingPredictor()
    one = {**CHOSEN, "selected_candidates": CHOSEN["selected_candidates"][:1]}
    _propagate(tmp_path, predictor, [one])
    assert predictor.confirm_calls == [("s1", [70]), ("s1", [70])]


def test_a_broken_confirmation_contract_fails_the_job_and_closes_the_session(tmp_path, monkeypatch):
    _switch(monkeypatch, True)

    class Broken(_HidingPredictor):
        def confirm_objects(self, session_id, sam_ids):
            raise sam3_engine.Sam3UnavailableError("SAM masklet confirmation contract changed")

    predictor = Broken()
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="confirmation contract"):
        _propagate(tmp_path, predictor, [CHOSEN])
    assert predictor.closed == ["s1"]


def test_a_candidate_fallback_has_no_members_to_confirm(tmp_path, monkeypatch):
    _switch(monkeypatch, True)
    predictor = _ConfirmingPredictor()
    missing = {**CHOSEN, "selected_candidates": [{"sample_id": SAMPLE, "candidate_id": "2-9"}]}
    provenance = sam3_engine._propagate_masks(
        predictor=predictor, video_path=tmp_path / "v.mp4", prompts=[RegionPrompt.model_validate(missing)],
        frame_count=FRAMES, target_directories=sam3_engine._prepare_output_directories(tmp_path / "out"),
        checkpoint_sha256="a" * 64, check_lease=lambda: None, mixed_spatial=True,
        candidate_masks={(SAMPLE, "2-9"): BOX},  # matches no grounded track
    )
    assert provenance["candidate_fallbacks"][0]["reason"] == "candidate_not_reidentified"
    assert predictor.confirm_calls == [] and provenance["chosen_confirmation"]["objects"] == []


# ------------------------------------------------- member hints (keyframe refinements)


class _UpstreamLikePredictor:
    """Plays the pinned upstream's propagation kinds (sam3_multiplex_tracking.py
    _parse_action_history_for_propagation 2539-2598) in small:

    - a text prompt clears the history; tracks 70 (LEFT) and 91 (RIGHT) start
      UNCONFIRMED;
    - a FULL propagation (history empty) hides a track UNCONFIRMED at that time
      on frames 0-1 (91 is matched from frame 2 on, as upstream's 3 consecutive
      matches) and caches only what it shows; it snapshots the hidden set;
    - a refine (points on an existing id) sets that track UNCONFIRMED again
      (add_sam2_new_points 2885-2894) and makes the next propagation PARTIAL:
      the refined ids are propagated (never hidden by confirmation), every other
      id is served from the cache (_build_sam2_output);
    - `remove_in_prime` drops a track during the first full propagation
      (hotstart removal); `ignore_confirm_after_refine` breaks the write.
    """

    def __init__(self, *, remove_in_prime=(), ignore_confirm_after_refine=False, confirms=True):
        self.requests, self.closed, self.snapshots = [], [], []
        self.remove_in_prime = set(remove_in_prime)
        self.ignore_confirm_after_refine = ignore_confirm_after_refine
        if not confirms:
            self.confirm_objects = None

    def handle_request(self, request):
        self.requests.append(request)
        if request["type"] == "start_session":
            self.status, self.tracked, self.cache, self.history = {}, {}, {}, []
            return {"session_id": "s1"}
        if request["type"] == "close_session":
            self.closed.append(request["session_id"])
            return {"is_success": True}
        if request.get("text"):
            self.history = []
            self.tracked = {70: LEFT, 91: RIGHT}
            self.status = {70: 1, 91: 1}
            return _response(request["frame_index"], self.tracked)
        sam_id = request["obj_id"]
        self.status[sam_id] = 1
        self.history.append(("refine", sam_id))
        return _response(request["frame_index"], {sam_id: self.tracked[sam_id]})

    def handle_stream_request(self, request):
        self.requests.append(request)
        refined = set()
        for kind, value in reversed(self.history):
            if kind == "propagation":
                break
            refined.add(value)
        if not self.history:
            self.history.append(("propagation", "full"))
            hidden = {i for i, status in self.status.items() if status != 2}
            self.snapshots.append(sorted(hidden))
            for gone in self.remove_in_prime:
                self.tracked.pop(gone, None)
                self.status.pop(gone, None)
            for frame in range(FRAMES):
                shown = {i: m for i, m in self.tracked.items() if i not in hidden or i == 70 or frame >= 2}
                self.cache[frame] = set(shown)
                yield _response(frame, shown)
            for i in self.status:  # matched on 3 consecutive frames by now
                self.status[i] = 2
            return
        self.history.append(("propagation", "partial" if refined else "fetch"))
        for frame in range(FRAMES):
            shown = {i: self.tracked[i] for i in (self.cache.get(frame, set()) | refined) if i in self.tracked}
            self.cache[frame] = set(shown)
            yield _response(frame, shown)

    def confirm_objects(self, session_id, sam_ids, missing_ok=False):
        self.requests.append({"type": "confirm", "obj_ids": list(sam_ids)})
        for i in sam_ids:
            if i not in self.status:
                if missing_ok:
                    continue
                raise sam3_engine.Sam3UnavailableError(f"chosen track {i} is not tracked once")
            if self.ignore_confirm_after_refine and any(k == "refine" for k, _ in self.history):
                continue
            self.status[i] = 2
        return True

    def confirmation_state(self, session_id, sam_ids):
        return {i: {"status": {1: "unconfirmed", 2: "confirmed"}[self.status[i]],
                    "consecutive_det_num": 3} if i in self.status
                else {"status": "removed", "consecutive_det_num": None} for i in sam_ids}


def _hint(candidate, frame=0, x=0.9):
    return {"object_id": 2, "frame_index": frame, "target": "protect", "member_candidate_id": candidate,
            "points": [{"x": x, "y": 0.5, "label": 1}]}


def _kinds(predictor):
    return [(r["type"], r.get("obj_id") if r.get("points") else r.get("obj_ids")) for r in predictor.requests
            if r["type"] in ("add_prompt", "confirm", "propagate_in_video")]


# The first row itself carries a point on member 2-0 (_add_initial_prompt primes
# and refines inside): unrefined 91 comes from the prime's cache.
FIRST_ROW_HINT = {**CHOSEN, "member_candidate_id": "2-0", "points": [{"x": 0.1, "y": 0.5, "label": 1}]}


@pytest.mark.parametrize(("prompts", "refined"), [
    ([FIRST_ROW_HINT], {70}),  # hint on the first row
    ([CHOSEN, _hint("2-1")], {91}),  # a hint row on the prompt frame
    ([CHOSEN, _hint("2-0"), _hint("2-1"), _hint("2-1", frame=1, x=0.8)], {70, 91}),  # several keyframes
    ([FIRST_ROW_HINT, _hint("2-1", frame=2)], {70, 91}),
])
def test_members_with_and_without_hints_are_kept_from_the_prompt_frame(tmp_path, monkeypatch, prompts, refined):
    _switch(monkeypatch, True)
    predictor = _UpstreamLikePredictor()
    provenance = _propagate(tmp_path, predictor, prompts)
    # Nothing was hidden when the cache was filled (the prime saw both CONFIRMED).
    assert predictor.snapshots == [[]]
    assert [_area(tmp_path / "out", "2-91", f) for f in range(FRAMES)] == [8, 8, 8]
    assert [_area(tmp_path / "out", "2-70", f) for f in range(FRAMES)] == [8, 8, 8]
    kinds = _kinds(predictor)
    first_stream = next(i for i, k in enumerate(kinds) if k[0] == "propagate_in_video")
    last_refine = max(i for i, k in enumerate(kinds) if k[0] == "add_prompt" and k[1] in refined)
    confirms = [i for i, k in enumerate(kinds) if k[0] == "confirm"]
    assert confirms[0] < first_stream  # before anything fills the cache
    assert last_refine < confirms[-1] == len(kinds) - 2  # after the last refinement, right before the final stream
    record = provenance["chosen_confirmation"]["objects"][0]
    assert record["confirmed"] is True and record["confirmed_members"] == 2
    assert [m["status_before_final"] for m in record["members"]] == ["confirmed", "confirmed"]
    assert chosen_missing_signals(provenance) == []


def test_without_the_early_confirmation_the_first_row_hint_hides_the_sibling(tmp_path, monkeypatch):
    """Confirming only after _add_initial_prompt, i.e. after its prime, is too
    late: the unrefined sibling stays hidden although it is confirmed. Played
    here by confirming only right before the final stream."""
    _switch(monkeypatch, False)
    predictor = _UpstreamLikePredictor()
    _propagate(tmp_path, predictor, [FIRST_ROW_HINT])
    assert predictor.snapshots == [[70, 91]]
    assert [_area(tmp_path / "out", "2-91", f) for f in range(FRAMES)] == [0, 0, 8]
    # confirming after the prime cannot bring it back: the final pass is partial
    predictor.confirm_objects("s1", [91])
    assert [len(r["outputs"]["out_obj_ids"]) for r in predictor.handle_stream_request({})][:2] == [1, 1]


def test_switch_off_with_hints_is_the_engine_without_confirmation_bit_for_bit(tmp_path, monkeypatch):
    prompts = [FIRST_ROW_HINT, _hint("2-1", frame=1)]
    _switch(monkeypatch, True)
    _propagate(tmp_path, _UpstreamLikePredictor(confirms=False), prompts, "earlier")
    _switch(monkeypatch, False)
    predictor = _UpstreamLikePredictor()
    off = _propagate(tmp_path, predictor, prompts, "off")
    assert not [k for k in _kinds(predictor) if k[0] == "confirm"]
    assert _files(tmp_path / "off") == _files(tmp_path / "earlier")
    assert off["chosen_confirmation"]["objects"][0]["confirmed"] is False


def test_a_member_upstream_removed_and_left_empty_is_recorded_and_signalled_not_failed(tmp_path, monkeypatch):
    # The signal's reason is the empty place on the prompt frame (this fake never
    # outputs the removed track), not the status "removed".
    _switch(monkeypatch, True)
    predictor = _UpstreamLikePredictor(remove_in_prime={91})
    provenance = _propagate(tmp_path, predictor, [CHOSEN, _hint("2-0")])
    record = provenance["chosen_confirmation"]["objects"][0]
    assert [m["status_before_final"] for m in record["members"]] == ["confirmed", "removed"]
    assert record["confirmed"] is False and record["confirmed_members"] == 1
    assert chosen_missing_signals(provenance) == [
        {"frame_index": 0, "reason": "chosen_missing_at_prompt", "object_id": 2, "candidate_ids": ["2-91"]}]


def test_a_member_not_confirmed_before_the_final_stream_fails_loud(tmp_path, monkeypatch):
    _switch(monkeypatch, True)
    predictor = _UpstreamLikePredictor(ignore_confirm_after_refine=True)
    with pytest.raises(sam3_engine.Sam3UnavailableError, match=r"\[91\] are not CONFIRMED"):
        _propagate(tmp_path, predictor, [CHOSEN, _hint("2-1")])
    assert predictor.closed == ["s1"]


def test_the_record_names_the_reference_picture(tmp_path):
    sample = tmp_path / "segmentation-samples" / SAMPLE
    sample.mkdir(parents=True)
    (sample / "grounding-2-0.png").write_bytes(b"")
    prompt = RegionPrompt.model_validate(CHOSEN)
    assert sam3_engine._candidate_mask_sources(SimpleNamespace(jobs_root=tmp_path), [prompt]) == {
        (SAMPLE, "2-0"): f"segmentation-samples/{SAMPLE}/grounding-2-0.png",
        (SAMPLE, "2-1"): f"segmentation-samples/{SAMPLE}/candidate-2-1.png",
    }


# --------------------------------------------------------------------------- the adapter


@pytest.fixture
def upstream(monkeypatch):
    """`sam3.model.sam3_video_base.MaskletConfirmationStatus` as at the pinned commit."""
    status = enum.Enum("MaskletConfirmationStatus", {"UNCONFIRMED": 1, "CONFIRMED": 2})
    module = ModuleType("sam3.model.sam3_video_base")
    module.MaskletConfirmationStatus = status
    for name in ("sam3", "sam3.model"):
        monkeypatch.setitem(sys.modules, name, sys.modules.get(name) or ModuleType(name))
    monkeypatch.setitem(sys.modules, "sam3.model.sam3_video_base", module)
    return status


def _state(ids, status, count):
    return {"state": {"tracker_metadata": {
        "obj_ids_all_gpu": np.array(ids, dtype=np.int64),
        "rank0_metadata": {"masklet_confirmation": {
            "status": np.array(status, dtype=np.int64),
            "consecutive_det_num": np.array(count, dtype=np.int64)}}}}}


def _adapter(state, enable=True):
    model = SimpleNamespace(masklet_confirmation_enable=enable, masklet_confirmation_consecutive_det_thresh=3)
    predictor = SimpleNamespace(model=model, _all_inference_states={"s": state})
    return sam3_engine._MultiplexCompatibilityAdapter(predictor)


def test_adapter_confirms_the_members_and_leaves_other_tracks(upstream):
    state = _state([5, 2, 3, 7], [1, 1, 1, 1], [1, 0, 0, 0])
    assert _adapter(state).confirm_objects("s", [2, 3]) is True
    table = state["state"]["tracker_metadata"]["rank0_metadata"]["masklet_confirmation"]
    assert table["status"].tolist() == [1, 2, 2, 1]
    assert table["consecutive_det_num"].tolist() == [1, 3, 3, 0]


def test_adapter_refuses_a_member_missing_from_the_state(upstream):
    state = _state([5, 2], [1, 1], [0, 0])
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="track 3"):
        _adapter(state).confirm_objects("s", [2, 3])
    table = state["state"]["tracker_metadata"]["rank0_metadata"]["masklet_confirmation"]
    assert table["status"].tolist() == [1, 1]  # nothing half-applied


@pytest.mark.parametrize("broken", ["no_table", "lists", "fewer_ids", "counts"])
def test_adapter_refuses_a_state_not_shaped_as_at_the_pinned_commit(upstream, broken):
    state = _state([5, 2], [1, 1], [0, 0])
    meta = state["state"]["tracker_metadata"]
    if broken == "no_table":
        del meta["rank0_metadata"]["masklet_confirmation"]
    elif broken == "lists":
        meta["rank0_metadata"]["masklet_confirmation"]["status"] = [1, 1]
    elif broken == "fewer_ids":
        meta["obj_ids_all_gpu"] = np.array([2])
    else:
        meta["rank0_metadata"]["masklet_confirmation"]["consecutive_det_num"] = np.array([0, 0, 0])
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="contract changed"):
        _adapter(state).confirm_objects("s", [2])


def test_adapter_knows_a_track_added_again_without_an_entry(upstream):
    """Upstream's hotstart removed track 9, a refinement added it again: it is
    appended to the tracked ids, the arrays keep their length
    (add_sam2_new_points, new-object branch; 2885-2894 writes only
    `if obj_idx < len(status)`)."""
    state = _state([5, 2, 9], [1, 1], [1, 0])
    adapter = _adapter(state)
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="track 9"):
        adapter.confirm_objects("s", [2, 9])
    table = state["state"]["tracker_metadata"]["rank0_metadata"]["masklet_confirmation"]
    assert table["status"].tolist() == [1, 1]  # nothing half-applied
    assert adapter.confirm_objects("s", [2, 9], missing_ok=True) is True
    assert table["status"].tolist() == [1, 2] and table["consecutive_det_num"].tolist() == [1, 3]
    assert adapter.confirmation_state("s", [2, 3, 5, 9]) == {
        2: {"status": "confirmed", "consecutive_det_num": 3},
        3: {"status": "removed", "consecutive_det_num": None},
        5: {"status": "unconfirmed", "consecutive_det_num": 1},
        9: {"status": "readded", "consecutive_det_num": None},
    }
    # the same id with an entry and appended again is no state of the pinned commit
    twice = _adapter(_state([5, 2, 2], [1, 1], [0, 0]))
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="track 2"):
        twice.confirm_objects("s", [2], missing_ok=True)
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="tracked twice"):
        twice.confirmation_state("s", [2])


def test_adapter_skips_a_removed_track_only_when_asked_and_reads_the_table_back(upstream):
    state = _state([5, 2], [1, 1], [1, 0])
    adapter = _adapter(state)
    assert adapter.confirm_objects("s", [2, 3], missing_ok=True) is True
    assert adapter.confirmation_state("s", [2, 3, 5]) == {
        2: {"status": "confirmed", "consecutive_det_num": 3},
        3: {"status": "removed", "consecutive_det_num": None},
        5: {"status": "unconfirmed", "consecutive_det_num": 1},
    }


class _TablePredictor:
    """Keeps upstream's own table (`obj_ids_all_gpu` and the masklet_confirmation
    arrays) and is read through the REAL adapter methods. A full propagation
    hides what is UNCONFIRMED when it starts, drops `remove_in_prime` (hotstart
    removal: the arrays are rebuilt by id for the tracks left) and caches what
    it shows; a point prompt on a tracked id is a refine (status 1 again), on an
    id no longer tracked the new-object branch (the id is appended, the arrays
    are not extended); the propagation after either is partial."""

    _confirmation_table = sam3_engine._MultiplexCompatibilityAdapter._confirmation_table
    confirm_objects = sam3_engine._MultiplexCompatibilityAdapter.confirm_objects
    confirmation_state = sam3_engine._MultiplexCompatibilityAdapter.confirmation_state

    def __init__(self, remove_in_prime=()):
        self.remove_in_prime = set(remove_in_prime)
        self.model = SimpleNamespace(masklet_confirmation_enable=True, masklet_confirmation_consecutive_det_thresh=3)
        self.predictor = self
        self.requests, self.closed, self.kinds = [], [], []

    def _meta(self):
        return self._all_inference_states["s1"]["state"]["tracker_metadata"]

    def handle_request(self, request):
        self.requests.append(request)
        if request["type"] == "start_session":
            self._all_inference_states = {"s1": {"state": {"tracker_metadata": {}}}}
            self.tracked, self.cache, self.history = {}, {}, []
            return {"session_id": "s1"}
        if request["type"] == "close_session":
            self.closed.append(request["session_id"])
            return {"is_success": True}
        meta = self._meta()
        if request.get("text"):
            self.history = []
            self.tracked = {70: LEFT, 91: RIGHT}
            meta.clear()
            meta.update(_state([70, 91], [1, 1], [0, 0])["state"]["tracker_metadata"])
            return _response(request["frame_index"], self.tracked)
        sam_id = request["obj_id"]
        ids, table = meta["obj_ids_all_gpu"], meta["rank0_metadata"]["masklet_confirmation"]
        found = np.where(ids == sam_id)[0]
        if found.size == 0:
            meta["obj_ids_all_gpu"] = np.concatenate([ids, np.array([sam_id], dtype=np.int64)])
            self.tracked[sam_id] = LEFT if sam_id == 70 else RIGHT
            self.history.append(("add", sam_id))
        else:
            self.history.append(("refine", sam_id))
            if found[0] < len(table["status"]):
                table["status"][found[0]] = 1
                table["consecutive_det_num"][found[0]] = 3
        return _response(request["frame_index"], {sam_id: self.tracked[sam_id]})

    def handle_stream_request(self, request):
        self.requests.append(request)
        meta = self._meta()
        changed = set()
        for kind, value in reversed(self.history):
            if kind == "propagation":
                break
            changed.add(value)
        if not self.history:
            self.history.append(("propagation", "full"))
            self.kinds.append("full")
            ids, table = meta["obj_ids_all_gpu"], meta["rank0_metadata"]["masklet_confirmation"]
            hidden = {int(i) for i, value in zip(ids, table["status"], strict=True) if value != 2}
            keep = [k for k, i in enumerate(ids) if int(i) not in self.remove_in_prime]
            meta["obj_ids_all_gpu"] = ids[keep]
            table["status"] = np.full(len(keep), 2, dtype=np.int64)
            table["consecutive_det_num"] = np.full(len(keep), 3, dtype=np.int64)
            for gone in self.remove_in_prime:
                self.tracked.pop(gone, None)
            for frame in range(FRAMES):
                shown = {i: m for i, m in self.tracked.items() if i not in hidden or frame >= 2}
                self.cache[frame] = set(shown)
                yield _response(frame, shown)
            return
        self.history.append(("propagation", "partial"))
        self.kinds.append("partial")
        for frame in range(FRAMES):
            shown = {i: self.tracked[i] for i in (self.cache.get(frame, set()) | changed) if i in self.tracked}
            self.cache[frame] = set(shown)
            yield _response(frame, shown)


ONE_CHOSEN = {**CHOSEN, "selected_candidates": CHOSEN["selected_candidates"][:1]}


@pytest.mark.parametrize(("prompts", "removed", "statuses", "missing", "kinds"), [
    # the member's own hint row adds it again: partial pass, no confirmation rule
    ([CHOSEN, _hint("2-1")], {91}, ["confirmed", "readded"], [], ["full", "partial"]),
    ([CHOSEN, _hint("2-0"), _hint("2-1"), _hint("2-1", frame=1, x=0.8)], {91}, ["confirmed", "readded"], [],
     ["full", "partial"]),
    ([CHOSEN, _hint("2-0"), _hint("2-1")], {70, 91}, ["readded", "readded"], [], ["full", "partial"]),
    # added again, then refined once more on a later keyframe (no entry: upstream writes nothing)
    ([CHOSEN, _hint("2-1"), _hint("2-1", frame=2, x=0.7)], {91}, ["confirmed", "readded"], [], ["full", "partial"]),
    # the FIRST row's own points add it again (the prime inside _add_initial_prompt removed it)
    ([FIRST_ROW_HINT], {70}, ["readded", "confirmed"], [], ["full", "partial"]),
    ([FIRST_ROW_HINT, _hint("2-0", frame=1, x=0.2)], {70}, ["readded", "confirmed"], [], ["full", "partial", "partial"]),
    # a hint row without member_candidate_id on a one-candidate object (_selected_member's default)
    ([ONE_CHOSEN, {"object_id": 2, "frame_index": 1, "target": "protect", "points": [{"x": 0.1, "y": 0.5, "label": 1}]}],
     {70}, ["readded"], [], ["full", "partial"]),
    # removed and not hinted: gone, as with the switch off
    ([CHOSEN, _hint("2-0")], {91}, ["confirmed", "removed"], ["2-91"], ["full", "partial"]),
    ([CHOSEN, _hint("2-1")], set(), ["confirmed", "confirmed"], [], ["full", "partial"]),
])
def test_a_member_removed_by_upstream_and_added_again_by_its_hint_does_not_fail(
    upstream, tmp_path, monkeypatch, prompts, removed, statuses, missing, kinds,
):
    """Read through the real adapter against upstream's own table shape: the
    run that works with the switch off works with it on too, with the same
    masks, and the record says what the table said."""
    _switch(monkeypatch, False)
    off = _TablePredictor(remove_in_prime=removed)
    _propagate(tmp_path, off, prompts, "off")
    _switch(monkeypatch, True)
    predictor = _TablePredictor(remove_in_prime=removed)
    provenance = _propagate(tmp_path, predictor, prompts)
    assert predictor.kinds == off.kinds == kinds
    record = provenance["chosen_confirmation"]["objects"][0]
    assert [m["status_before_final"] for m in record["members"]] == statuses
    assert record["confirmed"] is (set(statuses) == {"confirmed"})
    assert record["confirmed_members"] == statuses.count("confirmed")
    assert [s["candidate_ids"] for s in chosen_missing_signals(provenance)] == ([missing] if missing else [])
    if removed:
        # nothing is hidden by confirmation with the switch on; what differs from
        # the switch off is only the frames the confirmation rule hides
        on_files, off_files = _files(tmp_path / "out"), _files(tmp_path / "off")
        assert on_files.keys() == off_files.keys()
    for member, status in zip((70, 91), statuses, strict=False):  # one-candidate case: 70 only
        if status == "removed":  # never output: the signal's reason
            assert not (tmp_path / "out" / "instances" / f"2-{member}").exists()
        else:
            assert [_area(tmp_path / "out", f"2-{member}", f) for f in range(FRAMES)] == [8, 8, 8]


class _CountingTablePredictor(_TablePredictor):
    def __init__(self, **options):
        super().__init__(**options)
        self.table_reads = 0

    def _confirmation_table(self, session_id):
        self.table_reads += 1
        return _TablePredictor._confirmation_table(self, session_id)


@pytest.mark.parametrize("prompts", [[FIRST_ROW_HINT], [CHOSEN, _hint("2-1")], [CHOSEN]])
def test_switch_off_never_reads_the_confirmation_table(upstream, tmp_path, monkeypatch, prompts):
    _switch(monkeypatch, False)
    predictor = _CountingTablePredictor(remove_in_prime={91})
    provenance = _propagate(tmp_path, predictor, prompts)
    assert predictor.table_reads == 0
    assert provenance["chosen_confirmation"]["policy"] == "off"
    members = provenance["chosen_confirmation"]["objects"][0]["members"]
    assert all(member["status_before_final"] is None for member in members)


@pytest.mark.parametrize("premise", [{"use_stateless_refinement": True}, {"world_size": 2}])
def test_adapter_refuses_a_model_whose_ids_may_not_follow_the_arrays(upstream, premise):
    """The prefix rule (first len(status) ids = the arrays' ids) holds for one
    process and refinement that does not remove the object first."""
    adapter = _adapter(_state([5, 2], [1, 1], [0, 0]))
    assert adapter.confirm_objects("s", [2]) is True
    for name, value in premise.items():
        setattr(adapter.predictor.model, name, value)
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="contract changed"):
        adapter.confirm_objects("s", [2])
    with pytest.raises(sam3_engine.Sam3UnavailableError, match="contract changed"):
        adapter.confirmation_state("s", [2])


def test_a_track_added_again_that_the_engine_did_not_refine_fails_loud(upstream, tmp_path, monkeypatch):
    """Only a member the session refined itself may stand without an entry."""
    _switch(monkeypatch, True)

    class _Strange(_TablePredictor):
        def handle_stream_request(self, request):
            first = not self.history
            yield from super().handle_stream_request(request)
            if first:  # after the prime: 91 has no entry though nothing refined it
                meta = self._meta()
                keep = meta["obj_ids_all_gpu"] != 91
                table = meta["rank0_metadata"]["masklet_confirmation"]
                table["status"], table["consecutive_det_num"] = table["status"][keep], table["consecutive_det_num"][keep]
                meta["obj_ids_all_gpu"] = np.concatenate([meta["obj_ids_all_gpu"][keep], np.array([91])])

    predictor = _Strange()
    with pytest.raises(sam3_engine.Sam3UnavailableError, match=r"\[91\] are not CONFIRMED"):
        _propagate(tmp_path, predictor, [CHOSEN, _hint("2-0")])
    assert predictor.closed == ["s1"]


def test_adapter_changes_nothing_when_upstream_confirmation_is_off(upstream):
    state = _state([5, 2], [1, 1], [0, 0])
    assert _adapter(state, enable=False).confirm_objects("s", [2]) is False
    assert state["state"]["tracker_metadata"]["rank0_metadata"]["masklet_confirmation"]["status"].tolist() == [1, 1]


# --------------------------------------------------------------------------- which objects


def _payload(*items):
    return [dict(item) for item in items]


@pytest.mark.parametrize(("items", "expected"), [
    ([CHOSEN], True),
    ([CHOSEN, {**POINTS, "object_id": 2}], True),  # a later hint does not change the start
    ([{**CHOSEN, "selected_candidates": []}], False),
    ([POINTS], False),
    ([{**CHOSEN, "anchor_sha256": "d" * 64}], False),  # a confirmed mask (or a start mask) replaces them
    ([{**CHOSEN, "tracking": "fixed", "box": [0, 0, 0.5, 0.5]}], False),
    ([{"object_id": 2, "frame_index": 0, "target": "protect", "source": "robot_body"}], False),
])
def test_confirms_chosen_follows_the_sessions_own_start(items, expected):
    assert sam3_engine.confirms_chosen(items) is expected
    if not any(item.get("source") for item in items):  # a robot prompt needs its calibration to validate
        assert sam3_engine.confirms_chosen([RegionPrompt.model_validate(i) for i in items]) is expected


# --------------------------------------------------------------------------- track cache keys


def _keys(monkeypatch, on, prompts):
    _switch(monkeypatch, on)
    settings = SimpleNamespace(sam3_checkpoint_sha256="a" * 64)
    return {e[0]: e[2] for e in object_cache.object_keys(settings, {"d": 1}, prompts)}


def _earlier_key(items):
    """The key formula without confirmation (object_cache.object_keys, SAM objects)."""
    return canonical_hash({
        "policy": object_cache.POLICY, "d": 1, "checkpoint_sha256": "a" * 64,
        "upstream_commit": sam3_engine.SAM3_UPSTREAM_COMMIT,
        "detection_batch_frames": sam3_engine.DETECTION_BATCH_FRAMES, "prompts": items,
    })


def test_switch_off_keeps_every_track_cache_key(monkeypatch):
    prompts = _payload(CHOSEN, POINTS)
    off = _keys(monkeypatch, False, prompts)
    assert off == {2: _earlier_key([prompts[0]]), 3: _earlier_key([prompts[1]])}


def test_switch_on_changes_only_the_keys_of_objects_with_chosen_candidates(monkeypatch):
    prompts = _payload(CHOSEN, POINTS, {**CHOSEN, "object_id": 5, "anchor_sha256": "d" * 64})
    off, on = _keys(monkeypatch, False, prompts), _keys(monkeypatch, True, prompts)
    assert on[2] != off[2]
    assert on[3] == off[3] and on[5] == off[5]


class _Engine:
    """propagate_objects' engine around _propagate_masks with the hiding predictor."""

    def __init__(self):
        self.runs = []

    def propagate(self, *, video_path, prompts, frame_count, output_dir, check_lease, **_):
        parsed = [RegionPrompt.model_validate(item) for item in prompts]
        self.runs.append(sorted({p.object_id for p in parsed}))
        return sam3_engine._propagate_masks(
            predictor=_ConfirmingPredictor(), video_path=video_path, prompts=parsed, frame_count=frame_count,
            target_directories=sam3_engine._prepare_output_directories(output_dir),
            checkpoint_sha256="a" * 64, check_lease=check_lease, mixed_spatial=True,
            candidate_masks=REFERENCES,
        )


def _apply(tmp_path, monkeypatch, engine, on, name):
    _switch(monkeypatch, on)
    settings = SimpleNamespace(cache_root=tmp_path / "cache", sam3_checkpoint_sha256="a" * 64)
    out = tmp_path / name
    out.mkdir()
    provenance = object_cache.propagate_objects(
        settings, engine, identity={"d": 1}, video_path=tmp_path / "v.mp4",
        prompts=_payload(CHOSEN, POINTS), frame_count=FRAMES, output_dir=out, check_lease=lambda: None)
    return out, provenance


def test_a_track_made_without_confirmation_is_not_reused_for_a_chosen_object(tmp_path, monkeypatch):
    engine = _Engine()
    before, first = _apply(tmp_path, monkeypatch, engine, False, "switched-off")
    assert engine.runs == [[2], [3]]
    assert _area(before, "2-91", 0) == 0 and chosen_missing_signals(first)
    # Switched on: only the chosen object is tracked again, the other is reused.
    after, second = _apply(tmp_path, monkeypatch, engine, True, "switched-on")
    assert engine.runs[2:] == [[2]]
    assert second["object_cache"]["reused"] == [3] and second["object_cache"]["tracked"] == [2]
    assert _area(after, "2-91", 0) == 8 and chosen_missing_signals(second) == []
    assert second["chosen_confirmation"]["policy"] == "chosen-confirm-v1"
    # The same apply again reuses the new track; switching off reuses the first one.
    _apply(tmp_path, monkeypatch, engine, True, "again")
    _, off = _apply(tmp_path, monkeypatch, engine, False, "off-again")
    assert engine.runs[3:] == []
    assert off["chosen_confirmation"]["policy"] == "off"
    assert off["chosen_confirmation"]["objects"][0]["confirmed"] is False


def test_assembled_record_has_one_entry_per_chosen_object(tmp_path, monkeypatch):
    _, provenance = _apply(tmp_path, monkeypatch, _Engine(), True, "out")
    assert [item["object_id"] for item in provenance["chosen_confirmation"]["objects"]] == [2]


# --------------------------------------------------------------------------- re-render


def _parsed(*prompts):
    return SegmentationSpec.model_validate({
        "dataset_id": "00000000-0000-0000-0000-0000000000d1", "fingerprint": "f" * 64, "episode_index": 0,
        "video_key": "observation.images.left", "mode": "object_selection", "render_mode": "white",
        "prompts": list(prompts)})


@pytest.mark.parametrize("on", [True, False])
@pytest.mark.parametrize("record", [None, {"policy": "chosen-confirm-v1", "objects": []}])
def test_worker_keeps_the_source_masks_across_policies(tmp_path, monkeypatch, on, record):
    """A re-render (and a rerun of one queued under the other policy) draws the
    SAME masks again: no refusal, the source's record (or its absence) kept."""
    import datasetui.segmentation.preview as preview
    from datasetui.segmentation.engine import MIXED_HINT_POLICY

    source = "00000000-0000-0000-0000-0000000000e1"
    spec = _parsed(CHOSEN)
    job = {"profile_id": "p", "payload": {"spec": spec.model_dump(mode="json")}}
    monkeypatch.setattr(preview, "verified_preview", lambda *a, **k: (job, {"candidates": []}))
    root = tmp_path / "segmentation" / source
    (root / "instances" / "2-91").mkdir(parents=True)
    (root / "instances" / "2-91" / "000000.png").write_bytes(b"mask")
    (root / "original.mp4").write_bytes(b"clip")
    model = {"hint_policy": MIXED_HINT_POLICY, "candidates": [],
             **({"chosen_confirmation": record} if record else {})}
    (root / "manifest.json").write_text(json.dumps({"model": model}))
    monkeypatch.setattr(preview, "read_manifest", lambda r: json.loads((r / "manifest.json").read_text()))
    _switch(monkeypatch, on)
    staging = tmp_path / "staging"
    staging.mkdir()
    provenance = preview.reuse_masks(None, SimpleNamespace(jobs_root=tmp_path), spec.model_copy(
        update={"source_preview_id": UUID(source)}), staging, owner_profile_id="p")
    assert provenance == {**model, "mask_cache_source": source}
    assert (staging / "instances" / "2-91" / "000000.png").read_bytes() == b"mask"


# --------------------------------------------------------------------------- the review signal


def _record(*objects):
    return {"chosen_confirmation": {"policy": "off", "objects": [
        {"object_id": oid, "frame_index": frame, "confirmed": False, "members": [
            {"candidate_id": f"s-{sam}", "sam_object_id": sam, "reference_area": ref, "prompt_frame_area": area}
            for sam, ref, area in members]}
        for oid, frame, members in objects]}}


def test_signal_fires_once_per_object_for_empty_or_under_half_members():
    # An episode with the switch off: object 2 has two of three members empty
    # on frame 0, object 1 one of two.
    provenance = _record(
        (1, 0, [(8, 959, 982), (9, 3033, 0)]),
        (2, 0, [(5, 11658, 10638), (2, 8920, 0), (3, 13295, 0)]),
        (4, 7, [(1, 100, 50), (2, 100, 49)]),  # exactly half stays; under half fires
        (6, 0, [(1, 100, 100)]),
    )
    signals = chosen_missing_signals(provenance)
    assert signals == [
        {"frame_index": 0, "reason": "chosen_missing_at_prompt", "object_id": 1, "candidate_ids": ["1-9"]},
        {"frame_index": 0, "reason": "chosen_missing_at_prompt", "object_id": 2, "candidate_ids": ["2-2", "2-3"]},
        {"frame_index": 7, "reason": "chosen_missing_at_prompt", "object_id": 4, "candidate_ids": ["4-2"]},
    ]
    all_signals = detection_signals({**provenance, "candidate_fallbacks": [
        {"object_id": 3, "frame_index": 0, "candidate_ids": ["3-1"], "reason": "candidate_not_reidentified"}]}, [])
    assert review_signal_counts(all_signals) == {"candidate_fallback": 1, "chosen_missing_at_prompt": 3}


class _SilentPredictor(_HidingPredictor):
    """Re-identifies both tracks, then never outputs either of them."""

    def handle_stream_request(self, request):
        self.requests.append(request)
        for frame in range(FRAMES):
            yield _response(frame, {})


def test_members_never_written_cover_nothing(tmp_path, monkeypatch):
    _switch(monkeypatch, False)
    provenance = _propagate(tmp_path, _SilentPredictor(), [CHOSEN])
    members = provenance["chosen_confirmation"]["objects"][0]["members"]
    assert [(m["prompt_frame_area"], m["prompt_frame_covered"]) for m in members] == [(0, 0), (0, 0)]
    assert [s["candidate_ids"] for s in chosen_missing_signals(provenance)] == [["2-70", "2-91"]]


def _placed(oid, frame, members):
    return {"object_id": oid, "frame_index": frame, "confirmed": False, "members": [
        {"candidate_id": f"s-{sam}", "sam_object_id": sam, "status_before_final": status, "reference_area": ref,
         "prompt_frame_area": own, "prompt_frame_covered": covered}
        for sam, status, ref, own, covered in members]}


def test_signal_judges_the_chosen_place_not_the_members_own_size():
    # Object 11 on its prompt frame 10, with the switch on: the hinted
    # member holds the cable, three chosen pieces are 12-82 % of their own size
    # and no longer tracked before the final pass, yet their places are 97-98 %
    # inside the object. Nothing is missing.
    cable = _placed(11, 10, [(6, "readded", 1715, 2648, 1125), (5, "removed", 707, 98, 695),
                             (4, "removed", 305, 38, 295), (9, "removed", 215, 177, 211)])
    assert chosen_missing_signals({"chosen_confirmation": {"policy": "chosen-confirm-v1", "objects": [cable]}}) == []
    # judged by each member's own size (a record without the covered pixels) two of them would be named
    own_size = {**cable, "members": [{k: v for k, v in m.items() if k != "prompt_frame_covered"}
                                     for m in cable["members"]]}
    assert [s["candidate_ids"] for s in chosen_missing_signals(
        {"chosen_confirmation": {"policy": "chosen-confirm-v1", "objects": [own_size]}})] == [["11-4", "11-5"]]
    # a member that is large but somewhere else, one exactly half inside, one gone from the result
    moved = _placed(3, 0, [(1, "confirmed", 100, 500, 20), (2, "confirmed", 100, 60, 50),
                           (7, "removed", 100, 0, 0)])
    assert chosen_missing_signals({"chosen_confirmation": {"policy": "chosen-confirm-v1", "objects": [moved]}}) == [
        {"frame_index": 0, "reason": "chosen_missing_at_prompt", "object_id": 3, "candidate_ids": ["3-1", "3-7"]}]


def test_signal_is_silent_without_a_record_or_with_every_member_kept():
    assert chosen_missing_signals({}) == []
    assert chosen_missing_signals({"chosen_confirmation": {"policy": "off", "objects": []}}) == []
    # all three members kept on frame 0
    fixed = _record((2, 0, [(5, 11658, 10638), (2, 8920, 7575), (3, 13295, 12214)]))
    assert chosen_missing_signals(fixed) == []
