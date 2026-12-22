from __future__ import annotations

import base64
import hashlib
from dataclasses import replace
from io import BytesIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from datasetui.content_integrity import dataset_content_fingerprint
from datasetui.queueing import RecordingDispatcher
from datasetui.api.segmentation import create_segmentation_router
from datasetui.segmentation.contract import SegmentationSpec, decode_background
from test_transforms import _settings


def _image():
    buffer = BytesIO()
    Image.new("RGB", (8, 8), "blue").save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode()


def _spec(dataset_id):
    return {
        "dataset_id": dataset_id,
        "fingerprint": "a" * 64,
        "episode_index": 0,
        "video_key": "observation.images.top",
        "mode": "replace_background",
        "background_base64": _image(),
        "prompts": [{"frame_index": 0, "target": "replace", "text": "wall"}],
        "corrections": [],
    }


def test_segmentation_inputs_reject_invalid_regions():
    from uuid import uuid4

    spec = _spec(str(uuid4()))
    assert SegmentationSpec.model_validate(spec).prompts[0].text == "wall"
    for replacement in (
        {"mode": "protect_foreground"},
        {"video_key": "../escape"},
        {"prompts": [{"frame_index": 0, "target": "replace", "box": [0.9, 0, 0.2, 1]}]},
        {
            "prompts": [
                {
                    "frame_index": 0,
                    "target": "replace",
                    "points": [{"x": float("nan"), "y": 0}],
                }
            ]
        },
    ):
        with pytest.raises(ValueError):
            SegmentationSpec.model_validate({**spec, **replacement})
    with pytest.raises(ValueError):
        decode_background("invalid%base64")


@pytest.fixture
def segmentation_client(tmp_path, database, monkeypatch):
    settings = _settings(tmp_path)
    checkpoint = tmp_path / "test-model.pt"
    checkpoint.write_bytes(b"test only")
    settings = replace(
        settings, sam3_checkpoint=checkpoint, sam3_checkpoint_sha256="b" * 64
    )
    dispatcher = RecordingDispatcher()
    app = FastAPI()
    app.include_router(create_segmentation_router(database, dispatcher, settings))
    monkeypatch.setattr(
        "datasetui.segmentation.source.load_source", lambda *args, **kwargs: None
    )
    # Requests check the registry only; these specs name no dataset.
    monkeypatch.setattr(
        "datasetui.segmentation.source.require_ready", lambda *args, **kwargs: None
    )
    return TestClient(app), settings, dispatcher


def test_preview_queue_failure_can_retry_same_request(segmentation_client, database):
    from uuid import uuid4

    client, _, dispatcher = segmentation_client
    profile = database.create_profile("Preview author")
    payload = {
        "profile_id": profile["id"],
        "idempotency_key": "preview-request",
        "spec": _spec(str(uuid4())),
    }
    dispatcher.available = False
    assert client.post("/api/v1/segmentation/previews", json=payload).status_code == 503
    dispatcher.available = True
    response = client.post("/api/v1/segmentation/previews", json=payload)
    assert response.status_code == 202, response.text
    assert response.json()["kind"] == "segmentation.preview"
    assert len(database.list_jobs()) == 1
    changed = {**payload, "spec": {**payload["spec"], "episode_index": 1}}
    assert client.post("/api/v1/segmentation/previews", json=changed).status_code == 409


def test_single_frame_samples_skip_the_batch_queues(segmentation_client, database):
    from uuid import uuid4

    from test_curation_api import _register

    client, _, dispatcher = segmentation_client
    dataset = _register(database)
    profile = database.create_profile("Sample author")
    spec = {
        **_spec(dataset["id"]),
        "fingerprint": None,
        "frame_token": str(uuid4()),
        "frame_index": 0,
    }
    # Prompt-free: a hand-drawn protected area only, no model.
    manual = {
        **spec,
        "mode": "protect_foreground",
        "prompts": [],
        "manual_regions": [{"box": [0.1, 0.1, 0.5, 0.5]}],
    }
    queues = {}
    for key, sample in (("prompted", spec), ("plain", manual)):
        response = client.post(
            "/api/v1/segmentation/samples",
            json={
                "profile_id": profile["id"],
                "idempotency_key": f"sample-{key}",
                "spec": sample,
            },
        )
        assert response.status_code == 202, response.text
        queues[key] = response.json()["queue_name"]
    # The single GPU worker drains "gpu-interactive" before batch previews;
    # prompt-free renders use the light io worker.
    assert queues == {"prompted": "gpu-interactive", "plain": "io-light"}
    assert [queue for _, queue in dispatcher.enqueued] == ["gpu-interactive", "io-light"]


