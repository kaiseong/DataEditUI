"""Objects saved before meta/info.json changed, on an unchanged video."""

# ruff: noqa: F811
import hashlib
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from datasetui.database import RecipeRevisionMismatchError
from datasetui.segmentation import workspace
from datasetui.segmentation.candidates import validate_candidate_references
from datasetui.segmentation.catalog import selected_scope
from datasetui.segmentation.contract import RegionPrompt
from test_segmentation_workflows import context  # noqa: F401

KEY = "observation.images.top"


def _scope(context):
    _, _, _, dataset, profile, _ = context
    return dict(
        profile_id=profile["id"], dataset_id=dataset["id"], episode_index=0, video_key=KEY
    )


def _object(sample_id=None):
    prompt = dict(object_id=1, frame_index=1, target="protect", text="plug")
    if sample_id:
        prompt["selected_candidates"] = [dict(sample_id=sample_id, candidate_id="1-0")]
    else:
        prompt["points"] = [dict(x=0.5, y=0.5, label=1)]
    return dict(object_id=1, name="플러그", target="protect", prompts=[prompt])


def _save(context, objects, *, open_editor=True):
    settings, database, _, dataset, _, _ = context
    workspace.initialize(database)
    token = None
    if open_editor:
        # The editor asks for the episode camera before anything is saved.
        token = selected_scope(database, settings, dataset["id"], 0, KEY)["frame_token"]
    current = workspace.read_workspace(
        database, settings, workspace.WorkspaceScope(**_scope(context))
    )
    return token, current


def _write(context, current, objects):
    settings, database, *_ = context
    return workspace.save_workspace(
        database,
        settings,
        workspace.WorkspaceSave(
            **_scope(context),
            expected_revision=current["revision"],
            metadata_revision=current["metadata_revision"],
            objects=objects,
        ),
    )


def _change_info(root):
    path = root / "meta/info.json"
    info = json.loads(path.read_text())
    info["notes"] = "edited outside DatasetUI"
    path.write_text(json.dumps(info))


def _shorten_episode(root):
    path = root / "meta/episodes.jsonl"
    row = json.loads(path.read_text().splitlines()[0])
    row["length"] = 3
    path.write_text(json.dumps(row) + "\n")


def _candidate_sample(context, token):
    settings, database, _, dataset, profile, _ = context
    job, _ = database.create_job(
        kind="segmentation.sample",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={
            "spec": {
                "dataset_id": dataset["id"],
                "episode_index": 0,
                "video_key": KEY,
                "frame_index": 1,
                "frame_token": token,
                "prompts": [
                    {"object_id": 1, "frame_index": 1, "target": "protect", "text": "plug"}
                ],
            }
        },
        idempotency_key=f"sample-{token}",
    )
    folder = settings.jobs_root / "segmentation-samples" / job["id"]
    folder.mkdir(parents=True)
    (folder / "candidate-1-0.png").write_bytes(b"candidate mask")
    database.claim_job(job["id"], worker_id="test")
    database.succeed_job(
        job["id"],
        {
            "result_type": "segmentation.sample",
            "sample_id": job["id"],
            "candidates": [
                {
                    "candidate_id": "1-0",
                    "object_id": 1,
                    "detection_score": 0.9,
                    "artifact_name": "candidate-1-0.png",
                }
            ],
            "artifacts": {
                "candidate-1-0.png": hashlib.sha256(b"candidate mask").hexdigest()
            },
            "model_provenance": {
                "checkpoint_sha256": settings.sam3_checkpoint_sha256,
                "hint_policy": "instance-box-points-detection-score-v2",
            },
        },
        worker_id="test",
    )
    return job["id"]


def _rebind(context, revision, apply=False, settings=None):
    current_settings, database, *_ = context
    return workspace.rebind_workspace(
        database,
        settings or current_settings,
        workspace.WorkspaceRebind(
            **_scope(context), expected_revision=revision, apply=apply
        ),
    )


