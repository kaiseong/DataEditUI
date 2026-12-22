"""An episode apply starts an object from the mask its frame sample shows.

The case played here: a text prompt finds a long cable piece, and an include
point sits on a small sleeve of it. The one-frame sample answers with the sleeve;
an episode apply without start masks finds the piece again, primes the whole
clip, then gives the point, and keeps the long piece. `_CablePredictor` plays
that order on the 16x16, 4-frame test episode.
"""

from __future__ import annotations

import hashlib
import uuid
from dataclasses import fields, replace
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

import datasetui.segmentation.candidates as candidates
import datasetui.segmentation.engine as sam3_engine
from datasetui.config import Settings
from datasetui.segmentation.catalog import selected_scope
from datasetui.segmentation.contract import SegmentationSpec
from datasetui.segmentation.preview import create_preview
from datasetui.segmentation.sample import create_sample
from test_segmentation import _registered

H = W = 16
F = 2  # the start frame
SAMPLE_ID = "00000000-0000-0000-0000-0000000000c1"


def _mask(rows, cols):
    mask = np.zeros((H, W), dtype=bool)
    mask[rows, cols] = True
    return mask


LONG = _mask(slice(1, 15), slice(1, 5))  # the chosen candidate, 56 px
SLEEVE = _mask(slice(10, 15), slice(8, 13))  # what the sample shows, 25 px
POINT = {"x": 10.5 / W, "y": 12.5 / H, "label": 1}  # the include point, on the sleeve


class _CablePredictor:
    """Text finds the long piece. An instance point given after priming more than
    one frame leaves the long piece (episode); after a one-frame priming it gives
    the sleeve (sample). Box-corner geometry (labels 2, 3) answers with its box."""

    def __init__(self):
        self.requests = []
        self.sessions = []

    def _response(self, frame, items):
        ids = list(items)
        return {"frame_index": frame, "outputs": {
            "out_obj_ids": np.array(ids, dtype=int),
            "out_probs": np.array([items[i][0] for i in ids], dtype=float),
            "out_binary_masks": np.array([items[i][1] for i in ids]).reshape(len(ids), H, W)}}

    def handle_request(self, request):
        self.requests.append(request)
        kind = request["type"]
        if kind == "start_session":
            self.sessions.append(request["resource_path"])
            self.tracked, self.primed = {}, 0
            return {"session_id": f"s{len(self.sessions)}"}
        if kind == "close_session":
            return {"is_success": True}
        if request.get("text"):
            self.tracked = {3: (0.75, LONG)}
            return self._response(request["frame_index"], self.tracked)
        points, labels = request["points"], request["point_labels"]
        if labels[:2] == [2, 3]:
            (x, y), (x2, y2) = points[0], points[1]
            mask = np.zeros((H, W), dtype=bool)
            mask[round(y * H):round(y2 * H), round(x * W):round(x2 * W)] = True
        else:
            mask = LONG if self.primed > 1 else SLEEVE
        self.tracked[request["obj_id"]] = (1.0, mask)
        return self._response(request["frame_index"], {request["obj_id"]: (1.0, mask)})

    def handle_stream_request(self, request):
        self.requests.append(request)
        frames = int(request["max_frame_num_to_track"])
        if self._before_instance():
            self.primed = frames
        for frame in range(frames):
            yield self._response(frame, self.tracked)

    def _before_instance(self):
        # priming = a propagation before any instance prompt of this session
        session = max(i for i, r in enumerate(self.requests) if r["type"] == "start_session")
        return not any(r["type"] == "add_prompt" and r.get("obj_id") is not None and not r.get("text")
                       for r in self.requests[session:])

    def shutdown(self):
        pass

    def episode_requests(self):
        """Requests of the sessions on the episode clip (original.mp4)."""
        out, inside = [], False
        for request in self.requests:
            if request["type"] == "start_session":
                inside = request["resource_path"].endswith("original.mp4")
            if inside:
                out.append(request)
        return out


def _switch(settings, on):
    # A Settings class without the field runs as "off" whatever is asked.
    if "segmentation_start_from_sample" in {f.name for f in fields(Settings)}:
        return replace(settings, segmentation_start_from_sample=on)
    return settings


