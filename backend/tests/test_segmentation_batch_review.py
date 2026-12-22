"""Batch review: approvals a workspace save keeps or revokes, batch
groups past 256 videos, reruns of failed items, batch paging, episode
coverage, other profiles' work and the export history."""

from __future__ import annotations

import json
import shutil
from dataclasses import replace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from datasetui.content_integrity import dataset_content_fingerprint
from datasetui.database import Database
from datasetui.datasets import inspect_dataset
from datasetui.queueing import RecordingDispatcher
from datasetui.segmentation import workflow_contract, workflows as workflow, workspace
from datasetui.segmentation.contract import SegmentationSpec
from datasetui.segmentation.source import load_source
from datasetui.api.segmentation_workflows import create_segmentation_workflow_router
from datasetui.segmentation.workflow_contract import BatchPrepare
from test_segmentation import _dataset
from test_segmentation_workflows import (  # noqa: F401
    _batch,
    _finish,
    _no_file_reads,
    _template,
    context,
)
from test_transforms import _settings

TOP = "observation.images.top"
GROUP = "00000000-0000-4000-8000-00000000000a"  # the preparing job's id
SIDE = "observation.images.side"


def _client(context):
    settings, database, _, _, _, dispatcher = context
    app = FastAPI()
    app.include_router(create_segmentation_workflow_router(database, dispatcher, settings))
    return TestClient(app)


def _object(x=0.5, name="배선"):
    return {
        "object_id": 1,
        "name": name,
        "target": "protect",
        "prompts": [
            {
                "object_id": 1,
                "frame_index": 0,
                "target": "protect",
                "points": [{"x": x, "y": 0.5, "label": 1}],
            }
        ],
    }


def _approved_preview(context, batch, item, objects):
    """Bind a finished preview made from ``objects`` to the item and approve it."""
    settings, database, _, dataset, profile, _ = context
    spec = {
        "dataset_id": dataset["id"],
        "fingerprint": dataset["fingerprint"],
        "episode_index": item["episode_index"],
        "video_key": item["video_key"],
        "mode": "object_selection",
        "render_mode": "black",
        "prompts": [prompt for obj in objects for prompt in obj["prompts"]],
        "corrections": [],
    }
    job, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={"spec": spec},
        idempotency_key=f"made-from-objects:{item['id']}:{json.dumps(objects, sort_keys=True)}",
    )
    workflow.bind_preview(database, settings, batch["id"], item["id"], profile["id"], job["id"])
    result = _finish(context, job["id"])
    workflow.approve_item(
        database, settings, batch["id"], item["id"], profile["id"], result["recipe_hash"]
    )
    return job["id"]


def _save(context, objects, revision, settings=None):
    base, database, _, dataset, profile, _ = context
    settings = settings or base
    current = workspace.read_workspace(
        database,
        settings,
        workspace.WorkspaceScope(
            profile_id=profile["id"], dataset_id=dataset["id"], episode_index=0, video_key=TOP
        ),
    )
    return workspace.save_workspace(
        database,
        settings,
        workspace.WorkspaceSave(
            profile_id=profile["id"],
            dataset_id=dataset["id"],
            episode_index=0,
            video_key=TOP,
            expected_revision=revision,
            metadata_revision=current["metadata_revision"],
            objects=objects,
        ),
    )


def _item(context, batch, video_key=TOP):
    _, database, _, _, profile, _ = context
    loaded = workflow.get_batch(database, batch["id"], profile["id"])
    return next(item for item in loaded["items"] if item["video_key"] == video_key)