def test_stale_objects_are_kept_on_the_same_video(context):
    settings, database, root, *_ = context
    token, current = _save(context, [])
    sample_id = _candidate_sample(context, token)
    saved = _write(context, current, [_object(sample_id)])
    _change_info(root)
    key = workspace.WorkspaceScope(**_scope(context))
    stale = workspace.read_workspace(database, settings, key)
    assert stale["stale"] and stale["objects"] == saved["objects"]

    # Asking only answers; nothing is written.
    assert _rebind(context, 1) == {"compatible": True, "reason": None, "workspace": None}
    assert workspace.read_workspace(database, settings, key)["stale"]

    done = _rebind(context, 1, apply=True)
    assert done["compatible"] is True
    rebound = done["workspace"]
    assert rebound["revision"] == 2 and rebound["stale"] is False
    assert rebound["objects"] == saved["objects"]
    assert rebound["metadata_revision"] != saved["metadata_revision"]
    # The row under the old metadata is kept in the history, never only overwritten.
    with database.connect() as connection:
        history = connection.execute(
            "SELECT revision, metadata_revision, objects_json FROM segmentation_workspace_history"
        ).fetchall()
    assert [(row["revision"], row["metadata_revision"]) for row in history] == [
        (1, saved["metadata_revision"])
    ]
    assert json.loads(history[0]["objects_json"]) == saved["objects"]
    # A second rebind has nothing left to do and changes nothing.
    again = _rebind(context, 2, apply=True)
    assert again["workspace"]["revision"] == 2


def test_rebind_refuses_a_changed_or_unknown_video(context):
    settings, database, root, *_ = context
    _, current = _save(context, [])
    _write(context, current, [_object()])
    _change_info(root)
    _shorten_episode(root)
    answer = _rebind(context, 1, apply=True)
    assert answer["compatible"] is False and answer["workspace"] is None
    assert "프레임 수가 4개에서 3개로" in answer["reason"]
    key = workspace.WorkspaceScope(**_scope(context))
    assert workspace.read_workspace(database, settings, key)["revision"] == 1
    with pytest.raises(ValueError, match="다른 화면"):
        _rebind(context, 0)


def test_rebind_without_a_recorded_selection_is_refused(context):
    _, current = _save(context, [], open_editor=False)
    _write(context, current, [_object()])
    _change_info(context[2])
    answer = _rebind(context, 1, apply=True)
    assert answer["compatible"] is False
    assert "기록이 없어" in answer["reason"]


def test_rebind_and_old_candidates_follow_the_switch(context):
    settings, database, root, dataset, profile, _ = context
    token, current = _save(context, [])
    sample_id = _candidate_sample(context, token)
    _write(context, current, [_object(sample_id)])
    spec = SimpleNamespace(
        dataset_id=dataset["id"],
        episode_index=0,
        video_key=KEY,
        prompts=[RegionPrompt.model_validate(_object(sample_id)["prompts"][0])],
    )
    _change_info(root)
    # The candidate's frame is still the same picture: accepted.
    validate_candidate_references(database, settings, spec, profile["id"])
    off = replace(settings, segmentation_rebind_same_video=False)
    with pytest.raises(RecipeRevisionMismatchError):
        validate_candidate_references(database, off, spec, profile["id"])
    with pytest.raises(ValueError, match="다시 묶을 수 없습니다"):
        _rebind(context, 1, settings=off)
    # Once the episode's video range changes, the old candidate is refused again.
    _shorten_episode(root)
    with pytest.raises(RecipeRevisionMismatchError):
        validate_candidate_references(database, settings, spec, profile["id"])


def test_rebind_route(context):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from datasetui.api.segmentation_workflows import create_segmentation_workflow_router

    settings, database, root, _, _, dispatcher = context
    _, current = _save(context, [])
    _write(context, current, [_object()])
    _change_info(root)
    app = FastAPI()
    app.include_router(create_segmentation_workflow_router(database, dispatcher, settings))
    client = TestClient(app)
    body = {**_scope(context), "expected_revision": 1}
    answer = client.post("/api/v1/segmentation/workspace/rebind", json=body)
    assert answer.status_code == 200, answer.text
    assert answer.json() == {"compatible": True, "reason": None, "workspace": None}
    done = client.post(
        "/api/v1/segmentation/workspace/rebind", json={**body, "apply": True}
    ).json()
    assert done["workspace"]["revision"] == 2 and done["workspace"]["stale"] is False
    stale_again = client.post("/api/v1/segmentation/workspace/rebind", json=body)
    assert stale_again.status_code == 409  # revision 1 is no longer current
