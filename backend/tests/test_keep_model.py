from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from datasetui.content_integrity import dataset_content_fingerprint
from datasetui.keep_model import train as keep_train
from datasetui.api.keep_model import create_keep_model_router
from datasetui.keep_model.contract import TRAIN_KIND, TrainCreate
from datasetui.keep_model.errors import KeepModelError
from datasetui.keep_model.training_set import (
    PreviewSource,
    build_training_set,
    join_polygons,
    keep_mask_for_frame,
    label_lines,
    mask_to_polygons,
    rasterize,
    sample_indices,
    split_episodes,
    suspect_spans,
)
from datasetui.segmentation import workflows as workflow
from datasetui.segmentation.media import close_video_writer, encode_frame, open_video_writer

from test_segmentation_workflows import _template, _request, context  # noqa: F401

pytest.importorskip("cv2")

WIDTH, HEIGHT, FRAMES = 64, 48, 12


def _write_preview(root: Path, *, mode="object_selection", keep_box=(10, 8, 40, 30), frames=FRAMES, spec_extra=None):
    """A preview folder as create_preview leaves it: manifest, clip, frame masks."""
    root.mkdir(parents=True)
    for target in ("protect", "replace"):
        (root / target).mkdir()
    x0, y0, x1, y1 = keep_box
    for index in range(frames):
        protect = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)
        protect[y0:y1, x0 + index % 3 : x1] = 255
        Image.fromarray(protect).save(root / "protect" / f"{index:06d}.png")
        Image.fromarray(np.zeros((HEIGHT, WIDTH), dtype=np.uint8)).save(root / "replace" / f"{index:06d}.png")
    writer, stream = open_video_writer(root / "original.mp4", 10, WIDTH, HEIGHT)
    try:
        for index in range(frames):
            encode_frame(writer, stream, np.full((HEIGHT, WIDTH, 3), index * 10, dtype=np.uint8))
    finally:
        close_video_writer(writer, stream)
    spec = {"mode": mode, "prompts": [{"frame_index": 0, "target": "protect", "text": "board"}], **(spec_extra or {})}
    (root / "manifest.json").write_text(
        json.dumps({"frame_count": frames, "width": WIDTH, "height": HEIGHT, "spec": spec})
    )


# --------------------------------------------------------------------------- training set


def test_sample_indices_are_even_and_bounded():
    assert sample_indices(5, 10) == [0, 1, 2, 3, 4]
    assert sample_indices(100, 5) == [0, 25, 50, 74, 99]
    assert sample_indices(0, 5) == []


def test_sample_indices_add_every_frame_of_the_tail():
    assert sample_indices(100, 5, tail_frames=4) == [0, 25, 50, 74, 96, 97, 98, 99]
    assert sample_indices(100, 5, tail_frames=500) == list(range(100))


def test_polygons_keep_holes_open_and_join_into_one_instance():
    mask = np.zeros((HEIGHT, WIDTH), dtype=bool)
    mask[4:30, 4:40] = True
    mask[12:22, 14:28] = False      # a hole
    mask[34:44, 44:60] = True       # a second piece
    pieces = mask_to_polygons(mask)
    assert len(pieces) == 2
    restored = rasterize(pieces, WIDTH, HEIGHT)
    assert not restored[16, 20]     # the hole stays open
    assert (restored & mask).sum() / (restored | mask).sum() > 0.9
    one = mask_to_polygons(mask, one_instance=True)
    assert len(one) == 1 and len(label_lines(one, WIDTH, HEIGHT)) == 1
    joined = rasterize(one, WIDTH, HEIGHT)
    assert (joined & mask).sum() / (joined | mask).sum() > 0.9
    # The hole stays open; only its rim and a bridge one pixel wide are added.
    extra = joined & ~mask
    assert not joined[16, 20] and not joined[14:20, 16:26].any() and extra.sum() <= 30
    assert extra[30:34, 40:44].sum() == 4      # the bridge between the two pieces
    assert join_polygons(pieces[:1]) == pieces[:1]