def _setup(tmp_path, monkeypatch):
    settings, database, _, dataset = _registered(tmp_path)
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"test checkpoint")
    settings = replace(
        settings,
        sam3_checkpoint=checkpoint,
        sam3_checkpoint_sha256=hashlib.sha256(b"test checkpoint").hexdigest(),
    )
    predictor = _CablePredictor()
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda checkpoint: predictor)
    monkeypatch.setattr(candidates, "validate_candidate_references", lambda *a, **k: None)
    # The chosen candidate's mask, as the candidate sample stored it.
    samples = settings.jobs_root / "segmentation-samples" / SAMPLE_ID
    samples.mkdir(parents=True)
    Image.fromarray(LONG.astype(np.uint8) * 255).save(samples / "grounding-22-3.png")
    return settings, database, dataset, predictor


def _prompts():
    return [
        {"object_id": 22, "frame_index": F, "target": "protect", "text": "cable",
         "confidence_threshold": 0.5,
         "selected_candidates": [{"sample_id": SAMPLE_ID, "candidate_id": "22-3"}],
         "points": [POINT]},
    ]


def _spec(dataset):
    return {
        "dataset_id": dataset["id"], "fingerprint": dataset["fingerprint"], "episode_index": 0,
        "video_key": "observation.images.top", "mode": "object_selection", "render_mode": "white",
        "prompts": _prompts(),
    }


def _apply(settings, database, spec, key="apply"):
    profile = database.create_profile(f"Segmenter {key}")
    job, _ = database.create_job(kind="segmentation.preview", queue_name="gpu", profile_id=profile["id"],
                                 payload={"spec": spec}, idempotency_key=key)
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    result = create_preview(database, settings, job_id=job["id"], worker_id="gpu", spec=spec)
    root = settings.jobs_root / "segmentation" / job["id"]

    def protect(frame):
        with Image.open(root / "protect" / f"{frame:06d}.png") as image:
            return np.asarray(image) > 0

    import json

    manifest = json.loads((root / "manifest.json").read_text())
    return result, manifest, protect


def _user_point_requests(requests):
    return [r for r in requests if r["type"] == "add_prompt" and not r.get("text")
            and [round(p, 4) for p in (r["points"] or [[None]])[-1]] == [round(POINT["x"], 4), round(POINT["y"], 4)]]


def _primings(requests):
    """Propagations before an object's final one, per session."""
    count, streams = 0, 0
    for request in requests:
        if request["type"] == "start_session":
            count, streams = count + max(streams - 1, 0), 0
        elif request["type"] == "propagate_in_video":
            streams += 1
    return count + max(streams - 1, 0)