def test_renaming_an_object_keeps_the_approval_and_a_changed_hint_revokes_it(context):
    settings, database, _, dataset, profile, _ = context
    workspace.initialize(database)
    client = _client(context)
    batch = _batch(context)
    preview_id = _approved_preview(context, batch, _item(context, batch), [_object()])
    assert _item(context, batch)["review_status"] == "approved"
    current = client.get(
        "/api/v1/segmentation/workspace",
        params={"profile_id": profile["id"], "dataset_id": dataset["id"], "episode_index": 0, "video_key": TOP},
    ).json()
    body = {
        "profile_id": profile["id"],
        "dataset_id": dataset["id"],
        "episode_index": 0,
        "video_key": TOP,
        "expected_revision": 0,
        "metadata_revision": current["metadata_revision"],
        "objects": [_object(name="케이블")],
    }

    # Asked first: a renamed object revokes nothing and the preview still matches.
    impact = client.post("/api/v1/segmentation/workspace/impact", json={**body, "preview_id": preview_id})
    assert impact.status_code == 200, impact.text
    assert impact.json() == {
        "approved_previews": 0, "approved_items": 0, "batches": 0, "preview_matches": True,
    }
    saved = client.put("/api/v1/segmentation/workspace", json=body).json()
    assert saved["revoked"] == {"approvals": 0, "batch_items": 0}
    assert _item(context, batch)["review_status"] == "approved"
    assert _item(context, batch)["edited_at"] is None

    moved = {**body, "expected_revision": 1, "objects": [_object(x=0.25, name="케이블")]}
    impact = client.post("/api/v1/segmentation/workspace/impact", json={**moved, "preview_id": preview_id}).json()
    assert impact == {"approved_previews": 0, "approved_items": 1, "batches": 1, "preview_matches": False}
    saved = client.put("/api/v1/segmentation/workspace", json=moved).json()
    assert saved["revoked"] == {"approvals": 0, "batch_items": 1}
    item = _item(context, batch)
    assert item["review_status"] == "pending" and item["edited_at"]
    # The other camera's item is not touched.
    assert _item(context, batch, SIDE)["edited_at"] is None

    # The replaced objects and the revoked approval are kept as history.
    with database.connect() as connection:
        history = [dict(row) for row in connection.execute(
            "SELECT * FROM segmentation_workspace_history ORDER BY id"
        )]
    assert [row["revision"] for row in history] == [1]
    assert json.loads(history[0]["objects_json"])[0]["name"] == "케이블"
    (revoked,) = json.loads(history[0]["revoked_json"])
    assert revoked["kind"] == "batch_item" and revoked["preview_id"] == preview_id
    assert revoked["approved_token_hash"]

    # A new bound preview clears the edited mark.
    _approved_preview(context, batch, _item(context, batch), moved["objects"])
    assert _item(context, batch)["edited_at"] is None


def _brush_object(name="붓", x=0.5):
    """An object made of one brush stroke and no prompt."""
    return {
        "object_id": 1,
        "name": name,
        "target": "protect",
        "prompts": [],
        "corrections": [
            {
                "object_id": 1,
                "frame_index": 0,
                "target": "protect",
                "operation": "add",
                "radius": 0.05,
                "points": [{"x": x, "y": 0.5}],
            }
        ],
    }


def test_renaming_a_brush_only_object_keeps_the_approval(context):
    settings, database, _, dataset, profile, _ = context
    workspace.initialize(database)
    batch = _batch(context)
    item = _item(context, batch)
    # Stored as POST /previews stores it: the validated spec gives the
    # brush-only object a point prompt that the saved objects do not have.
    spec = SegmentationSpec.model_validate(
        {
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "episode_index": item["episode_index"],
            "video_key": item["video_key"],
            "mode": "object_selection",
            "render_mode": "black",
            "prompts": [],
            "corrections": _brush_object()["corrections"],
        }
    ).model_dump(mode="json")
    assert len(spec["prompts"]) == 1
    job, _ = database.create_job(
        kind="segmentation.preview", queue_name="gpu", profile_id=profile["id"],
        payload={"spec": spec}, idempotency_key="brush-only",
    )
    workflow.bind_preview(database, settings, batch["id"], item["id"], profile["id"], job["id"])
    result = _finish(context, job["id"])
    workflow.approve_item(
        database, settings, batch["id"], item["id"], profile["id"], result["recipe_hash"]
    )

    assert _save(context, [_brush_object(name="이름만 변경")], 0)["revoked"] == {
        "approvals": 0, "batch_items": 0,
    }
    assert _item(context, batch)["review_status"] == "approved"
    # A moved stroke is another mask: the approval is revoked.
    assert _save(context, [_brush_object(x=0.25)], 1)["revoked"] == {
        "approvals": 0, "batch_items": 1,
    }