def test_suspect_spans_find_breaks_late_pickups_and_a_lost_tail():
    def spans(areas):
        return suspect_spans(areas, 1000, break_frames=10, tail_frames=10, late_frames=3)

    # a 3-frame drop, later an object lost for good near the end
    assert spans([500] * 10 + [100] * 3 + [500] * 20 + [100] * 4) == [[10, 12], [33, 36]]
    # a region added for a moment
    assert spans([400] * 10 + [900] * 4 + [400] * 20) == [[10, 13]]
    # an object picked up late and kept: the frames just before it
    assert spans([200] * 20 + [600] * 30) == [[17, 19]]
    # a drop that stays, away from the end, is a real change
    assert spans([500] * 10 + [100] * 60) == []
    # a mask toggling every other frame is one span
    assert spans([500] * 10 + [100, 500, 100, 500, 100] + [500] * 20) == [[10, 14]]
    # slow change (motion) and masks under 1% of the frame never count
    assert spans(list(range(300, 600, 10))) == []
    assert spans([5, 0, 5, 0]) == []


def test_training_set_leaves_out_broken_and_full_frames(tmp_path):
    root = tmp_path / "p"
    _write_preview(root, frames=24)
    manifest = json.loads((root / "manifest.json").read_text())
    (root / "manifest.json").write_text(json.dumps({**manifest, "fps": 10.0}))
    for index in (14, 15, 16):      # the tracked object vanishes for three frames
        Image.fromarray(np.zeros((HEIGHT, WIDTH), dtype=np.uint8)).save(root / "protect" / f"{index:06d}.png")
    Image.fromarray(np.full((HEIGHT, WIDTH), 255, dtype=np.uint8)).save(root / "protect" / "000005.png")
    Image.fromarray(np.full((HEIGHT, WIDTH), 255, dtype=np.uint8)).save(root / "protect" / "000006.png")
    seen = []
    source = [PreviewSource("p", root, "d", 0, "top")]
    summary = build_training_set(
        source, tmp_path / "set", frames_per_video=24, one_instance=True, max_keep_share=0.999, label_check=True,
        on_frame=lambda d, t: seen.append((d, t)),
    )
    video = summary["videos"][0]
    # 5-6 (whole frame kept) and 14-16 (gone) both break the mask for a moment.
    assert video["suspect_spans"] == [[5, 6], [14, 16]]
    assert summary["skipped_suspect_frames"] == 5 and summary["suspect_videos"] == 1
    assert summary["train_frames"] + summary["val_frames"] == 19
    assert seen[-1] == (48, 48)     # 24 frames checked + 24 frames read
    names = {path.stem.rsplit("-", 1)[1] for split in ("train", "val") for path in (tmp_path / "set/labels" / split).glob("*.txt")}
    assert not names & {"000005", "000006", "000014", "000015", "000016"}
    # Without the check the whole-frame labels are still left out, the gap is trained on.
    plain = build_training_set(source, tmp_path / "plain", frames_per_video=24, max_keep_share=0.999)
    assert plain["skipped_full_frames"] == 2 and plain["skipped_suspect_frames"] == 0
    assert plain["train_frames"] + plain["val_frames"] == 22


def test_episodes_are_split_whole_and_small_selections_split_frames():
    assert split_episodes([("d", 0), ("d", 1)]) == (set(), "frames")
    held, policy = split_episodes([("d", i) for i in range(5)])
    assert policy == "episodes" and len(held) == 1
    held, _ = split_episodes([("d", i) for i in range(10)])
    assert len(held) == 2 and held == {("d", 9), ("d", 0)}


def test_polygons_round_trip_the_mask_and_normalize():
    mask = np.zeros((HEIGHT, WIDTH), dtype=bool)
    mask[10:20, 5:25] = True
    mask[30:40, 40:60] = True
    mask[0, 0] = True  # noise below the area floor
    polygons = mask_to_polygons(mask)
    assert len(polygons) == 2
    restored = rasterize(polygons, WIDTH, HEIGHT)
    iou = (restored & mask).sum() / (restored | mask).sum()
    assert iou > 0.85
    lines = label_lines(polygons, WIDTH, HEIGHT)
    values = [float(v) for line in lines for v in line.split()[1:]]
    assert all(line.startswith("0 ") for line in lines)
    assert values and all(0.0 <= v <= 1.0 for v in values)
    assert mask_to_polygons(np.zeros((4, 4), dtype=bool)) == []


def test_keep_mask_follows_the_preview_mode_and_margin(tmp_path):
    _write_preview(tmp_path / "p", spec_extra={"edge_margin_px": 2})
    manifest = json.loads((tmp_path / "p" / "manifest.json").read_text())
    keep = keep_mask_for_frame(tmp_path / "p", manifest, 0)
    # The keep box grown by the 2 px margin.
    assert keep[8, 10] and keep[6, 10] and not keep[0, 0]
    # Without keep objects, object selection keeps everything not removed.
    manifest["spec"]["prompts"] = []
    assert keep_mask_for_frame(tmp_path / "p", manifest, 0).all()


