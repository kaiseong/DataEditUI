"""Confirmed object masks (anchors): storage, validation and the engine modes."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from datasetui.segmentation import engine as sam3_engine
from datasetui.segmentation.anchors import (
    anchor_meta,
    create_anchor,
    load_anchor_masks,
    validate_anchor_references,
)
from datasetui.segmentation.contract import RegionPrompt
from datasetui.segmentation.errors import SegmentationGuidanceError

H, W = 20, 20


def _mask(rows, cols):
    mask = np.zeros((H, W), dtype=bool)
    mask[rows, cols] = True
    return mask


def _sample(tmp_path: Path, mask: np.ndarray, *, profile="p", frame=7):
    settings = SimpleNamespace(jobs_root=tmp_path / "jobs")
    sample_id = "00000000-0000-0000-0000-0000000000a1"
    root = settings.jobs_root / "segmentation-samples" / sample_id
    root.mkdir(parents=True)
    path = root / "object-3.png"
    Image.fromarray(mask.astype(np.uint8) * 255).save(path)
    job = {
        "kind": "segmentation.sample",
        "status": "succeeded",
        "profile_id": profile,
        "payload": {"spec": {"dataset_id": "d", "episode_index": 2, "video_key": "cam"}},
        "result": {
            "source_frame_index": frame,
            "artifacts": {"object-3.png": hashlib.sha256(path.read_bytes()).hexdigest()},
        },
    }
    return settings, SimpleNamespace(get_job=lambda _: job), sample_id


def test_confirmed_mask_is_stored_once_by_content(tmp_path):
    mask = _mask(slice(4, 10), slice(3, 9))
    settings, database, sample_id = _sample(tmp_path, mask)
    first = create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)
    again = create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)
    assert first == again and first["area_pixels"] == int(mask.sum()) and first["frame_index"] == 7
    meta = anchor_meta(settings, first["mask_sha256"])
    assert meta["episode_index"] == 2 and meta["video_key"] == "cam" and meta["frame_index"] == 7
    prompt = SimpleNamespace(anchor_sha256=first["mask_sha256"])
    assert np.array_equal(load_anchor_masks(settings, [prompt])[first["mask_sha256"]], mask)
    with pytest.raises(SegmentationGuidanceError, match="본인 샘플"):
        create_anchor(database, settings, sample_id=sample_id, profile_id="other", object_id=3)
    with pytest.raises(SegmentationGuidanceError, match="샘플 마스크가 없습니다"):
        create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=4)


def test_empty_object_mask_cannot_be_confirmed(tmp_path):
    settings, database, sample_id = _sample(tmp_path, np.zeros((H, W), dtype=bool))
    with pytest.raises(SegmentationGuidanceError, match="비어 있습니다"):
        create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)


def test_anchor_belongs_to_its_episode_frame(tmp_path):
    settings, database, sample_id = _sample(tmp_path, _mask(slice(4, 10), slice(3, 9)))
    digest = create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)["mask_sha256"]

    def spec(episode, frame, tracking=None):
        prompt = RegionPrompt(object_id=3, frame_index=frame, target="protect",
                              anchor_sha256=digest, tracking=tracking)
        return SimpleNamespace(dataset_id="d", episode_index=episode, video_key="cam", prompts=[prompt])

    validate_anchor_references(settings, spec(2, 7))
    with pytest.raises(SegmentationGuidanceError, match="다시 확정"):
        validate_anchor_references(settings, spec(5, 7))
    with pytest.raises(SegmentationGuidanceError, match="다시 확정"):
        validate_anchor_references(settings, spec(2, 8))
    with pytest.raises(SegmentationGuidanceError, match="다시 확정"):
        validate_anchor_references(settings, spec(5, 0, tracking="fixed"))  # its Box carries over, not its mask
    other_camera = spec(2, 7)
    other_camera.video_key = "other"
    with pytest.raises(SegmentationGuidanceError, match="다른 데이터셋·카메라"):
        validate_anchor_references(settings, other_camera)


def test_same_mask_confirmed_on_another_frame_is_valid_on_both(tmp_path):
    """Identical pixels on two frames (a still object) share one mask file; each
    confirmation stays usable where it was made."""
    mask = _mask(slice(4, 10), slice(3, 9))
    settings, database, sample_id = _sample(tmp_path, mask)
    first = create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)
    # the same mask from a sample of episode 5, frame 30
    job = database.get_job(sample_id)
    job["payload"]["spec"]["episode_index"] = 5
    job["result"]["source_frame_index"] = 30
    second = create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)
    assert second["mask_sha256"] == first["mask_sha256"]
    assert (first["frame_index"], second["frame_index"]) == (7, 30)
    meta = anchor_meta(settings, first["mask_sha256"])
    assert meta["episode_index"] == 2 and meta["frame_index"] == 7  # the record keeps its first confirmation
    assert [(f["episode_index"], f["frame_index"]) for f in meta["frames"]] == [(2, 7), (5, 30)]
    create_anchor(database, settings, sample_id=sample_id, profile_id="p", object_id=3)  # idempotent
    assert len(anchor_meta(settings, first["mask_sha256"])["frames"]) == 2

    def spec(episode, frame):
        prompt = RegionPrompt(object_id=3, frame_index=frame, target="protect", anchor_sha256=first["mask_sha256"])
        return SimpleNamespace(dataset_id="d", episode_index=episode, video_key="cam", prompts=[prompt])

    validate_anchor_references(settings, spec(2, 7))
    validate_anchor_references(settings, spec(5, 30))
    with pytest.raises(SegmentationGuidanceError, match="에피소드 2 프레임 7, 에피소드 5 프레임 30"):
        validate_anchor_references(settings, spec(5, 7))
    # records written before `frames` existed still validate
    path = settings.jobs_root / "segmentation-anchors" / f"{first['mask_sha256']}.json"
    legacy = {k: v for k, v in json.loads(path.read_text()).items() if k != "frames"}
    path.write_text(json.dumps(legacy))
    validate_anchor_references(settings, spec(2, 7))
    with pytest.raises(SegmentationGuidanceError, match="다시 확정"):
        validate_anchor_references(settings, spec(5, 30))


class _Video:
    """SAM stand-in: text grounding returns pieces; tracks keep their masks."""

    def __init__(self, pieces, frames=3):
        self.pieces = pieces  # {sam_id: (score, mask)}
        self.frames = frames
        self.requests = []
        self.tracked = {}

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
            self.tracked = {}
            return {"session_id": f"s{len(self.requests)}"}
        if kind == "close_session":
            return {"is_success": True}
        if request.get("text"):
            self.tracked = dict(self.pieces)
            return self._response(request["frame_index"], self.pieces)
        # instance geometry: SAM answers with a box-shaped mask
        x, y = request["points"][0]
        x2, y2 = request["points"][1]
        mask = np.zeros((H, W), dtype=bool)
        mask[round(y * H):round(y2 * H), round(x * W):round(x2 * W)] = True
        self.tracked[request["obj_id"]] = (1.0, mask)
        return self._response(request["frame_index"], {request["obj_id"]: (1.0, mask)})

    def handle_stream_request(self, request):
        for frame in range(self.frames):
            yield self._response(frame, self.tracked)


def _run(tmp_path, predictor, prompts, anchors, frames=3, mixed_spatial=True):
    out = tmp_path / "out"
    provenance = sam3_engine._propagate_masks(
        predictor=predictor, video_path=tmp_path / "v.mp4", prompts=prompts, frame_count=frames,
        target_directories=sam3_engine._prepare_output_directories(out),
        checkpoint_sha256="a" * 64, check_lease=lambda: None, mixed_spatial=mixed_spatial,
        anchor_masks=anchors,
    )

    def frame_mask(frame):
        with Image.open(out / "protect" / f"{frame:06d}.png") as image:
            return np.asarray(image) > 0

    return provenance, frame_mask


def test_in_out_object_takes_text_pieces_inside_its_confirmed_mask(tmp_path):
    # Inside the episode video SAM may split the confirmed object into pieces;
    # every piece inside the mask is the object.
    anchor = _mask(slice(2, 14), slice(2, 14))
    upper, lower, elsewhere = _mask(slice(2, 7), slice(2, 14)), _mask(slice(9, 14), slice(2, 12)), _mask(slice(16, 19), slice(16, 19))
    video = _Video({1: (0.6, upper), 2: (0.4, lower), 3: (0.9, elsewhere)})
    prompts = [RegionPrompt(object_id=5, frame_index=1, target="protect", text="arm",
                            confidence_threshold=0.1, anchor_sha256="b" * 64)]
    provenance, frame_mask = _run(tmp_path, video, prompts, {"b" * 64: anchor})
    kept = {c["sam_object_id"] for c in provenance["candidates"] if c["area_pixels"] > 0}
    assert kept == {1, 2}  # the unrelated detection stays out
    assert np.array_equal(frame_mask(1), anchor)  # exactly the confirmed mask on its frame
    assert np.array_equal(frame_mask(0), upper | lower)
    [check] = provenance["anchor_checks"]
    assert check["object_id"] == 5 and check["frame_index"] == 1 and check["iou"] < 1
    assert provenance["candidate_fallbacks"] == []
    text = [r for r in video.requests if r["type"] == "add_prompt" and r.get("text")]
    assert text[0]["frame_index"] == 1 and text[0]["points"] is None


def test_in_out_object_with_no_detection_inside_starts_from_its_mask(tmp_path):
    anchor = _mask(slice(4, 12), slice(4, 12))
    video = _Video({7: (0.9, _mask(slice(16, 19), slice(16, 19)))})
    prompts = [RegionPrompt(object_id=2, frame_index=0, target="protect", text="plate",
                            confidence_threshold=0.2, anchor_sha256="c" * 64)]
    provenance, frame_mask = _run(tmp_path, video, prompts, {"c" * 64: anchor})
    assert provenance["candidate_fallbacks"][0]["reason"] == "anchor_not_detected"
    assert np.array_equal(frame_mask(0), anchor)
    assert frame_mask(2).any()  # tracked on from the mask's geometry


# A fixed object's region is its Labeling Box: rows 12-19, columns 0-7.
BOX = (0.0, 0.6, 0.4, 0.4)
REGION = _mask(slice(12, 20), slice(0, 8))


def test_fixed_region_finds_the_object_inside_its_box_on_every_frame(tmp_path):
    # A wrist camera's gripper opens and closes: its shape changes, its place
    # does not. Detections inside the Box are it, however little of the Box
    # they fill (two thin fingers); detections outside it are not.
    left, right = _mask(slice(13, 19), slice(1, 3)), _mask(slice(13, 20), slice(5, 9))
    elsewhere, crossing = _mask(slice(0, 3), slice(14, 18)), _mask(slice(10, 14), slice(6, 16))
    video = _Video({1: (0.8, left), 2: (0.7, right), 3: (0.9, elsewhere), 4: (0.9, crossing)})
    prompts = [RegionPrompt(object_id=1, frame_index=0, target="protect", text="gripper",
                            confidence_threshold=0.3, box=BOX, tracking="fixed")]
    provenance, frame_mask = _run(tmp_path, video, prompts, {})
    for frame in range(3):
        assert np.array_equal(frame_mask(frame), (left | right) & REGION)  # clipped to the Box
    assert provenance["candidate_fallbacks"] == [] and provenance["anchor_checks"] == []
    [text] = [r for r in video.requests if r["type"] == "add_prompt"]
    assert text["text"] == "gripper" and text["bounding_boxes"] is None  # the Box is no SAM exemplar


def test_fixed_object_keeps_its_confirmed_mask_on_that_frame_only(tmp_path):
    finger = _mask(slice(13, 19), slice(1, 3))
    confirmed = _mask(slice(13, 19), slice(1, 7))
    video = _Video({1: (0.8, finger)})
    prompts = [RegionPrompt(object_id=1, frame_index=0, target="protect", text="gripper",
                            confidence_threshold=0.3, box=BOX, tracking="fixed"),
               RegionPrompt(object_id=1, frame_index=1, target="protect",
                            anchor_sha256="d" * 64, tracking="fixed")]
    provenance, frame_mask = _run(tmp_path, video, prompts, {"d" * 64: confirmed})
    assert np.array_equal(frame_mask(1), confirmed)
    assert np.array_equal(frame_mask(0), finger) and np.array_equal(frame_mask(2), finger)
    assert [c["frame_index"] for c in provenance["anchor_checks"]] == [1]


def test_fixed_region_with_no_detection_inside_starts_from_its_box(tmp_path):
    video = _Video({3: (0.9, _mask(slice(0, 3), slice(14, 18)))})
    prompts = [RegionPrompt(object_id=1, frame_index=0, target="protect", text="gripper",
                            confidence_threshold=0.3, box=BOX, tracking="fixed")]
    provenance, frame_mask = _run(tmp_path, video, prompts, {})
    assert provenance["candidate_fallbacks"][0]["reason"] == "region_not_detected"
    assert all(np.array_equal(frame_mask(f), REGION) for f in range(3))


def test_fixed_region_without_instruction_tracks_its_box(tmp_path):
    video = _Video({})
    prompts = [RegionPrompt(object_id=1, frame_index=0, target="protect", box=BOX, tracking="fixed")]
    _, frame_mask = _run(tmp_path, video, prompts, {})
    first = [r for r in video.requests if r["type"] == "add_prompt"][0]
    assert first["text"] is None
    assert all(frame_mask(f).any() and not (frame_mask(f) & ~REGION).any() for f in range(3))


def test_fixed_object_needs_a_box(tmp_path):
    prompts = [RegionPrompt(object_id=1, frame_index=0, target="protect", text="gripper",
                            confidence_threshold=0.3, tracking="fixed")]
    with pytest.raises(SegmentationGuidanceError, match="Box"):
        _run(tmp_path, _Video({}), prompts, {})


def test_continuous_object_tracks_from_its_mask_geometry(tmp_path):
    anchor = _mask(slice(5, 10), slice(5, 15))
    video = _Video({})
    prompts = [RegionPrompt(object_id=4, frame_index=2, target="protect", text="plug",
                            anchor_sha256="e" * 64, tracking="continuous")]
    provenance, frame_mask = _run(tmp_path, video, prompts, {"e" * 64: anchor})
    first = [r for r in video.requests if r["type"] == "add_prompt"][0]
    assert first["text"] is None and first["point_labels"][:2] == [2, 3]
    assert np.array_equal(frame_mask(2), anchor)
    assert frame_mask(0).any()


def test_other_episodes_keep_fixed_boxes_but_no_confirmed_masks():
    from datasetui.segmentation.workflows import _instantiate_camera, reuse_warnings

    camera = {
        "video_key": "observation.images.left", "mode": "object_selection", "camera_mode": "wrist",
        "source_episode_index": 0,
        "prompts": [
            {"object_id": 1, "frame_index": 30, "target": "protect", "text": "gripper",
             "confidence_threshold": 0.3, "box": list(BOX), "points": [{"x": 0.1, "y": 0.7}],
             "anchor_sha256": "a" * 64, "tracking": "fixed"},
            {"object_id": 2, "frame_index": 40, "target": "protect", "text": "plug", "anchor_sha256": "b" * 64},
            {"object_id": 3, "frame_index": 9, "target": "protect", "anchor_sha256": "c" * 64},
            {"object_id": 4, "frame_index": 5, "target": "protect", "box": [0.6, 0.6, 0.3, 0.3], "tracking": "fixed"},
        ],
    }
    payload = SimpleNamespace(dataset_id="00000000-0000-0000-0000-000000000001", fingerprint="f" * 64,
                              same_camera_setup_confirmed=False)
    spec = _instantiate_camera(camera, payload, episode_index=3)
    by_object = {p["object_id"]: p for p in spec["prompts"]}
    gripper = by_object[1]
    assert gripper["frame_index"] == 0 and tuple(gripper["box"]) == BOX and gripper["text"] == "gripper"
    assert gripper["anchor_sha256"] is None and gripper["points"] == [] and gripper["tracking"] == "fixed"
    assert by_object[4]["frame_index"] == 0 and tuple(by_object[4]["box"]) == (0.6, 0.6, 0.3, 0.3)
    assert by_object[2]["anchor_sha256"] is None and by_object[2]["text"] == "plug"
    assert 3 not in by_object  # its mask only exists on episode 0
    [warning] = reuse_warnings({"cameras": [camera]}, {"video_keys": [camera["video_key"]]})
    assert "객체 3" in warning and "객체 4" not in warning


def test_disagreeing_anchor_is_a_review_signal():
    from datasetui.segmentation.selection import detection_signals

    provenance = {"anchor_checks": [{"object_id": 5, "frame_index": 9, "iou": 0.42},
                                    {"object_id": 6, "frame_index": 3, "iou": 0.95}]}
    assert detection_signals(provenance, []) == [
        {"frame_index": 9, "reason": "anchor_mismatch", "object_id": 5, "iou": 0.42}]


def test_anchor_only_prompt_is_a_valid_object():
    prompt = RegionPrompt(object_id=1, frame_index=0, target="protect", anchor_sha256="a" * 64)
    assert json.loads(prompt.model_dump_json())["anchor_sha256"] == "a" * 64
    with pytest.raises(ValueError):
        RegionPrompt(object_id=1, frame_index=0, target="protect")


def test_sample_object_masks_skip_undecided_objects(tmp_path):
    from datasetui.segmentation.selection import object_masks

    for candidate_id, mask in {"1-0": _mask(slice(0, 4), slice(0, 4)), "1-1": _mask(slice(5, 8), slice(0, 4)),
                               "2-0": _mask(slice(10, 12), slice(10, 12)), "2-1": _mask(slice(14, 16), slice(10, 12))}.items():
        (tmp_path / "instances" / candidate_id).mkdir(parents=True)
        Image.fromarray(mask.astype(np.uint8) * 255).save(tmp_path / "instances" / candidate_id / "000000.png")
    provenance = {"candidates": [
        {"candidate_id": "1-0", "object_id": 1, "target": "protect"},
        {"candidate_id": "1-1", "object_id": 1, "target": "protect", "requires_selection": True, "auto_selected": True},
        {"candidate_id": "2-0", "object_id": 2, "target": "protect", "requires_selection": True},
        {"candidate_id": "2-1", "object_id": 2, "target": "protect", "requires_selection": True},
    ]}
    masks = object_masks(tmp_path, SimpleNamespace(selected_candidate_ids=[]), provenance, 0, W, H)
    assert set(masks) == {1}  # object 2 still needs a choice
    assert masks[1].sum() == 16 + 12


def test_review_overlay_has_boxes_and_sam_scores_of_result_tracks(tmp_path):
    from datasetui.segmentation.selection import write_review_overlay

    track = _mask(slice(4, 8), slice(2, 12))
    for candidate_id, mask in {"1-0": track, "2-0": _mask(slice(0, 2), slice(0, 2))}.items():
        (tmp_path / "instances" / candidate_id).mkdir(parents=True)
        Image.fromarray(mask.astype(np.uint8) * 255).save(tmp_path / "instances" / candidate_id / "000000.png")
        Image.fromarray(np.zeros((H, W), dtype=np.uint8)).save(tmp_path / "instances" / candidate_id / "000001.png")
    (tmp_path / "scores.json").write_text(json.dumps({"candidates": {"1-0": [0.82, 0.4]}}))
    provenance = {"candidates": [
        {"candidate_id": "1-0", "object_id": 1, "target": "protect"},
        {"candidate_id": "2-0", "object_id": 2, "target": "protect", "requires_selection": True},
    ]}
    write_review_overlay(tmp_path, SimpleNamespace(selected_candidate_ids=[]), provenance, 2, W, H)
    overlay = json.loads((tmp_path / "overlay.json").read_text())
    [entry] = overlay["tracks"]  # the undecided candidate is not part of the result
    assert entry["object_id"] == 1
    assert entry["boxes"] == [[0.1, 0.2, 0.5, 0.2], None]
    assert entry["scores"] == [0.82, None]  # no score where the track is not visible


def test_engine_records_sam_scores_per_frame(tmp_path):
    anchor = _mask(slice(2, 14), slice(2, 14))
    video = _Video({1: (0.6, _mask(slice(2, 11), slice(2, 14)))})
    prompts = [RegionPrompt(object_id=5, frame_index=0, target="protect", text="arm",
                            confidence_threshold=0.1, anchor_sha256="b" * 64)]
    provenance, _ = _run(tmp_path, video, prompts, {"b" * 64: anchor})
    scores = json.loads((tmp_path / "out" / "scores.json").read_text())
    assert scores["frame_count"] == 3
    assert scores["candidates"]["5-1"] == [0.6, 0.6, 0.6]


def test_pieces_covering_too_little_of_the_mask_start_from_the_mask_instead(tmp_path):
    # Pieces inside the confirmed mask that cover only a small share of it:
    # following them would keep a sliver of the object.
    anchor = _mask(slice(2, 14), slice(2, 14))
    sliver = _mask(slice(2, 4), slice(2, 6))
    video = _Video({1: (0.6, sliver)})
    prompts = [RegionPrompt(object_id=5, frame_index=1, target="protect", text="arm",
                            confidence_threshold=0.1, anchor_sha256="b" * 64)]
    provenance, frame_mask = _run(tmp_path, video, prompts, {"b" * 64: anchor})
    assert provenance["candidate_fallbacks"][0]["reason"] == "anchor_not_detected"
    assert frame_mask(0).sum() > sliver.sum()  # the whole confirmed area is tracked


def test_object_limit_never_hides_a_chosen_piece_from_the_first_grounding(tmp_path):
    anchor = _mask(slice(2, 14), slice(2, 14))
    pieces = {i: (0.9 - i / 100, _mask(slice(0, 1), slice(i, i + 1))) for i in range(10, 16)}
    pieces[3] = (0.1, _mask(slice(2, 13), slice(2, 14)))  # lowest score, inside the mask
    video = _Video(pieces)
    limits = []
    video.configure_object_limit = limits.append
    prompts = [RegionPrompt(object_id=5, frame_index=1, target="protect", text="arm",
                            confidence_threshold=0.1, anchor_sha256="b" * 64)]
    provenance, _ = _run(tmp_path, video, prompts, {"b" * 64: anchor})
    assert limits == [None, 3]  # unlimited first grounding, then members + 2
    assert provenance["candidate_fallbacks"] == []


def test_object_limit_never_drops_below_the_tracks_the_grounding_admitted(tmp_path):
    """The pinned planner asserts when tracked objects exceed max_num_objects, so the
    members + 2 cap must not undercut what the first grounding already admitted."""
    anchor = _mask(slice(2, 14), slice(2, 14))
    pieces = {i: (0.9 - i / 100, _mask(slice(0, 1), slice(i, i + 1))) for i in range(10, 16)}
    pieces[3] = (0.1, _mask(slice(2, 13), slice(2, 14)))
    video = _Video(pieces)

    class AnySession(dict):
        def get(self, key, default=None):  # the fake names sessions by request count
            return {"state": {"tracker_metadata": {"num_obj_per_gpu": [5]}}}

    video._all_inference_states = AnySession()
    limits = []
    video.configure_object_limit = limits.append
    prompts = [RegionPrompt(object_id=5, frame_index=1, target="protect", text="arm",
                            confidence_threshold=0.1, anchor_sha256="b" * 64)]
    _run(tmp_path, video, prompts, {"b" * 64: anchor})
    assert limits == [None, 5]  # 1 member + 2 = 3 would be below the 5 tracks already held