def test_single_preview_approval_follows_the_same_rule(context):
    from datasetui.api.segmentation import create_segmentation_router

    settings, database, _, dataset, profile, dispatcher = context
    create_segmentation_router(database, dispatcher, settings)  # segmentation_approvals
    workspace.initialize(database)
    spec = {
        "dataset_id": dataset["id"], "episode_index": 0, "video_key": TOP,
        "prompts": _object()["prompts"], "corrections": [],
    }
    job, _ = database.create_job(
        kind="segmentation.preview", queue_name="gpu", profile_id=profile["id"],
        payload={"spec": spec}, idempotency_key="single-preview",
    )
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO segmentation_approvals VALUES (?,?,?,?,?)",
            (job["id"], profile["id"], "recipe", "artifact", "token"),
        )

    def approvals():
        with database.connect() as connection:
            return connection.execute("SELECT COUNT(*) FROM segmentation_approvals").fetchone()[0]

    assert _save(context, [_object(name="다른 이름")], 0)["revoked"]["approvals"] == 0
    assert approvals() == 1
    assert _save(context, [_object(x=0.75)], 1)["revoked"]["approvals"] == 1
    assert approvals() == 0


def test_switch_off_revokes_every_approval(context):
    settings, database, *_ = context
    workspace.initialize(database)
    batch = _batch(context)
    _approved_preview(context, batch, _item(context, batch), [_object()])
    old_rule = replace(settings, segmentation_keep_matching_approvals=False)
    saved = _save(context, [_object(name="이름만")], 0, settings=old_rule)
    assert saved["revoked"] == {"approvals": 0, "batch_items": 1}
    assert _item(context, batch)["review_status"] == "pending"


def test_invalidate_marks_the_item_edited_until_a_new_preview(context):
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    item = _item(context, batch)
    _finish(context, item["preview_id"])
    first = workflow.invalidate_item(database, batch["id"], item["id"], profile["id"])
    edited = next(entry for entry in first["items"] if entry["id"] == item["id"])["edited_at"]
    assert edited
    # A second invalidation keeps the first time; a summary poll carries it too.
    workflow.invalidate_item(database, batch["id"], item["id"], profile["id"])
    summary = workflow.get_batch(database, batch["id"], profile["id"], detail="summary")
    assert next(entry for entry in summary["items"] if entry["id"] == item["id"])["edited_at"] == edited
    result = workflow.get_batch(database, batch["id"], profile["id"])
    preview = next(entry for entry in result["items"] if entry["id"] == item["id"])
    workflow.approve_item(
        database, settings, batch["id"], item["id"], profile["id"], preview["result"]["recipe_hash"]
    )
    assert _item(context, batch)["edited_at"] is None


def test_bulk_approval_answers_with_the_summary_batch(context):
    _, _, _, _, profile, _ = context
    client = _client(context)
    batch = _batch(context)
    item = _item(context, batch)
    result = _finish(context, item["preview_id"])
    url = f"/api/v1/segmentation/batches/{batch['id']}/items/{item['id']}/approve"
    body = {"profile_id": profile["id"], "recipe_hash": result["recipe_hash"]}
    answer = client.post(url, params={"detail": "summary"}, json=body)
    assert answer.status_code == 200
    summary = answer.json()
    assert summary["approval_token"] and summary["batch"]["detail"] == "summary"
    approved = next(entry for entry in summary["batch"]["items"] if entry["id"] == item["id"])
    assert approved["review_status"] == "approved" and "spec" not in approved
    # Without the option the answer is the full batch.
    full = client.post(url, json=body).json()["batch"]
    assert full["detail"] == "full" and "spec" in full["items"][0]
    assert client.post(url, params={"detail": "everything"}, json=body).status_code == 422