def test_training_set_holds_out_whole_episodes(tmp_path):
    sources = []
    for episode in range(5):
        for camera in ("top", "side"):
            root = tmp_path / f"e{episode}-{camera}"
            _write_preview(root)
            sources.append(PreviewSource(f"p-{episode}-{camera}", root, "d", episode, camera))
    seen = []
    summary = build_training_set(sources, tmp_path / "set", frames_per_video=6, on_frame=lambda d, t: seen.append((d, t)))
    assert summary["split_policy"] == "episodes"
    assert summary["episodes"] == 5
    assert summary["train_frames"] == 48 and summary["val_frames"] == 12
    held = {(v["dataset_id"], v["episode_index"]) for v in summary["validation_episodes"]}
    for video in summary["videos"]:
        in_val = ("d", video["episode_index"]) in held
        assert (video["val_frames"] == video["frames"]) is in_val
    assert summary["label_iou_mean"] > 0.95
    assert seen[-1] == (60, 60)
    images = sorted((tmp_path / "set/images/train").glob("*.jpg"))
    labels = sorted((tmp_path / "set/labels/train").glob("*.txt"))
    assert [p.stem for p in images] == [p.stem for p in labels]
    data = (tmp_path / "set/data.yaml").read_text()
    assert "train: images/train" in data and "0: keep" in data


def test_training_set_splits_frames_for_one_episode_and_rejects_empty(tmp_path):
    _write_preview(tmp_path / "only", frames=FRAMES)
    summary = build_training_set(
        [PreviewSource("p", tmp_path / "only", "d", 0, "top")], tmp_path / "set", frames_per_video=10
    )
    assert summary["split_policy"] == "frames"
    assert summary["train_frames"] == 8 and summary["val_frames"] == 2
    with pytest.raises(KeepModelError):
        build_training_set([], tmp_path / "none", frames_per_video=10)


def test_training_set_fails_closed_on_a_short_clip(tmp_path):
    _write_preview(tmp_path / "p")
    manifest = json.loads((tmp_path / "p" / "manifest.json").read_text())
    manifest["frame_count"] = FRAMES + 5
    (tmp_path / "p" / "manifest.json").write_text(json.dumps(manifest))
    for index in range(FRAMES, FRAMES + 5):
        for target in ("protect", "replace"):
            Image.fromarray(np.zeros((HEIGHT, WIDTH), dtype=np.uint8)).save(tmp_path / "p" / target / f"{index:06d}.png")
    with pytest.raises(KeepModelError, match="프레임"):
        build_training_set([PreviewSource("p", tmp_path / "p", "d", 0, "top")], tmp_path / "set", frames_per_video=FRAMES + 5)


# --------------------------------------------------------------------------- request and job


def _keep_context(context, tmp_path):  # noqa: F811
    settings, database, root, dataset, profile, dispatcher = context
    base = tmp_path / "models" / "yolo26x-seg-keep.pt"
    base.parent.mkdir(parents=True)
    base.write_bytes(b"base weights")
    settings = replace(settings, keep_model_base=base)
    return settings, database, dataset, profile, dispatcher


def _approved_batch(settings, database, context, *, approve=("observation.images.top", "observation.images.side")):  # noqa: F811
    _, _, _, dataset, profile, dispatcher = context
    batch = workflow.create_batch(database, dispatcher, settings, _request(context, _template(context)))
    for item in batch["items"]:
        root = settings.jobs_root / "segmentation" / item["preview_id"]
        _write_preview(root)
        database.claim_job(item["preview_id"], worker_id="test")
        result = {
            "preview_id": item["preview_id"],
            "fingerprint": dataset["fingerprint"],
            "recipe_hash": hashlib.sha256(item["preview_id"].encode()).hexdigest(),
            "artifact_fingerprint": dataset_content_fingerprint(root),
            "selection_required": False,
            "review_blocked": False,
        }
        database.succeed_job(item["preview_id"], result, worker_id="test")
        if item["video_key"] in approve:
            workflow.approve_item(database, settings, batch["id"], item["id"], profile["id"], result["recipe_hash"])
    return workflow.get_batch(database, batch["id"], profile["id"])


def _client(settings, database, dispatcher):
    app = FastAPI()
    app.include_router(create_keep_model_router(database, dispatcher, settings))
    return TestClient(app)