def test_switch_off_keeps_the_prompt_order_and_the_long_piece(tmp_path, monkeypatch):
    """Off: the piece is found again, the clip primed, then the point given."""
    from datasetui.segmentation.preview import engine_prompt_payload

    settings, database, dataset, predictor = _setup(tmp_path, monkeypatch)
    calls = []
    original = sam3_engine.Sam3Engine.propagate

    def spy(self, **kwargs):
        calls.append(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(sam3_engine.Sam3Engine, "propagate", spy)
    _, manifest, protect = _apply(_switch(settings, False), database, _spec(dataset))
    assert np.array_equal(protect(F), LONG)  # the sleeve is lost
    # the engine gets the spec's prompts, byte for byte, and no start mask
    [call] = calls
    parsed = SegmentationSpec.model_validate(_spec(dataset))
    today = [{k: v for k, v in item.items() if k != "auto_select"}  # never a track input
             for item in engine_prompt_payload(parsed, W, H)]
    assert call["prompts"] == today and "anchor_masks" not in call
    episode = predictor.episode_requests()
    assert _primings(episode) == 1 and len(_user_point_requests(episode)) == 1
    assert manifest["model"].get("start_masks", {"policy": "off", "objects": []}) == {"policy": "off", "objects": []}


def test_object_starts_from_its_sample_mask(tmp_path, monkeypatch):
    """On: frame F is the sleeve of the sample, not the long piece."""
    settings, database, dataset, predictor = _setup(tmp_path, monkeypatch)
    result, manifest, protect = _apply(_switch(settings, True), database, _spec(dataset))
    assert np.array_equal(protect(F), SLEEVE)  # frame F equals the start mask
    episode = predictor.episode_requests()
    assert _primings(episode) == 0  # no whole-clip priming of this object
    assert _user_point_requests(episode) == []  # the include point is not given again
    [record] = manifest["model"]["start_masks"]["objects"]
    assert manifest["model"]["start_masks"]["policy"] == "sample-start-v1"
    assert record["status"] == "anchored" and record["frame_index"] == F
    assert record["area_pixels"] == int(SLEEVE.sum())
    # here no text piece lies inside the sleeve: the object is tracked from the mask's geometry
    assert [f["reason"] for f in manifest["model"]["candidate_fallbacks"]] == ["anchor_not_detected"]
    # the post-processing ran with the saved spec (candidates kept) and decided the object
    assert result["selection_required"] is False
    # the start mask lives only in memory for the run
    assert not (settings.jobs_root / "segmentation-anchors").exists()


def test_start_mask_is_the_frame_samples_object_mask(tmp_path, monkeypatch):
    """One code path: the apply's start mask is the bytes of the sample's
    object-22.png and comes from the sample's cache."""
    settings, database, dataset, predictor = _setup(tmp_path, monkeypatch)
    settings = _switch(settings, True)
    scope = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    profile = database.create_profile("Sampler")
    sample_spec = {**{k: v for k, v in _spec(dataset).items() if k != "fingerprint"},
                   "frame_token": scope["frame_token"], "frame_index": F}
    job, _ = database.create_job(kind="segmentation.sample", queue_name="gpu-interactive", profile_id=profile["id"],
                                 payload={"spec": sample_spec}, idempotency_key="sample")
    database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
    create_sample(database, settings, job_id=job["id"], worker_id="gpu", spec=sample_spec)
    with Image.open(settings.jobs_root / "segmentation-samples" / job["id"] / "object-22.png") as image:
        shown = np.asarray(image.convert("L")) > 0
    assert np.array_equal(shown, SLEEVE)
    one_frame_sessions = len(predictor.sessions)
    _, manifest, protect = _apply(settings, database, _spec(dataset))
    assert np.array_equal(protect(F), shown)
    from datasetui.segmentation.anchors import encode_anchor_mask

    [record] = manifest["model"]["start_masks"]["objects"]
    assert record["mask_sha256"] == encode_anchor_mask(shown)[1]
    assert record["sample_cache"] == "reused"
    new_sessions = predictor.sessions[one_frame_sessions:]
    assert new_sessions and all(s.endswith("original.mp4") for s in new_sessions)  # no one-frame session again


# --- pure functions -----------------------------------------------------------------


def _parsed(prompts, corrections=()):
    return SegmentationSpec.model_validate({
        "dataset_id": "00000000-0000-0000-0000-000000000001", "fingerprint": "f" * 64, "episode_index": 0,
        "video_key": "cam", "mode": "object_selection", "render_mode": "white",
        "prompts": prompts, "corrections": list(corrections),
    })


REF = [{"sample_id": SAMPLE_ID, "candidate_id": "2-1"}]


def test_eligibility_by_shape():
    from datasetui.segmentation.start_masks import eligibility, start_frames

    robot = {"object_id": 1, "frame_index": 0, "target": "protect", "source": "robot_body",
             "robot": {"profile_id": "rby1", "role": "head", "calibration_id": SAMPLE_ID}}
    parsed = _parsed([
        robot,
        {"object_id": 2, "frame_index": 9, "target": "protect", "text": "cable", "selected_candidates": REF},  # a
        {"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable", "selected_candidates": REF,
         "points": [POINT]},  # b
        {"object_id": 4, "frame_index": 5, "target": "protect", "text": "cable", "selected_candidates": REF,
         "box": [0.1, 0.1, 0.2, 0.2]},  # c
        {"object_id": 5, "frame_index": 5, "target": "protect", "text": "cable",
         "selected_candidates": [*REF, {"sample_id": SAMPLE_ID, "candidate_id": "5-2"}]},
        {"object_id": 5, "frame_index": 5, "target": "protect", "member_candidate_id": "5-2", "points": [POINT]},  # d
        {"object_id": 6, "frame_index": 3, "target": "protect", "points": [POINT]},  # e
        {"object_id": 7, "frame_index": 0, "target": "protect", "text": "cable"},  # text only
        {"object_id": 8, "frame_index": 0, "target": "protect", "text": "gripper", "box": [0.1, 0.1, 0.2, 0.2],
         "tracking": "fixed"},
        {"object_id": 9, "frame_index": 4, "target": "protect", "text": "plug", "anchor_sha256": "a" * 64},
        {"object_id": 10, "frame_index": 7, "target": "replace", "text": "cable", "selected_candidates": REF},
        {"object_id": 10, "frame_index": 3, "target": "replace", "text": "cable", "selected_candidates": REF,
         "points": [POINT]},
        {"object_id": 11, "frame_index": 6, "target": "protect", "text": "cable", "selected_candidates": REF},
    ], corrections=[{"object_id": 11, "frame_index": 6, "target": "protect", "radius": 0.05,
                     "member_candidate_id": "11-1", "points": [{"x": 0.5, "y": 0.5}]}])
    by_id = {i["object_id"]: (i["eligible"], i["frame_index"], i["reason"]) for i in eligibility(parsed)}
    assert by_id == {
        1: (False, None, "robot_body"),
        2: (True, 9, "text_and_chosen_candidates"),
        3: (True, 5, "text_and_chosen_candidates"),
        4: (True, 5, "text_and_chosen_candidates"),
        5: (False, None, "member_prompts"),
        6: (False, None, "no_text"),
        7: (False, None, "no_selection"),
        8: (False, None, "fixed"),
        9: (False, None, "manual_anchor"),
        # choices on two frames: a one-frame sample drops the object
        10: (False, None, "selections_on_several_frames"),
        11: (False, None, "member_prompts"),  # a member brush counts as a member prompt
    }
    assert start_frames(parsed) == {5: [3, 4], 9: [2]}


def test_attach_follows_the_web_anchor_object():
    """src/lib/segmentation-draft.ts anchorObject: choices and member hints dropped on
    every prompt of the object, the digest on its text prompt of F; no copy of that
    prompt's points or Box; prompts of other frames and other objects unchanged."""
    from datasetui.segmentation.preview import engine_prompt_payload
    from datasetui.segmentation.start_masks import attach_start_anchors

    parsed = _parsed([
        {"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable", "selected_candidates": REF,
         "points": [POINT], "box": [0.1, 0.1, 0.2, 0.2]},
        {"object_id": 3, "frame_index": 8, "target": "protect", "points": [POINT]},
        {"object_id": 4, "frame_index": 5, "target": "protect", "text": "plug", "selected_candidates": REF},
    ], corrections=[{"object_id": 3, "frame_index": 5, "target": "protect", "radius": 0.05,
                     "points": [{"x": 0.5, "y": 0.5}]}])
    payload = engine_prompt_payload(parsed, W, H)
    attached = attach_start_anchors(payload, {3: (5, "d" * 64)})
    text, later, other = attached
    assert text == {**payload[0], "selected_candidates": [], "member_candidate_id": None, "anchor_sha256": "d" * 64}
    assert later == {**payload[1], "selected_candidates": [], "member_candidate_id": None}
    assert other == payload[2]
    assert len(attached) == 3  # the brush of frame F is in the start mask, not given again
    assert attach_start_anchors(payload, {}) == payload


def test_track_cache_key_changes_only_for_the_anchored_object(tmp_path):
    from datasetui.segmentation.object_cache import object_keys
    from datasetui.segmentation.preview import engine_prompt_payload
    from datasetui.segmentation.start_masks import attach_start_anchors

    parsed = _parsed([
        {"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable", "selected_candidates": REF},
        {"object_id": 4, "frame_index": 5, "target": "protect", "text": "plug", "selected_candidates": REF},
    ])
    settings = SimpleNamespace(sam3_checkpoint_sha256="a" * 64)
    payload = engine_prompt_payload(parsed, W, H)
    before = {e[0]: e[2] for e in object_keys(settings, {"d": 1}, payload)}
    after = {e[0]: e[2] for e in object_keys(settings, {"d": 1}, attach_start_anchors(payload, {3: (5, "d" * 64)}))}
    assert before[3] != after[3] and before[4] == after[4]


def test_other_episode_batch_item_gets_no_start_mask():
    from datasetui.segmentation.preview import engine_prompt_payload
    from datasetui.segmentation.start_masks import attach_start_anchors, start_frames
    from datasetui.segmentation.workflows import _instantiate_camera

    camera = {"video_key": "cam", "mode": "object_selection", "camera_mode": "fixed", "source_episode_index": 0,
              "prompts": [{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable",
                           "selected_candidates": REF, "points": [POINT]}]}
    payload = SimpleNamespace(dataset_id="00000000-0000-0000-0000-000000000001", fingerprint="f" * 64,
                              same_camera_setup_confirmed=True)
    other = SegmentationSpec.model_validate({**_instantiate_camera(camera, payload, episode_index=3),
                                             "render_mode": "white"})
    assert start_frames(other) == {}
    prompts = engine_prompt_payload(other, W, H)
    assert attach_start_anchors(prompts, {}) == prompts
    same = SegmentationSpec.model_validate({**_instantiate_camera(camera, payload, episode_index=0),
                                            "render_mode": "white"})
    assert start_frames(same) == {5: [3]}  # the template's own episode is a single apply


class _OneFrame:
    """Engine stand-in for the start-mask step (not a Sam3Engine: no cache)."""

    def __init__(self, behaviour):
        self.behaviour = behaviour

    def propagate(self, *, video_path, prompts, frame_count, output_dir, check_lease, **_):
        assert frame_count == 1
        if isinstance(self.behaviour, Exception):
            raise self.behaviour
        mask = np.zeros((H, W), dtype=bool) if self.behaviour == "empty" else SLEEVE
        for target in ("protect", "replace"):
            Image.fromarray(np.zeros((H, W), dtype=np.uint8)).save(output_dir / target / "000000.png")
        names = ["3-1", "3-2"] if self.behaviour == "undecided" else ["3-1"]  # two proposals seen together
        for name in names:
            (output_dir / "instances" / name).mkdir(parents=True)
            Image.fromarray(mask.astype(np.uint8) * 255).save(output_dir / "instances" / name / "000000.png")
        return {"candidates": [{"candidate_id": name, "object_id": 3, "target": "protect",
                                "area_pixels": int(mask.sum()),
                                "requires_selection": self.behaviour == "undecided",
                                "artifact_name": f"candidate-{name}.png"} for name in names]}


@pytest.mark.parametrize(
    "behaviour, status",
    [("sleeve", "anchored"), ("empty", "empty"), ("undecided", "undecided"),
     (sam3_engine.Sam3InferenceError("boom"), "unavailable")],
)
def test_start_mask_failure_falls_back_to_the_text_path(tmp_path, behaviour, status):
    from datasetui.segmentation.start_masks import compute_start_masks

    parsed = _parsed([{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable",
                       "selected_candidates": REF, "points": [POINT]}])

    class _Engine(_OneFrame):
        def propagate(self, **kwargs):
            for target in ("protect", "replace"):
                (kwargs["output_dir"] / target).mkdir(exist_ok=True)
            return super().propagate(**kwargs)

    anchors, masks, [record] = compute_start_masks(
        SimpleNamespace(segmentation_sample_cache=True), _Engine(behaviour), parsed,
        read_frame=lambda f: np.zeros((H, W, 3), dtype=np.uint8), work_root=tmp_path, check_lease=lambda: None,
    )
    assert record["status"] == status and record["frame_index"] == 5
    assert (3 in anchors) == (status == "anchored") and len(masks) == len(anchors)
    assert not list(tmp_path.iterdir())  # the one-frame work folder is removed


def test_lease_loss_during_a_start_mask_fails_the_job(tmp_path):
    from datasetui.database.errors import JobLeaseLostError
    from datasetui.segmentation.start_masks import compute_start_masks

    parsed = _parsed([{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable",
                       "selected_candidates": REF}])
    with pytest.raises(JobLeaseLostError):
        compute_start_masks(SimpleNamespace(), _OneFrame(JobLeaseLostError("j")), parsed,
                            read_frame=lambda f: np.zeros((H, W, 3), dtype=np.uint8), work_root=tmp_path,
                            check_lease=lambda: None)


def test_manual_anchor_wins_over_a_start_mask():
    from datasetui.segmentation.preview import engine_prompt_payload
    from datasetui.segmentation.start_masks import eligibility

    parsed = _parsed([
        {"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable", "anchor_sha256": "a" * 64},
        {"object_id": 3, "frame_index": 9, "target": "protect", "text": "cable", "selected_candidates": REF,
         "points": [POINT]},
    ])
    [item] = eligibility(parsed)
    assert not item["eligible"] and item["reason"] == "manual_anchor"
    assert engine_prompt_payload(parsed, W, H)[0]["anchor_sha256"] == "a" * 64


ANCHORED = {"policy": "sample-start-v1", "objects": [{"object_id": 3, "frame_index": 5, "status": "anchored"}]}
NOTHING_ANCHORED = {"policy": "sample-start-v1",
                    "objects": [{"object_id": 3, "frame_index": 5, "status": "undecided"}]}
ELIGIBLE = [{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable", "selected_candidates": REF}]
NOT_ELIGIBLE = [{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable"}]


@pytest.mark.parametrize(
    "record, policy, prompts, compatible",
    [
        (None, "off", ELIGIBLE, True),  # same policy (no record = "off")
        (ANCHORED, "sample-start-v1", ELIGIBLE, True),  # same policy
        (None, "sample-start-v1", ELIGIBLE, False),  # (b) an object would now start from its sample
        ({"policy": "off", "objects": []}, "sample-start-v1", ELIGIBLE, False),
        (None, "sample-start-v1", NOT_ELIGIBLE, True),  # (b) no eligible object: same masks
        (None, "sample-start-v1", [], True),  # no prompts: SAM never ran
        (ANCHORED, "off", ELIGIBLE, False),  # (c) the source started an object from its sample
        (NOTHING_ANCHORED, "off", ELIGIBLE, True),  # (c) nothing anchored: text path for all
        ({"policy": "sample-start-v1", "objects": []}, "off", ELIGIBLE, True),
        ({"policy": "other-v9"}, "off", NOT_ELIGIBLE, False),  # unknown policy: never mixed
    ],
)
def test_reuse_compatible_case_by_case(record, policy, prompts, compatible):
    """Whether a re-render may reuse the source's masks under the current policy."""
    from datasetui.segmentation.start_masks import reuse_compatible

    parsed = _parsed(prompts or NOT_ELIGIBLE)
    if not prompts:  # a manual-region preview (the contract needs a prompt in this mode)
        parsed = parsed.model_copy(update={"prompts": []})
    assert reuse_compatible(record, policy, parsed) is compatible


def test_fresh_spec_drops_the_source_and_the_eligible_objects_choices():
    """The choices name candidates of the source run; other objects keep theirs."""
    from datasetui.segmentation.start_masks import fresh_spec

    parsed = _parsed([*ELIGIBLE, {"object_id": 4, "frame_index": 5, "target": "protect", "text": "plug"}])
    parsed = parsed.model_copy(update={"source_preview_id": uuid.uuid4(), "selected_candidate_ids": ["3-2", "4-1"]})
    fresh = fresh_spec(parsed)
    assert fresh.source_preview_id is None and fresh.selected_candidate_ids == ["4-1"]
    assert fresh.prompts == parsed.prompts


def test_rerender_refuses_a_preview_of_another_start_policy(tmp_path, monkeypatch):
    """The worker keeps the guard for a request queued before the API sent such ones fresh."""
    import json

    import datasetui.segmentation.preview as preview
    from datasetui.segmentation.engine import MIXED_HINT_POLICY
    from datasetui.segmentation.errors import SegmentationError

    source = str(uuid.uuid4())
    spec = _parsed(ELIGIBLE)
    job = {"profile_id": "p", "payload": {"spec": spec.model_dump(mode="json")}}
    monkeypatch.setattr(preview, "verified_preview", lambda *a, **k: (job, {"candidates": []}))
    monkeypatch.setattr(preview, "read_manifest", lambda root: json.loads((root / "manifest.json").read_text()))
    settings = SimpleNamespace(jobs_root=tmp_path)
    root = tmp_path / "segmentation" / source
    root.mkdir(parents=True)
    parsed = spec.model_copy(update={"source_preview_id": source})

    def reuse(model, policy):
        (root / "manifest.json").write_text(json.dumps({"model": model}))
        return preview.reuse_masks(None, settings, parsed, tmp_path / "staging", owner_profile_id="p",
                                   start_policy=policy)

    old = {"hint_policy": MIXED_HINT_POLICY, "candidates": []}  # before start masks: "off"
    with pytest.raises(SegmentationError, match="시작 마스크"):
        reuse(old, "sample-start-v1")
    with pytest.raises(SegmentationError, match="시작 마스크"):
        reuse({**old, "start_masks": ANCHORED}, "off")
    for model, policy in ((old, "off"), ({**old, "start_masks": ANCHORED}, "sample-start-v1"),
                          ({**old, "start_masks": NOTHING_ANCHORED}, "off")):
        with pytest.raises(Exception) as caught:  # passes the policy check, then finds no files to copy
            reuse(model, policy)
        assert "시작 마스크" not in str(caught.value)


def test_record_is_truthful_until_the_hook_runs():
    """propagate_objects without a track cache never calls the hook: the record
    must name every object and why it has no start mask."""
    from datasetui.segmentation.start_masks import reuse_compatible, start_hook

    parsed = _parsed([*ELIGIBLE, {"object_id": 4, "frame_index": 5, "target": "protect", "text": "plug"}])
    record = {"policy": "sample-start-v1", "objects": []}
    start_hook(SimpleNamespace(), None, parsed, record)
    assert record["objects"] == [
        {"object_id": 3, "frame_index": None, "status": "not_run", "reason": "track_cache_off"},
        {"object_id": 4, "frame_index": None, "status": "not_eligible", "reason": "no_selection"},
    ]
    # its masks are the text path's: a re-render under either policy may reuse them
    assert reuse_compatible(record, "off", parsed) and reuse_compatible(record, "sample-start-v1", parsed)


def test_compatible_rerender_keeps_the_sources_start_mask_record(tmp_path, monkeypatch):
    """reuse_masks returns the source's model: the re-render is judged later
    by what really produced its masks."""
    settings, database, dataset, _ = _setup(tmp_path, monkeypatch)
    settings = _switch(settings, True)
    profile = database.create_profile("Re-render")

    def run(spec, key):
        job, _ = database.create_job(kind="segmentation.preview", queue_name="gpu", profile_id=profile["id"],
                                     payload={"spec": spec}, idempotency_key=key)
        database.claim_job(job["id"], worker_id="w", lease_seconds=120)
        result = create_preview(database, settings, job_id=job["id"], worker_id="w", spec=spec)
        database.succeed_job(job["id"], result, worker_id="w")
        return result

    first = run(_spec(dataset), "first")
    record = first["model_provenance"]["start_masks"]
    assert [item["status"] for item in record["objects"]] == ["anchored"]
    again = run({**_spec(dataset), "render_mode": "black", "source_preview_id": first["preview_id"]}, "again")
    assert again["model_provenance"]["mask_cache_source"] == first["preview_id"]
    assert again["model_provenance"]["start_masks"] == record


def test_rerender_of_a_manual_region_preview_with_the_switch_on(tmp_path):
    """A preview without prompts never runs SAM (no start-mask record); with the
    SAM engine and the switch on its re-render must still be allowed."""
    from test_segmentation import _spec as _base_spec

    from datasetui.segmentation.preview import create_preview as make

    settings, database, _, dataset = _registered(tmp_path)
    settings = _switch(settings, True)
    profile = database.create_profile("Manual regions")

    def run(spec):
        job, _ = database.create_job(kind="segmentation.preview", queue_name="gpu", profile_id=profile["id"],
                                     payload={"spec": spec}, idempotency_key=str(uuid.uuid4()))
        database.claim_job(job["id"], worker_id="gpu", lease_seconds=120)
        result = make(database, settings, job_id=job["id"], worker_id="gpu", spec=spec)  # engine=None: Sam3Engine
        database.succeed_job(job["id"], result, worker_id="gpu")
        return job

    spec = {**_base_spec(dataset), "mode": "protect_foreground", "render_mode": "black", "prompts": [],
            "manual_regions": [{"box": [0, 0, 0.5, 0.5]}]}
    first = run(spec)
    run({**spec, "render_mode": "white", "source_preview_id": first["id"]})


def test_stale_choices_of_an_anchored_object_are_left_out():
    """Preview-level choices of an object that started from a start mask do not block the result."""
    from datasetui.segmentation import start_masks

    class Spec:
        def __init__(self, ids):
            self.selected_candidate_ids = ids

        def model_copy(self, update):
            return Spec(update["selected_candidate_ids"])

    record = {
        "policy": start_masks.POLICY,
        "objects": [
            {"object_id": 22, "status": "anchored"},
            {"object_id": 10, "status": "not_eligible"},
            {"object_id": 2, "status": "undecided"},
        ],
    }
    spec = Spec(["22-5", "10-3", "2-0", "221-1"])
    assert start_masks.without_anchored_choices(spec, record).selected_candidate_ids == ["10-3", "2-0", "221-1"]
    # nothing anchored, or nothing chosen: the same object comes back
    assert start_masks.without_anchored_choices(spec, {"policy": "off", "objects": []}) is spec
    empty = Spec([])
    assert start_masks.without_anchored_choices(empty, record) is empty
    assert start_masks.without_anchored_choices(spec, None) is spec


def test_hints_that_left_the_chosen_candidate_as_it_was_keep_the_text_path(tmp_path):
    """At or above SAME_AS_CHOSEN_IOU with the chosen candidate's own mask: no start mask."""
    from datasetui.segmentation import start_masks

    jobs = tmp_path / "jobs"
    reference = jobs / "segmentation-samples" / SAMPLE_ID
    reference.mkdir(parents=True)
    work = tmp_path / "work"
    work.mkdir()
    parsed = _parsed([{"object_id": 3, "frame_index": 5, "target": "protect", "text": "cable",
                       "selected_candidates": REF, "points": [POINT]}])

    class _Engine(_OneFrame):
        def propagate(self, **kwargs):
            for target in ("protect", "replace"):
                (kwargs["output_dir"] / target).mkdir(exist_ok=True)
            return super().propagate(**kwargs)

    def run():
        return start_masks.compute_start_masks(
            SimpleNamespace(segmentation_sample_cache=True, jobs_root=jobs), _Engine("sleeve"), parsed,
            read_frame=lambda f: np.zeros((H, W, 3), dtype=np.uint8), work_root=work, check_lease=lambda: None,
        )

    # the chosen candidate IS what the sample shows: the text path already follows it
    Image.fromarray(SLEEVE.astype(np.uint8) * 255).save(reference / "candidate-2-1.png")
    anchors, masks, [record] = run()
    assert record["status"] == "same_as_chosen" and record["chosen_iou"] == 1.0
    assert not anchors and not masks
    # the hints moved the object off the chosen candidate (the long piece): it starts from the mask
    Image.fromarray(LONG.astype(np.uint8) * 255).save(reference / "candidate-2-1.png")
    anchors, masks, [record] = run()
    assert record["status"] == "anchored" and record["chosen_iou"] == 0.0
    assert 3 in anchors and len(masks) == 1
    assert start_masks.SAME_AS_CHOSEN_IOU == 0.5