def test_items_carry_the_preview_error_and_queue(context):
    _, database, _, _, profile, _ = context
    batch = _batch(context)
    failed = batch["items"][0]["preview_id"]
    database.claim_job(failed, worker_id="gpu")
    database.fail_job(failed, "gpu_out_of_memory", "CUDA out of memory", worker_id="gpu")
    for detail in ("full", "summary"):
        items = workflow.get_batch(database, batch["id"], profile["id"], detail=detail)["items"]
        assert (items[0]["error_code"], items[0]["queue_name"]) == ("gpu_out_of_memory", "gpu")
        assert items[0]["error_message"] == "CUDA out of memory"
        assert (items[1]["error_code"], items[1]["job_status"]) == (None, "queued")


def test_failed_and_interrupted_items_run_again_one_by_one(context):
    settings, database, _, _, profile, dispatcher = context
    client = _client(context)
    batch = _batch(context)
    failed, queued = (item["preview_id"] for item in batch["items"])
    database.claim_job(failed, worker_id="gpu")
    database.fail_job(failed, "gpu_out_of_memory", "CUDA out of memory", worker_id="gpu")
    url = f"/api/v1/segmentation/batches/{batch['id']}/rerun"
    ids = [item["id"] for item in batch["items"]]

    body = client.post(url, json={"profile_id": profile["id"], "item_ids": ids}).json()
    # Only the failed item runs again; the queued one is skipped.
    assert body["rerun"] == 1
    items = {item["id"]: item for item in body["batch"]["items"]}
    again = items[ids[0]]
    assert again["preview_id"] != failed and again["job_status"] == "queued"
    assert items[ids[1]]["preview_id"] == queued
    assert database.get_job(again["preview_id"])["payload"] == database.get_job(failed)["payload"]
    assert database.get_job(failed)["status"] == "failed"  # kept in the history
    assert (again["preview_id"], "gpu") in dispatcher.enqueued
    # Clicking twice makes nothing new.
    jobs_before = len(database.list_jobs())
    assert client.post(url, json={"profile_id": profile["id"], "item_ids": ids}).json()["rerun"] == 0
    assert len(database.list_jobs()) == jobs_before
    # Unknown items and other profiles are refused.
    stranger = database.create_profile("Stranger")
    assert client.post(url, json={"profile_id": stranger["id"], "item_ids": ids}).status_code == 404
    assert client.post(
        url, json={"profile_id": profile["id"], "item_ids": [batch["id"]]}
    ).status_code == 404
    assert client.post(url, json={"profile_id": profile["id"], "item_ids": [ids[0], ids[0]]}).status_code == 422


def test_batch_list_pages_and_coverage(context):
    settings, database, _, dataset, profile, dispatcher = context
    client = _client(context)
    template = _template(context)
    from test_segmentation_workflows import _request

    for index, keys in enumerate(([TOP], [SIDE], [TOP, SIDE])):
        workflow.create_batch(
            database, dispatcher, settings,
            _request(context, template, idempotency_key=f"page-{index}", video_keys=keys),
        )
    params = {"profile_id": profile["id"], "dataset_id": dataset["id"], "compact": "true"}
    first = client.get("/api/v1/segmentation/batches", params={**params, "limit": 2}).json()["batches"]
    rest = client.get("/api/v1/segmentation/batches", params={**params, "limit": 2, "offset": 2}).json()["batches"]
    assert len(first) == 2 and len(rest) == 1
    assert {row["id"] for row in first} | {row["id"] for row in rest} == {
        row["id"] for row in workflow.list_batches(database, profile["id"], compact=True)
    }
    newest = first[0]
    assert newest["template_name"] == "Work area"
    assert (newest["episode_min"], newest["episode_max"], newest["episode_count"]) == (0, 0, 1)
    assert newest["group_id"] is None and newest["group_size"] is None
    assert client.get("/api/v1/segmentation/batches", params={**params, "limit": 101}).status_code == 422

    coverage = client.get(
        "/api/v1/segmentation/coverage", params={"profile_id": profile["id"], "dataset_id": dataset["id"]}
    ).json()
    assert coverage["video_keys"] == {SIDE: [0], TOP: [0]}
    other = database.create_profile("Other")
    assert client.get(
        "/api/v1/segmentation/coverage", params={"profile_id": other["id"], "dataset_id": dataset["id"]}
    ).json()["video_keys"] == {}