def _train_request(profile, batch, **extra):
    return {
        "profile_id": profile["id"],
        "idempotency_key": "train-1",
        "batch_ids": [batch["id"]],
        "options": {"frames_per_video": 5, "tail_seconds": 0, "epochs": 3},
        **extra,
    }


class FakeTrainer:
    __name__ = "fake"

    def __init__(self):
        self.calls = []

    def __call__(self, *, base_weights, data_yaml, run_dir, options, on_epoch, check_lease):
        self.calls.append({"base": base_weights.read_bytes(), "data": data_yaml, "options": options})
        assert (data_yaml.parent / "images/train").is_dir()
        run_dir.mkdir(parents=True)
        for epoch in range(options["epochs"]):
            check_lease()
            on_epoch(epoch + 1, options["epochs"], {"metrics/mAP50-95(M)": 0.5 + epoch / 10})
        (run_dir / "results.csv").write_text("epoch, metrics/mAP50-95(M)\n1, 0.5\n2, 0.6\n")
        best = run_dir / "best.pt"
        best.write_bytes(b"trained:" + base_weights.read_bytes())
        return best, {"metrics/mAP50-95(M)": 0.7, "epochs_run": 3.0}


def _run(settings, database, job_id, trainer):
    database.claim_job(job_id, worker_id="worker")
    result = keep_train.run_training(
        database, settings, job_id=job_id, worker_id="worker", payload=database.get_job(job_id)["payload"], trainer=trainer
    )
    database.succeed_job(job_id, result, worker_id="worker")
    return result


def test_train_request_records_only_approved_previews_and_queues_on_gpu(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    batch = _approved_batch(settings, database, context, approve=("observation.images.top",))
    client = _client(settings, database, dispatcher)

    listed = client.get("/api/v1/segmentation/keep-models", params={"profile_id": profile["id"]}).json()
    assert listed == {"configured_base": {"name": "yolo26x-seg-keep.pt", "available": True}, "models": []}

    response = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch))
    assert response.status_code == 202, response.text
    job = response.json()["job"]
    assert job["kind"] == TRAIN_KIND and job["queue_name"] == "gpu"
    assert dispatcher.enqueued[-1] == (job["id"], "gpu")
    previews = job["payload"]["previews"]
    assert [p["video_key"] for p in previews] == ["observation.images.top"]
    model = response.json()["model"]
    assert model["status"] == "queued" and model["base_name"] == "yolo26x-seg-keep.pt"
    assert model["name"] == "keep r1 · 에피소드 1개 · 영상 1개" and model["round"] == 1

    again = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch))
    assert again.json()["job"]["id"] == job["id"]
    assert len(client.get("/api/v1/segmentation/keep-models", params={"profile_id": profile["id"]}).json()["models"]) == 1


def test_train_request_needs_an_approval_and_a_base(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    batch = _approved_batch(settings, database, context, approve=())
    client = _client(settings, database, dispatcher)
    queued = list(dispatcher.enqueued)
    response = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch))
    assert response.status_code == 409 and "승인된 영상이 없습니다" in response.json()["detail"]

    no_base = _client(replace(settings, keep_model_base=None), database, dispatcher)
    response = no_base.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch))
    assert response.status_code == 409 and "DATASETUI_KEEP_MODEL_BASE" in response.json()["detail"]

    other = database.create_profile("Someone else")
    response = client.post(
        "/api/v1/segmentation/keep-models/train", json=_train_request(other, batch, idempotency_key="other")
    )
    assert response.status_code == 404
    assert dispatcher.enqueued == queued