def _finished_preview(database, settings, profile_id, provenance=None, key="ready-preview"):
    from uuid import uuid4

    job, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile_id,
        payload={"spec": _spec(str(uuid4()))},
        idempotency_key=key,
    )
    root = settings.jobs_root / "segmentation" / job["id"]
    root.mkdir(parents=True)
    (root / "manifest.json").write_text("{}")
    (root / "composite.mp4").write_bytes(b"test artifact")
    database.claim_job(job["id"], worker_id="test")
    result = {
        "preview_id": job["id"],
        "recipe_hash": "c" * 64,
        "fingerprint": "a" * 64,
        "artifact_fingerprint": dataset_content_fingerprint(root),
        "artifact_hashes": {
            "composite.mp4": hashlib.sha256(
                (root / "composite.mp4").read_bytes()
            ).hexdigest()
        },
    }
    if provenance is not None:
        result["model_provenance"] = provenance
    database.succeed_job(job["id"], result, worker_id="test")
    return job, root


def test_re_renders_from_saved_masks_have_their_own_queue(segmentation_client, database):
    """'저장된 마스크로 다시 렌더링' never waits behind a '데이터셋 생성' export
    on the io worker; prompted previews stay on the GPU, prompt-free ones on io."""
    from uuid import uuid4

    from datasetui.segmentation.contract import SegmentationSpec

    client, settings, dispatcher = segmentation_client
    profile = database.create_profile("Re-render author")
    source, _ = _finished_preview(database, settings, profile["id"])
    spec = _spec(str(uuid4()))
    plain = {
        **spec,
        "mode": "protect_foreground",
        "prompts": [],
        "manual_regions": [{"box": [0.1, 0.1, 0.5, 0.5]}],
    }
    rerender = {**spec, "source_preview_id": source["id"]}
    queues = {}
    for key, preview in (("prompted", spec), ("plain", plain), ("rerender", rerender)):
        response = client.post(
            "/api/v1/segmentation/previews",
            json={"profile_id": profile["id"], "idempotency_key": f"preview-{key}", "spec": preview},
        )
        assert response.status_code == 202, response.text
        queues[key] = response.json()["queue_name"]
    assert queues == {"prompted": "gpu", "plain": "io", "rerender": "io-rerender"}
    assert [queue for _, queue in dispatcher.enqueued] == ["gpu", "io", "io-rerender"]

    # A re-render registered on "io" keeps that queue when the same request is
    # sent again.
    before, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="io",
        profile_id=profile["id"],
        payload={"spec": SegmentationSpec.model_validate(rerender).model_dump(mode="json")},
        idempotency_key="rerender-on-io",
    )
    replay = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile["id"], "idempotency_key": "rerender-on-io", "spec": rerender},
    )
    assert replay.status_code == 202, replay.text
    assert replay.json()["id"] == before["id"] and replay.json()["queue_name"] == "io"
    assert dispatcher.enqueued[-1] == (before["id"], "io")


def _chosen_spec(dataset_id, chosen=True):
    """An object chosen as text + a candidate on frame 0: it starts from its
    sample mask when DATASETUI_SEGMENTATION_START_FROM_SAMPLE is on."""
    prompt = {"object_id": 2, "frame_index": 0, "target": "protect", "text": "cable"}
    if chosen:
        prompt["selected_candidates"] = [
            {"sample_id": "00000000-0000-0000-0000-0000000000c1", "candidate_id": "2-1"}
        ]
    return {
        **_spec(dataset_id),
        "mode": "object_selection",
        "render_mode": "white",
        "background_base64": None,
        "prompts": [prompt],
        "selected_candidate_ids": ["2-3"],
    }


ANCHORED = {"policy": "sample-start-v1", "objects": [{"object_id": 2, "status": "anchored"}]}