def test_activity_names_other_profiles_with_work_on_the_dataset(context):
    _, database, _, dataset, profile, _ = context
    client = _client(context)
    _batch(context)
    idle = database.create_profile("Idle")
    archived = database.create_profile("Archived")
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO segmentation_templates(id,profile_id,name,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            ("archived-template", archived["id"], "old", json.dumps({"dataset_id": dataset["id"]}),
             "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z"),
        )
        connection.execute(
            "INSERT INTO segmentation_batches(id,profile_id,template_id,dataset_id,fingerprint,request_json,template_snapshot_json,idempotency_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            ("archived-batch", archived["id"], "archived-template", dataset["id"], "f", "{}", "{}", "k",
             "2026-11-01T00:00:00Z"),
        )
    database.update_profile(archived["id"], archived=True)
    body = client.get("/api/v1/segmentation/activity", params={"dataset_id": dataset["id"]}).json()
    assert body["profiles"] == [
        {
            "profile_id": profile["id"],
            "profile_name": "Segmentation owner",
            "templates": 1,
            "batches": 1,
            "last_batch_at": body["profiles"][0]["last_batch_at"],
        }
    ]
    assert idle["id"] not in {row["profile_id"] for row in body["profiles"]}


def test_output_name_check_and_export_history(context):
    settings, database, _, _, profile, _ = context
    client = _client(context)
    batch = _batch(context)
    from test_segmentation_workflows import _approve_all

    _approve_all(context, batch)
    check = client.get("/api/v1/segmentation/output-name", params={"name": "seg-out"}).json()
    assert check == {"name": "seg-out", "available": True}
    (settings.nas_root / "derived" / "taken").mkdir(parents=True)
    assert client.get("/api/v1/segmentation/output-name", params={"name": "taken"}).json()["available"] is False
    assert client.get("/api/v1/segmentation/output-name", params={"name": "-bad"}).status_code == 422
    assert client.get("/api/v1/segmentation/output-name", params={"name": "a..b"}).status_code == 422

    created = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/exports",
        json={"profile_id": profile["id"], "idempotency_key": "export-1", "output_name": "seg-out"},
    )
    assert created.status_code == 202, created.text
    history = client.get(
        f"/api/v1/segmentation/batches/{batch['id']}/exports", params={"profile_id": profile["id"]}
    ).json()
    assert [job["id"] for job in history] == [created.json()["id"]]
    assert history[0]["payload"]["output_name"] == "seg-out"
    assert history[0]["payload"]["approved_only"] is False
    assert "preview_ids" not in history[0]["payload"]
    # The same key with another option is a different request.
    again = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/exports",
        json={"profile_id": profile["id"], "idempotency_key": "export-1", "output_name": "seg-out", "approved_only": True},
    )
    assert again.status_code == 409