def test_training_job_publishes_verified_weights_and_chains(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    batch = _approved_batch(settings, database, context)
    client = _client(settings, database, dispatcher)
    first = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch)).json()["job"]
    trainer = FakeTrainer()
    result = _run(settings, database, first["id"], trainer)
    assert trainer.calls[0]["base"] == b"base weights"
    assert result["training_set"]["split_policy"] == "frames"
    assert result["training_set"]["train_frames"] + result["training_set"]["val_frames"] == 10

    folder = keep_train.model_dir(settings, first["id"])
    assert sorted(p.name for p in folder.iterdir()) == ["record.json", "results.csv", "weights.pt"]
    record = json.loads((folder / "record.json").read_text())
    assert record["base"]["sha256"] == hashlib.sha256(b"base weights").hexdigest()
    assert record["files"]["weights.pt"] == hashlib.sha256(b"trained:base weights").hexdigest()
    assert len(record["previews"]) == 2

    detail = client.get(f"/api/v1/segmentation/keep-models/{first['id']}", params={"profile_id": profile["id"]}).json()
    assert detail["model"]["status"] == "succeeded"
    assert detail["model"]["metrics"]["metrics/mAP50-95(M)"] == 0.7
    assert detail["epochs"][1] == {"epoch": 2.0, "metrics/mAP50-95(M)": 0.6}
    progress = database.get_job(first["id"])["progress"]
    assert progress["stage"] == "publish"

    # The next round starts from the model just trained.
    second = client.post(
        "/api/v1/segmentation/keep-models/train",
        json=_train_request(profile, batch, idempotency_key="train-2", base_model_id=first["id"], name="keep v6"),
    ).json()
    assert second["model"]["base_name"] == detail["model"]["name"]
    _run(settings, database, second["job"]["id"], trainer)
    assert trainer.calls[1]["base"] == b"trained:base weights"
    assert keep_train.get_model(database, second["job"]["id"])["name"] == "keep v6"

    # A model whose weights changed on disk is not used again.
    (folder / "weights.pt").write_bytes(b"tampered")
    with pytest.raises(KeepModelError, match="바뀌었습니다"):
        keep_train.verify_model(database, settings, first["id"])


def test_training_job_fails_closed_when_an_approval_is_revoked(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    batch = _approved_batch(settings, database, context)
    client = _client(settings, database, dispatcher)
    job = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch)).json()["job"]
    item = batch["items"][0]
    workflow.invalidate_item(database, batch["id"], item["id"], profile["id"])
    database.claim_job(job["id"], worker_id="worker")
    with pytest.raises(KeepModelError, match="승인이 해제"):
        keep_train.run_training(
            database, settings, job_id=job["id"], worker_id="worker", payload=job["payload"], trainer=FakeTrainer()
        )
    assert keep_train.get_model(database, job["id"])["status"] == "failed"
    assert not keep_train.model_dir(settings, job["id"]).exists()
    assert list(keep_train.models_root(settings).iterdir()) == []


# --------------------------------------------------------------------------- apply


from datasetui.keep_model import apply as keep_apply  # noqa: E402
from datasetui.keep_model import infer as keep_infer  # noqa: E402
from datasetui.segmentation.contract import RegionPrompt, SegmentationSpec  # noqa: E402
from datasetui.segmentation.object_cache import propagate_objects  # noqa: E402
from datasetui.segmentation.preview import robot_review_signals  # noqa: E402


def test_keep_prompts_validate_and_sam_prompts_serialize_without_the_keep_fields():
    model_id = "6f1c2b8e-4d3a-4f6b-9c2d-1a2b3c4d5e6f"
    prompt = RegionPrompt.model_validate(
        {"object_id": 1, "frame_index": 0, "target": "protect", "source": "keep_model", "keep_model": {"model_id": model_id}}
    )
    assert prompt.is_engine and prompt.model_dump(mode="json")["keep_model"] == {"model_id": model_id}
    sam = RegionPrompt.model_validate({"object_id": 2, "frame_index": 0, "target": "protect", "text": "board"})
    assert "keep_model" not in sam.model_dump(mode="json") and "source" not in sam.model_dump(mode="json")
    for bad in (
        {"source": "keep_model"},
        {"source": "keep_model", "keep_model": {"model_id": model_id}, "text": "board"},
        {"source": "keep_model", "keep_model": {"model_id": model_id}, "target": "replace"},
        {"text": "board", "keep_model": {"model_id": model_id}},
    ):
        with pytest.raises(ValueError):
            RegionPrompt.model_validate({"object_id": 1, "frame_index": 0, "target": "protect", **bad})


class FakePredictor:
    def __init__(self, confidences):
        self.confidences = list(confidences)
        self.closed = False

    def predict(self, frames):
        output = []
        for frame in frames:
            confidence = self.confidences.pop(0)
            mask = np.zeros(frame.shape[:2], dtype=bool)
            if confidence > 0:
                mask[5:20, 10:30] = True
            output.append((mask, confidence))
        return output

    def close(self):
        self.closed = True


def _trained_model(settings, database, context, tmp_path):  # noqa: F811
    _, _, _, _, profile, dispatcher = context
    batch = _approved_batch(settings, database, context)
    client = _client(settings, database, dispatcher)
    job = client.post("/api/v1/segmentation/keep-models/train", json=_train_request(profile, batch)).json()["job"]
    _run(settings, database, job["id"], FakeTrainer())
    return job["id"], batch, client