@pytest.mark.parametrize(
    "provenance, chosen, queue",
    [
        (None, True, "gpu"),  # made before the switch ("off"), an eligible object: new segmentation
        ({"start_masks": {"policy": "off"}}, True, "gpu"),
        (None, False, "io-rerender"),  # no eligible object: the same masks, reused
        ({"start_masks": ANCHORED}, True, "io-rerender"),  # made under the current policy
    ],
)
def test_re_render_across_start_mask_policies(segmentation_client, database, provenance, chosen, queue):
    """In the "gpu" cases the request must drop source_preview_id: the worker
    refuses to re-render masks made under another start-mask policy."""
    from uuid import uuid4

    client, settings, dispatcher = segmentation_client
    assert settings.segmentation_start_from_sample is True
    profile = database.create_profile("Re-render author")
    source, _ = _finished_preview(database, settings, profile["id"], provenance or {})
    spec = {**_chosen_spec(str(uuid4()), chosen), "source_preview_id": source["id"]}
    request = {"profile_id": profile["id"], "idempotency_key": "rerender", "spec": spec}
    response = client.post("/api/v1/segmentation/previews", json=request)
    assert response.status_code == 202, response.text
    job = response.json()
    submitted = database.get_job(job["id"])["payload"]["spec"]
    assert job["queue_name"] == queue and dispatcher.enqueued[-1] == (job["id"], queue)
    if queue == "gpu":
        # the choice named a candidate of the source run, which a start mask replaces
        assert submitted["source_preview_id"] is None and submitted["selected_candidate_ids"] == []
    else:
        assert submitted["source_preview_id"] == source["id"]
        assert submitted["selected_candidate_ids"] == ["2-3"]
    # the same request again returns the first job (no 409)
    replay = client.post("/api/v1/segmentation/previews", json=request)
    assert replay.status_code == 202, replay.text
    assert replay.json()["id"] == job["id"] and replay.json()["queue_name"] == queue
    assert len([j for j in database.list_jobs() if j["id"] != source["id"]]) == 1


@pytest.mark.parametrize("switch", ["1", "0"])
def test_re_render_of_a_preview_made_before_chosen_confirmation(
    segmentation_client, database, monkeypatch, switch
):
    """DATASETUI_SAM3_CONFIRM_CHOSEN: a re-render draws the SAME
    masks again, also from a preview made before the switch (no record) and
    with an object with chosen candidates: never turned into a new segmentation."""
    from uuid import uuid4

    monkeypatch.setenv("DATASETUI_SAM3_CONFIRM_CHOSEN", switch)
    client, settings, dispatcher = segmentation_client
    profile = database.create_profile("Re-render author")
    source, _ = _finished_preview(database, settings, profile["id"], {"start_masks": ANCHORED})
    spec = {**_chosen_spec(str(uuid4()), True), "source_preview_id": source["id"]}
    response = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile["id"], "idempotency_key": "rerender", "spec": spec},
    )
    assert response.status_code == 202, response.text
    job = response.json()
    submitted = database.get_job(job["id"])["payload"]["spec"]
    assert job["queue_name"] == "io-rerender" and dispatcher.enqueued[-1] == (job["id"], "io-rerender")
    assert submitted["source_preview_id"] == source["id"]


def test_re_render_made_new_needs_a_configured_gpu(tmp_path, database, monkeypatch):
    """Without a GPU the request is refused at once, not by the worker later."""
    from uuid import uuid4

    settings = _settings(tmp_path)
    app = FastAPI()
    app.include_router(create_segmentation_router(database, RecordingDispatcher(), settings))
    monkeypatch.setattr("datasetui.segmentation.source.require_ready", lambda *a, **k: None)
    client = TestClient(app)
    profile = database.create_profile("Author")
    source, _ = _finished_preview(database, settings, profile["id"])
    for chosen, status in ((True, 503), (False, 202)):
        response = client.post(
            "/api/v1/segmentation/previews",
            json={
                "profile_id": profile["id"],
                "idempotency_key": f"rerender-{chosen}",
                "spec": {**_chosen_spec(str(uuid4()), chosen), "source_preview_id": source["id"]},
            },
        )
        assert response.status_code == status, response.text
    assert [j["queue_name"] for j in database.list_jobs() if j["id"] != source["id"]] == ["io-rerender"]