def test_approved_only_export_leaves_out_episodes_with_an_unapproved_camera(context):
    settings, database, _, _, profile, _ = context
    client = _client(context)
    batch = _batch(context)
    top, side = batch["items"]
    result = _finish(context, top["preview_id"])
    workflow.approve_item(database, settings, batch["id"], top["id"], profile["id"], result["recipe_hash"])
    _finish(context, side["preview_id"])
    url = f"/api/v1/segmentation/batches/{batch['id']}/exports"
    # Episode 0's side camera is not approved: nothing to export yet.
    refused = client.post(url, json={
        "profile_id": profile["id"], "idempotency_key": "only-1", "output_name": "only", "approved_only": True,
    })
    assert refused.status_code == 409
    assert "승인된 에피소드가 없습니다" in refused.json()["detail"]
    assert client.post(url, json={
        "profile_id": profile["id"], "idempotency_key": "all-1", "output_name": "all",
    }).status_code == 409
    # Once the episode's every camera is approved it is exported.
    preview = workflow.get_batch(database, batch["id"], profile["id"])["items"][1]
    workflow.approve_item(
        database, settings, batch["id"], side["id"], profile["id"], preview["result"]["recipe_hash"]
    )
    created = client.post(url, json={
        "profile_id": profile["id"], "idempotency_key": "only-2", "output_name": "only", "approved_only": True,
    })
    assert created.status_code == 202, created.text
    assert created.json()["payload"]["preview_ids"] == [top["preview_id"], side["preview_id"]]
    assert "group_id" not in created.json()["payload"]


@pytest.fixture
def three_episodes(tmp_path):
    """The workflow fixture's dataset with episodes 1 and 2 copied from episode 0."""
    settings = _settings(tmp_path)
    root = settings.nas_root / "raw/lab/source"
    _dataset(root)
    info = json.loads((root / "meta/info.json").read_text())
    info.update(total_episodes=3, total_frames=12, splits={"train": "0:3"})
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    lines = []
    for episode in range(3):
        if episode:
            shutil.copy(
                root / "data/chunk-000/episode_000000.parquet",
                root / f"data/chunk-000/episode_{episode:06d}.parquet",
            )
            for key in (TOP, SIDE):
                shutil.copy(
                    root / f"videos/chunk-000/{key}/episode_000000.mp4",
                    root / f"videos/chunk-000/{key}/episode_{episode:06d}.mp4",
                )
        lines.append(json.dumps({"episode_index": episode, "length": 4, "tasks": ["pick"]}))
    (root / "meta/episodes.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    database = Database(settings.database_path)
    database.initialize()
    candidate = inspect_dataset(
        area_root=settings.nas_root / "raw", storage_area="raw", relative_path="lab/source"
    )
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw", records=[candidate.as_record()], scan_generation=generation
    )
    dataset = database.list_datasets()[0]
    dataset["fingerprint"] = dataset_content_fingerprint(root)
    checkpoint = tmp_path / "model.pt"
    checkpoint.write_bytes(b"fixture only")
    settings = replace(settings, sam3_checkpoint=checkpoint, sam3_checkpoint_sha256="a" * 64)
    profile = database.create_profile("Segmentation owner")
    workflow.initialize_segmentation_workflows(database)
    return settings, database, root, dataset, profile, RecordingDispatcher()


def test_prepare_accepts_a_group_sized_selection():
    base = {
        "profile_id": "00000000-0000-0000-0000-000000000001",
        "idempotency_key": "prepare",
        "template_id": "00000000-0000-0000-0000-000000000002",
        "dataset_id": "00000000-0000-0000-0000-000000000003",
        "metadata_revision": "a" * 64,
        "video_keys": ["front", "left", "right"],
    }
    assert len(BatchPrepare.model_validate({**base, "episode_indices": list(range(2000))}).episode_indices) == 2000
    with pytest.raises(ValidationError, match="묶음 64개"):
        BatchPrepare.model_validate({**base, "episode_indices": list(range(64 * 85 + 1))})
    with pytest.raises(ValidationError, match="요청 키"):
        BatchPrepare.model_validate({**base, "episode_indices": list(range(100)), "idempotency_key": "k" * 151})
    # One batch's worth allows a longer key.
    BatchPrepare.model_validate({**base, "episode_indices": list(range(85)), "idempotency_key": "k" * 160})