def test_keep_object_track_flags_a_confident_mask_jump(context, tmp_path, monkeypatch):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    model_id, _, _ = _trained_model(settings, database, context, tmp_path)
    clip = tmp_path / "clip"
    _write_preview(clip)

    class Jumping(FakePredictor):
        """Confident on every frame, but frame 7 keeps a different region."""

        def predict(self, frames):
            output = super().predict(frames)
            for offset, (mask, confidence) in enumerate(output):
                if self.seen + offset == 7:
                    moved = np.zeros_like(mask)
                    moved[30:45, 35:60] = True
                    output[offset] = (moved, confidence)
            self.seen += len(frames)
            return output

    predictor = Jumping([0.95] * FRAMES)
    predictor.seen = 0
    monkeypatch.setattr(keep_infer, "load_predictor", lambda weights, imgsz, s: predictor)
    prompt = {"object_id": 1, "frame_index": 0, "target": "protect", "source": "keep_model", "keep_model": {"model_id": model_id}}
    (tmp_path / "out").mkdir()
    provenance = keep_infer.track_keep_object(
        database, settings, prompts=[prompt], output_dir=tmp_path / "out", video_path=clip / "original.mp4",
        frame_count=FRAMES, width=WIDTH, height=HEIGHT, check_lease=lambda: None,
    )
    assert provenance["low_confidence_frames"] == 0 and provenance["mask_jump_frames"] == 2
    # Away at frame 7 and back at frame 8: one signal covering both.
    assert robot_review_signals(provenance) == [{"frame_index": 7, "reason": "keep_mask_jump", "object_id": 1, "frames": 2}]


def test_keep_object_track_flags_low_confidence_frames(context, tmp_path, monkeypatch):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    model_id, _, _ = _trained_model(settings, database, context, tmp_path)
    clip = tmp_path / "clip"
    _write_preview(clip)
    predictor = FakePredictor([0.9] * 4 + [0.3, 0.0] + [0.8] * 6)
    monkeypatch.setattr(keep_infer, "load_predictor", lambda weights, imgsz, s: predictor)
    prompt = {"object_id": 1, "frame_index": 0, "target": "protect", "source": "keep_model", "keep_model": {"model_id": model_id}}
    identity = {"dataset_fingerprint": dataset["fingerprint"], "episode_index": 0, "video_key": "top", "source_start": 0, "frame_count": FRAMES}
    calls = []

    def tracker(**kwargs):
        calls.append(1)
        return keep_infer.track_keep_object(
            database, settings, video_path=clip / "original.mp4", frame_count=FRAMES, width=WIDTH, height=HEIGHT,
            check_lease=lambda: None, **kwargs,
        )

    def run(output):
        output.mkdir()
        return propagate_objects(
            settings, object(), identity=identity, video_path=clip / "original.mp4", prompts=[prompt],
            frame_count=FRAMES, output_dir=output, check_lease=lambda: None, keep_tracker=tracker,
            keep_identity=lambda items: keep_infer.model_identity(database, settings, items),
        )

    provenance = run(tmp_path / "out")
    assert predictor.closed
    assert provenance["keep_model"]["low_confidence_frames"] == 2
    assert provenance["object_cache"]["keep_model_objects"] == [1]
    candidate = provenance["candidates"][0]
    assert candidate["candidate_id"] == "1-9997" and not candidate["requires_selection"]
    assert candidate["visible_ranges"] == [[0, 4], [6, 11]]
    with Image.open(tmp_path / "out/protect/000000.png") as image:
        assert np.asarray(image)[10, 15] == 255
    with Image.open(tmp_path / "out/protect/000005.png") as image:
        assert not np.asarray(image).any()
    signals = robot_review_signals(provenance)
    assert signals == [{"frame_index": 4, "reason": "keep_low_confidence", "object_id": 1, "frames": 2}]
    # Same model and episode: the track is reused, YOLO does not run again.
    run(tmp_path / "again")
    assert len(calls) == 1