def test_approval_binds_author_recipe_and_artifact(segmentation_client, database):
    client, settings, _ = segmentation_client
    author = database.create_profile("Author")
    other = database.create_profile("Other")
    job, root = _finished_preview(database, settings, author["id"])
    url = f"/api/v1/segmentation/previews/{job['id']}/approve"
    assert (
        client.post(
            url, json={"profile_id": other["id"], "recipe_hash": "c" * 64}
        ).status_code
        == 409
    )
    assert (
        client.post(
            url, json={"profile_id": author["id"], "recipe_hash": "d" * 64}
        ).status_code
        == 409
    )
    response = client.post(
        url, json={"profile_id": author["id"], "recipe_hash": "c" * 64}
    )
    assert response.status_code == 200
    token = response.json()["approval_token"]
    artifact_url = f"/api/v1/segmentation/previews/{job['id']}/artifacts/composite.mp4"
    assert client.get(artifact_url).status_code == 200
    payload = {
        "profile_id": author["id"],
        "preview_id": job["id"],
        "approval_token": token,
        "output_name": "my-augmented-dataset",
        "idempotency_key": "export-request",
    }
    assert client.post("/api/v1/segmentation/exports", json=payload).status_code == 202
    (root / "composite.mp4").write_bytes(b"changed after approval")
    assert client.get(artifact_url).status_code == 409
    assert (
        client.post(
            "/api/v1/segmentation/exports",
            json={**payload, "idempotency_key": "another-export"},
        ).status_code
        == 409
    )
    assert (
        client.post(
            "/api/v1/segmentation/exports", json={**payload, "output_name": "../escape"}
        ).status_code
        == 422
    )


def test_approval_state_is_read_only_and_follows_the_held_approval(
    segmentation_client, database
):
    """A reopened editor asks whether its approval is still held; the
    answer never carries a token and asking changes nothing."""
    client, settings, _ = segmentation_client
    author = database.create_profile("Author")
    other = database.create_profile("Other")
    job, _ = _finished_preview(database, settings, author["id"])
    state = f"/api/v1/segmentation/previews/{job['id']}/approval"
    assert client.get(state, params={"profile_id": author["id"]}).json() == {
        "approved": False
    }
    assert client.get(state, params={"profile_id": other["id"]}).status_code == 409
    approve = f"/api/v1/segmentation/previews/{job['id']}/approve"
    assert (
        client.post(
            approve, json={"profile_id": author["id"], "recipe_hash": "c" * 64}
        ).status_code
        == 200
    )
    assert client.get(state, params={"profile_id": author["id"]}).json() == {
        "approved": True
    }
    with database.connect() as connection:
        before = connection.execute("SELECT * FROM segmentation_approvals").fetchall()
        connection.execute(
            "UPDATE segmentation_approvals SET recipe_hash=?", ("d" * 64,)
        )
    assert len(before) == 1
    # An approval of other settings is not this preview's approval.
    assert client.get(state, params={"profile_id": author["id"]}).json() == {
        "approved": False
    }


def test_preview_artifact_revalidates_by_verified_hash(segmentation_client, database):
    """The verified sha256 is the ETag; a matching If-None-Match gets 304
    only after the file was checked again, and a changed file still fails."""
    client, settings, _ = segmentation_client
    author = database.create_profile("Author")
    job, root = _finished_preview(database, settings, author["id"])
    url = f"/api/v1/segmentation/previews/{job['id']}/artifacts/composite.mp4"
    first = client.get(url)
    etag = f'"{hashlib.sha256(b"test artifact").hexdigest()}"'
    assert first.status_code == 200 and first.content == b"test artifact"
    assert first.headers["etag"] == etag
    assert first.headers["cache-control"] == "private, no-cache"
    again = client.get(url, headers={"If-None-Match": f'W/"other", {etag}'})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == etag
    assert client.get(url, headers={"If-None-Match": '"other"'}).status_code == 200
    ranged = client.get(url, headers={"Range": "bytes=0-3", "If-Range": etag})
    assert ranged.status_code == 206 and ranged.content == b"test"

    (root / "composite.mp4").write_bytes(b"changed artifact")
    assert client.get(url, headers={"If-None-Match": etag}).status_code == 409