def test_group_of_batches_reviews_and_exports_as_one(three_episodes, monkeypatch):
    settings, database, _, dataset, profile, dispatcher = three_episodes
    context = three_episodes
    monkeypatch.setattr(workflow_contract, "MAX_BATCH_ITEMS", 2)  # one episode x 2 cameras
    template = _template(context)
    _, source = load_source(database, settings, dataset["id"])
    request = {
        "profile_id": profile["id"],
        "idempotency_key": "prepare-group",
        "template_id": template["id"],
        "dataset_id": dataset["id"],
        "fingerprint": source.segmentation_fingerprint,
        "episode_indices": [2, 0, 1],
        "video_keys": [TOP, SIDE],
        "same_camera_setup_confirmed": True,
    }
    progress = []
    ids = workflow.create_batch_group(
        database, dispatcher, settings, request, group_id=GROUP, source=source,
        on_batch=lambda done, total: progress.append((done, total)),
    )
    assert len(ids) == 3 and progress == [(1, 3), (2, 3), (3, 3)]
    # A retried preparation finds the same batches.
    assert workflow.create_batch_group(
        database, dispatcher, settings, request, group_id=GROUP, source=source
    ) == ids
    assert workflow.group_batch_ids(database, GROUP, profile["id"]) == ids
    rows = {row["id"]: row for row in workflow.list_batches(database, profile["id"], compact=True)}
    assert [(rows[i]["group_index"], rows[i]["episode_min"], rows[i]["group_size"]) for i in ids] == [
        (0, 0, 3), (1, 1, 3), (2, 2, 3),
    ]
    first = workflow.get_batch(database, ids[0], profile["id"])
    assert first["group_id"] == GROUP and first["group"]["item_count"] == 6
    assert "group" not in workflow.get_batch(database, ids[0], profile["id"], detail="summary")

    # Approve episodes 0 and 1 fully and only one camera of episode 2.
    for position, batch_id in enumerate(ids):
        for item in workflow.get_batch(database, batch_id, profile["id"])["items"]:
            result = _finish(context, item["preview_id"])
            if position < 2 or item["video_key"] == TOP:
                workflow.approve_item(
                    database, settings, batch_id, item["id"], profile["id"], result["recipe_hash"]
                )
    group = workflow.get_batch(database, ids[0], profile["id"])["group"]
    assert (group["approved_count"], group["approved_episode_count"], group["episode_count"]) == (5, 2, 3)

    client = _client(context)
    url = f"/api/v1/segmentation/batches/{ids[0]}/exports"
    base = {"profile_id": profile["id"], "output_name": "grouped", "scope": "group"}
    assert client.post(url, json={**base, "idempotency_key": "group-all"}).status_code == 409
    created = client.post(url, json={**base, "idempotency_key": "group-approved", "approved_only": True})
    assert created.status_code == 202, created.text
    payload = created.json()["payload"]
    assert payload["group_id"] == GROUP and payload["batch_ids"] == ids
    assert len(payload["preview_ids"]) == 4  # episodes 0 and 1, both cameras
    # The export job repeats every check with the files.
    assert workflow.verify_batch_export(database, settings, payload) == payload["preview_ids"]
    # Every batch of the group lists the export.
    for batch_id in ids:
        history = client.get(
            f"/api/v1/segmentation/batches/{batch_id}/exports", params={"profile_id": profile["id"]}
        ).json()
        assert [job["id"] for job in history] == [created.json()["id"]]
    # A batch without a group cannot export as one.
    single = workflow.create_batch(
        database, dispatcher, settings,
        workflow.BatchCreate.model_validate({**request, "idempotency_key": "single", "episode_indices": [0]}),
    )
    assert client.post(
        f"/api/v1/segmentation/batches/{single['id']}/exports",
        json={**base, "idempotency_key": "single-group"},
    ).status_code == 409