def test_apply_makes_a_keep_template_and_queues_preparation(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    model_id, _, client = _trained_model(settings, database, context, tmp_path)
    request = {"profile_id": profile["id"], "idempotency_key": "apply-1", "dataset_id": dataset["id"]}
    response = client.post(f"/api/v1/segmentation/keep-models/{model_id}/apply", json=request)
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["kind"] == "segmentation.batch_prepare" and job["queue_name"] == "io"
    assert dispatcher.enqueued[-1] == (job["id"], "io")
    assert job["payload"]["episode_indices"] == [0]
    assert sorted(job["payload"]["video_keys"]) == ["observation.images.side", "observation.images.top"]
    template = workflow.get_template(database, job["payload"]["template_id"], profile["id"])
    prompts = template["cameras"][0]["prompts"]
    assert prompts == [{"object_id": 1, "frame_index": 0, "target": "protect", "text": "", "confidence_threshold": None,
                        "selected_candidates": [], "member_candidate_id": None, "points": [], "box": None,
                        "anchor_sha256": None, "tracking": None, "auto_select": None, "source": "keep_model",
                        "keep_model": {"model_id": model_id}}]
    # The batch carries the keep object to every episode.
    from datasetui.segmentation.workflows import _instantiate_camera

    spec = _instantiate_camera(
        template["cameras"][0],
        workflow.BatchCreate.model_validate({**job["payload"], "fingerprint": dataset["fingerprint"], "metadata_revision": None}
                                            if False else {k: v for k, v in job["payload"].items() if k != "metadata_revision"} | {"fingerprint": dataset["fingerprint"]}),
        0,
    )
    assert SegmentationSpec.model_validate(spec).prompts[0].source == "keep_model"
    again = client.post(f"/api/v1/segmentation/keep-models/{model_id}/apply", json=request).json()
    assert again["id"] == job["id"]
    listed = client.get("/api/v1/segmentation/keep-models", params={"profile_id": profile["id"]}).json()["models"]
    assert listed[0]["applications"][0]["job_id"] == job["id"]

    missing = client.post(
        f"/api/v1/segmentation/keep-models/{model_id}/apply",
        json={**request, "idempotency_key": "apply-2", "video_keys": ["observation.images.nope"]},
    )
    assert missing.status_code == 409


def _keep_templates(database):
    with database.connect() as connection:
        return [row[0] for row in connection.execute("SELECT name FROM segmentation_templates WHERE name LIKE 'YOLO%'")]


def test_apply_over_the_frame_limit_is_refused_before_anything_is_saved(context, tmp_path):  # noqa: F811
    # 「YOLO로 전체 적용」 applies to every episode and cannot leave one out:
    # the request is refused before the template is saved or a job is queued.
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    model_id, _, _ = _trained_model(settings, database, context, tmp_path)
    queued = len(dispatcher.enqueued)
    client = _client(replace(settings, segmentation_max_frames=1), database, dispatcher)
    request = {"profile_id": profile["id"], "idempotency_key": "apply-long", "dataset_id": dataset["id"]}
    response = client.post(f"/api/v1/segmentation/keep-models/{model_id}/apply", json=request)
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail.startswith(
        "분할 제한 1프레임을 넘는 에피소드가 1개 있어 YOLO 전체 적용을 할 수 없습니다(예: 에피소드 0: "
    )
    assert "관리자에게 제한(DATASETUI_SEGMENTATION_MAX_FRAMES)을 올려 달라고 요청하세요." in detail
    assert "빼고" not in detail
    assert _keep_templates(database) == []
    assert len(dispatcher.enqueued) == queued
    assert database.get_job_for_idempotency(profile["id"], "keep-apply:apply-long") is None
    # Inside the limit, while another dataset is moved to the trash: the real
    # reason (409), not "the queue is unavailable" (503).
    with database.connect() as connection:
        connection.execute("PRAGMA foreign_keys = OFF")
        connection.execute(
            "INSERT INTO dataset_trash(dataset_id, storage_area, original_relative_path, trash_relative_path, state,"
            " requested_by_profile_id, requested_at, updated_at) VALUES ('6e5c1d2a-2222-4e9b-9c1c-3b5f1d2e4a11',"
            " 'raw', 'x', '.trash/x', 'moving', ?, '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')",
            (profile["id"],),
        )
    roomy = _client(settings, database, dispatcher)
    held = roomy.post(f"/api/v1/segmentation/keep-models/{model_id}/apply", json=request)
    assert held.status_code == 409
    assert held.json()["detail"]["code"] == "trash_operation_in_progress"
    # The refused press leaves no template behind.
    assert _keep_templates(database) == []
    with database.connect() as connection:
        connection.execute("DELETE FROM dataset_trash")
    # Then the same request is accepted, with one template.
    accepted = roomy.post(f"/api/v1/segmentation/keep-models/{model_id}/apply", json=request)
    assert accepted.status_code == 202, accepted.text
    assert len(_keep_templates(database)) == 1


# --------------------------------------------------------------------------- carry-over


def _keep_batch(settings, database, context, model_id, application_job):  # noqa: F811
    """The batch an application's preparation would register, previews finished and approved."""
    _, _, _, dataset, profile, dispatcher = context
    payload = {k: v for k, v in application_job["payload"].items() if k != "metadata_revision"}
    batch = workflow.create_batch(
        database, dispatcher, settings,
        workflow.BatchCreate.model_validate({**payload, "fingerprint": dataset["fingerprint"], "idempotency_key": "keep-batch"}),
    )
    database.claim_job(application_job["id"], worker_id="io")
    database.succeed_job(application_job["id"], {"batch_id": batch["id"]}, worker_id="io")
    for item in batch["items"]:
        root = settings.jobs_root / "segmentation" / item["preview_id"]
        _write_preview(root)
        database.claim_job(item["preview_id"], worker_id="test")
        result = {
            "preview_id": item["preview_id"], "fingerprint": dataset["fingerprint"],
            "recipe_hash": hashlib.sha256(item["preview_id"].encode()).hexdigest(),
            "artifact_fingerprint": dataset_content_fingerprint(root),
            "selection_required": False, "review_blocked": False,
        }
        database.succeed_job(item["preview_id"], result, worker_id="test")
        workflow.approve_item(database, settings, batch["id"], item["id"], profile["id"], result["recipe_hash"])
    return workflow.get_batch(database, batch["id"], profile["id"])


def test_next_round_keeps_previous_videos_and_adds_only_corrected_ones(context, tmp_path):  # noqa: F811
    settings, database, dataset, profile, dispatcher = _keep_context(context, tmp_path)
    model_id, first_batch, client = _trained_model(settings, database, context, tmp_path)
    application = client.post(
        f"/api/v1/segmentation/keep-models/{model_id}/apply",
        json={"profile_id": profile["id"], "idempotency_key": "apply-1", "dataset_id": dataset["id"]},
    ).json()
    batch = _keep_batch(settings, database, context, model_id, application)
    counts = client.get(f"/api/v1/segmentation/keep-models/{model_id}/carry-over", params={"profile_id": profile["id"]}).json()
    assert counts == {"previous": 2, "corrected": 0}

    # The user fixes one camera of the YOLO episode: a SAM object added to its preview.
    corrected = batch["items"][0]
    job = database.get_job(corrected["preview_id"])
    spec = job["payload"]["spec"]
    spec["prompts"].append({"object_id": 2, "frame_index": 3, "target": "protect", "text": "cable"})
    with database.connect() as connection:
        connection.execute("UPDATE jobs SET payload_json = ? WHERE id = ?", (json.dumps(job["payload"]), corrected["preview_id"]))
    counts = client.get(f"/api/v1/segmentation/keep-models/{model_id}/carry-over", params={"profile_id": profile["id"]}).json()
    assert counts == {"previous": 2, "corrected": 1}

    # Training from the keep batch: its unchanged approval is the model's own output and stays out.
    response = client.post(
        "/api/v1/segmentation/keep-models/train",
        json={"profile_id": profile["id"], "idempotency_key": "round-2", "batch_ids": [batch["id"]], "base_model_id": model_id},
    )
    assert response.status_code == 202, response.text
    previews = response.json()["job"]["payload"]["previews"]
    origins = sorted((p["origin"], p["preview_id"] == corrected["preview_id"]) for p in previews)
    assert origins == [("corrected", True), ("previous", False), ("previous", False)]
    model = response.json()["model"]
    assert model["round"] == 2 and model["name"].startswith("keep r2") and "(보정 1)" in model["name"]

    # Without a batch, the carry-over alone is a round.
    alone = client.post(
        "/api/v1/segmentation/keep-models/train",
        json={"profile_id": profile["id"], "idempotency_key": "round-2b", "base_model_id": model_id},
    )
    assert alone.status_code == 202 and len(alone.json()["job"]["payload"]["previews"]) == 3
    _run(settings, database, alone.json()["job"]["id"], FakeTrainer())
    with pytest.raises(ValueError):
        TrainCreate.model_validate({"profile_id": profile["id"], "idempotency_key": "k"})