def test_preview_artifact_etag_can_be_turned_off(tmp_path, database, monkeypatch):
    settings = replace(_settings(tmp_path), segmentation_artifact_etag=False)
    app = FastAPI()
    app.include_router(
        create_segmentation_router(database, RecordingDispatcher(), settings)
    )
    client = TestClient(app)
    author = database.create_profile("Author")
    job, _ = _finished_preview(database, settings, author["id"])
    url = f"/api/v1/segmentation/previews/{job['id']}/artifacts/composite.mp4"
    etag = f'"{hashlib.sha256(b"test artifact").hexdigest()}"'
    response = client.get(url, headers={"If-None-Match": etag})
    assert response.status_code == 200 and response.content == b"test artifact"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers.get("etag") != etag


def test_whole_dataset_scope_is_deprecated_and_logged(tmp_path, database, caplog):
    """/scope still answers, and says that /catalog and /selection replace it."""
    from uuid import uuid4

    app = FastAPI()
    app.include_router(
        create_segmentation_router(database, RecordingDispatcher(), _settings(tmp_path))
    )
    path = app.openapi()["paths"]["/api/v1/segmentation/datasets/{dataset_id}/scope"]
    assert path["get"]["deprecated"] is True
    with caplog.at_level("WARNING", logger="datasetui.api.segmentation"):
        TestClient(app).get(f"/api/v1/segmentation/datasets/{uuid4()}/scope")
    assert "deprecated GET /segmentation/datasets/" in caplog.text


def test_unconfigured_gpu_is_explicitly_unavailable(tmp_path, database):
    app = FastAPI()
    app.include_router(
        create_segmentation_router(database, RecordingDispatcher(), _settings(tmp_path))
    )
    client = TestClient(app)
    assert client.get("/api/v1/segmentation/capabilities").json()["configured"] is False
    profile = database.create_profile("Author")
    from uuid import uuid4

    response = client.post(
        "/api/v1/segmentation/previews",
        json={
            "profile_id": profile["id"],
            "idempotency_key": "disabled",
            "spec": _spec(str(uuid4())),
        },
    )
    assert response.status_code == 503
    assert database.list_jobs() == []


def test_candidate_thumbnail_fill_shows_the_frame_inside_the_candidate_only(
    segmentation_client, database
):
    from uuid import uuid4

    import numpy as np

    from datasetui.segmentation.media import close_video_writer, encode_frame, open_video_writer

    client, settings, _ = segmentation_client
    profile = database.create_profile("Thumbnail owner")
    job, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={"spec": _spec(str(uuid4()))},
        idempotency_key="thumbnail-preview",
    )
    root = settings.jobs_root / "segmentation" / job["id"]
    container, stream = open_video_writer(root / "original.mp4", 10, 64, 48)
    for colour in ((40, 40, 200), (200, 40, 40)):
        encode_frame(container, stream, np.full((48, 64, 3), colour, dtype=np.uint8))
    close_video_writer(container, stream)
    mask = np.zeros((48, 64), dtype=np.uint8)
    mask[8:40, 16:48] = 255
    (root / "instances" / "1-0").mkdir(parents=True)
    Image.fromarray(mask).save(root / "instances" / "1-0" / "000001.png")
    database.claim_job(job["id"], worker_id="test")
    database.succeed_job(
        job["id"],
        {
            "preview_id": job["id"],
            "frame_count": 2,
            "artifact_hashes": {
                "original.mp4": hashlib.sha256((root / "original.mp4").read_bytes()).hexdigest()
            },
        },
        worker_id="test",
    )
    url = f"/api/v1/segmentation/previews/{job['id']}/candidates/1-0/thumbnail"

    filled = client.get(url, params={"frame_index": 1, "style": "fill"})

    assert filled.status_code == 200 and filled.headers["content-type"] == "image/jpeg"
    pixels = np.asarray(Image.open(BytesIO(filled.content)).convert("RGB")).astype(float)
    assert pixels.shape == (48, 64, 3)                  # the whole frame
    assert pixels[12:36, 20:44, 0].mean() > 150         # frame 1's red inside the candidate
    assert pixels[:4].mean() < 5 and pixels[44:].mean() < 5   # black outside it
    tinted = client.get(url, params={"frame_index": 1})
    assert tinted.status_code == 200 and tinted.content != filled.content
    assert client.get(url, params={"frame_index": 1, "style": "outline"}).status_code == 422