def test_approved_only_export_job_keeps_its_recorded_selection(three_episodes, monkeypatch):
    """Episodes approved while the export waits are not added; a recorded
    approval revoked meanwhile fails the job before any file is read."""
    settings, database, _, dataset, profile, dispatcher = three_episodes
    context = three_episodes
    monkeypatch.setattr(workflow_contract, "MAX_BATCH_ITEMS", 2)  # one episode x 2 cameras
    template = _template(context)
    _, source = load_source(database, settings, dataset["id"])
    request = {
        "profile_id": profile["id"],
        "idempotency_key": "prepare-recorded",
        "template_id": template["id"],
        "dataset_id": dataset["id"],
        "fingerprint": source.segmentation_fingerprint,
        "episode_indices": [0, 1, 2],
        "video_keys": [TOP, SIDE],
        "same_camera_setup_confirmed": True,
    }
    ids = workflow.create_batch_group(
        database, dispatcher, settings, request, group_id=GROUP, source=source
    )
    later = []
    for position, batch_id in enumerate(ids):
        for item in workflow.get_batch(database, batch_id, profile["id"])["items"]:
            result = _finish(context, item["preview_id"])
            if position < 2 or item["video_key"] == TOP:
                workflow.approve_item(
                    database, settings, batch_id, item["id"], profile["id"], result["recipe_hash"]
                )
            else:
                later.append((batch_id, item["id"], result["recipe_hash"]))
    created = _client(context).post(
        f"/api/v1/segmentation/batches/{ids[0]}/exports",
        json={
            "profile_id": profile["id"], "idempotency_key": "recorded", "output_name": "recorded",
            "scope": "group", "approved_only": True,
        },
    )
    assert created.status_code == 202, created.text
    payload = created.json()["payload"]
    assert len(payload["preview_ids"]) == 4  # episodes 0 and 1

    # The review goes on while the job waits: episode 2 is approved too.
    for batch_id, item_id, recipe in later:
        workflow.approve_item(database, settings, batch_id, item_id, profile["id"], recipe)
    assert workflow.verify_batch_export(database, settings, payload) == payload["preview_ids"]

    first = workflow.get_batch(database, ids[0], profile["id"])["items"][0]
    workflow.invalidate_item(database, ids[0], first["id"], profile["id"])
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        with pytest.raises(ValueError, match="승인이 해제"):
            workflow.verify_batch_export(database, settings, payload)


def test_prepare_job_splits_a_large_selection_into_a_group(three_episodes, monkeypatch):
    from datasetui.config import Settings
    from datasetui.jobs import run_registered_job
    from datasetui.segmentation.catalog import dataset_catalog

    settings, database, _, dataset, profile, dispatcher = three_episodes
    monkeypatch.setattr(workflow_contract, "MAX_BATCH_ITEMS", 2)
    monkeypatch.setattr(Settings, "from_env", classmethod(lambda cls: settings))
    monkeypatch.setattr("datasetui.queueing.RQDispatcher", lambda *args, **kwargs: dispatcher)
    template = _template(three_episodes)
    payload = BatchPrepare.model_validate(
        {
            "profile_id": profile["id"],
            "idempotency_key": "prepare-3",
            "template_id": template["id"],
            "dataset_id": dataset["id"],
            "metadata_revision": dataset_catalog(database, settings, dataset["id"])["metadata_revision"],
            "episode_indices": [1, 0, 2],
            "video_keys": [TOP, SIDE],
            "same_camera_setup_confirmed": True,
        }
    ).model_dump(mode="json")
    job, _ = database.create_job(
        kind="segmentation.batch_prepare", queue_name="io", profile_id=profile["id"],
        payload=payload, idempotency_key="prepare-3",
    )
    database.claim_job(job["id"], worker_id="io")

    result = run_registered_job(
        "segmentation.batch_prepare", payload, job_id=job["id"], worker_id="io"
    )

    assert result["group_id"] == job["id"] and len(result["batch_ids"]) == 3
    assert result["batch_id"] == result["batch_ids"][0]
    episodes = [
        [item["episode_index"] for item in workflow.get_batch(database, batch_id, profile["id"])["items"]]
        for batch_id in result["batch_ids"]
    ]
    assert episodes == [[0, 0], [1, 1], [2, 2]]
    progress = database.get_job(job["id"])["progress"]
    assert (progress["stage"], progress["completed"], progress["total"]) == ("register", 3, 3)
    # Six previews were queued, one per episode and camera.
    assert len([entry for entry in dispatcher.enqueued if entry[1] == "gpu"]) == 6
