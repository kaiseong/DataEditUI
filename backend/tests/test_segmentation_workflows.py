from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from datasetui.content_integrity import dataset_content_fingerprint
from datasetui.database import IdempotencyConflictError, RecipeRevisionMismatchError
from datasetui.queueing import RecordingDispatcher
from datasetui.api.segmentation_workflows import create_segmentation_workflow_router
from datasetui.segmentation.workflow_contract import BatchCreate, CameraTemplate, TemplateSave
from datasetui.segmentation import workflows as workflow
from datasetui.segmentation import workspace
from datasetui.transform_errors import RequestRefusedError
from test_segmentation import _registered


@pytest.fixture
def context(tmp_path):
    settings, database, root, dataset = _registered(tmp_path)
    checkpoint = tmp_path / "model.pt"
    checkpoint.write_bytes(b"fixture only")
    settings = replace(
        settings, sam3_checkpoint=checkpoint, sam3_checkpoint_sha256="a" * 64
    )
    profile = database.create_profile("Segmentation owner")
    dispatcher = RecordingDispatcher()
    workflow.initialize_segmentation_workflows(database)
    # The router creates both (create_segmentation_workflow_router).
    workspace.initialize(database)
    return settings, database, root, dataset, profile, dispatcher


def _template(context, *, wrist=False):
    settings, database, _, dataset, profile, _ = context
    cameras = [
        {
            "video_key": key,
            "camera_mode": "wrist" if wrist else "fixed",
            "prompts": [
                {
                    "frame_index": 1,
                    "target": "protect",
                    "text": "gripper",
                    "points": [{"x": 0.5, "y": 0.5}],
                    "box": [0.1, 0.1, 0.4, 0.4],
                }
            ],
            "corrections": [
                {
                    "frame_index": 1,
                    "target": "protect",
                    "radius": 0.1,
                    "points": [{"x": 0.2, "y": 0.2}],
                }
            ],
            "manual_regions": [{"box": [0.1, 0.2, 0.3, 0.4]}],
        }
        for key in ("observation.images.top", "observation.images.side")
    ]
    return workflow.save_template(
        database,
        settings,
        TemplateSave.model_validate(
            {
                "profile_id": profile["id"],
                "name": "Work area",
                "dataset_id": dataset["id"],
                "fingerprint": dataset["fingerprint"],
                "cameras": cameras,
            }
        ),
    )


def _request(context, template, **overrides):
    _, _, _, dataset, profile, _ = context
    return BatchCreate.model_validate(
        {
            "profile_id": profile["id"],
            "idempotency_key": "batch-1",
            "template_id": template["id"],
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "episode_indices": [0],
            "video_keys": ["observation.images.top", "observation.images.side"],
            "same_camera_setup_confirmed": True,
            **overrides,
        }
    )


def _batch(context, **overrides):
    settings, database, _, _, _, dispatcher = context
    template = _template(context)
    return workflow.create_batch(
        database, dispatcher, settings, _request(context, template, **overrides)
    )


def _finish(context, preview_id, *, selection_required=False, review_blocked=False, **extra):
    settings, database, _, dataset, _, _ = context
    root = settings.jobs_root / "segmentation" / preview_id
    root.mkdir(parents=True)
    (root / "manifest.json").write_text("{}")
    database.claim_job(preview_id, worker_id="test")
    result = {
        "preview_id": preview_id,
        "fingerprint": dataset["fingerprint"],
        "recipe_hash": hashlib.sha256(preview_id.encode()).hexdigest(),
        "artifact_fingerprint": dataset_content_fingerprint(root),
        "selection_required": selection_required,
        "review_blocked": review_blocked,
        **extra,
    }
    database.succeed_job(preview_id, result, worker_id="test")
    return result


def _approve_all(context, batch):
    settings, database, _, _, profile, _ = context
    for item in batch["items"]:
        result = _finish(context, item["preview_id"])
        workflow.approve_item(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            result["recipe_hash"],
        )
    return workflow.get_batch(database, batch["id"], profile["id"])


def test_templates_have_owner_boundaries_and_immutable_batch_snapshots(context):
    settings, database, _, _, profile, dispatcher = context
    template = _template(context)
    other = database.create_profile("Other")
    assert workflow.list_templates(database, other["id"]) == []
    with pytest.raises(FileNotFoundError):
        workflow.get_template(database, template["id"], other["id"])
    batch = workflow.create_batch(
        database, dispatcher, settings, _request(context, template)
    )
    updated = {
        key: value
        for key, value in template.items()
        if key not in {"id", "created_at", "updated_at", "archived_at"}
    }
    updated["name"] = "Changed template"
    workflow.save_template(
        database, settings, TemplateSave.model_validate(updated), template["id"]
    )
    assert (
        workflow.get_batch(database, batch["id"], profile["id"])["template_snapshot"][
            "name"
        ]
        == "Work area"
    )
    workflow.archive_template(database, template["id"], profile["id"])
    assert workflow.list_templates(database, profile["id"]) == []
    assert len(workflow.get_batch(database, batch["id"], profile["id"])["items"]) == 2
    with pytest.raises(FileNotFoundError):
        workflow.get_batch(database, batch["id"], other["id"])


def test_wrist_transfers_only_semantics_not_screen_coordinates(context):
    settings, database, _, _, _, dispatcher = context
    template = _template(context, wrist=True)
    batch = workflow.create_batch(
        database,
        dispatcher,
        settings,
        _request(context, template, same_camera_setup_confirmed=False),
    )
    for item in batch["items"]:
        spec = item["spec"]
        assert spec["camera_mode"] == "wrist"
        assert spec["render_mode"] == "black" and spec.get("background_base64") is None
        assert spec["manual_regions"] == [] and spec["corrections"] == []
        assert spec["prompts"][0]["frame_index"] == 0
        assert spec["prompts"][0]["points"] == [] and spec["prompts"][0]["box"] is None
        assert spec["prompts"][0]["text"] == "gripper"
    with pytest.raises(ValidationError):
        CameraTemplate.model_validate(
            {
                "video_key": "camera",
                "camera_mode": "wrist",
                "prompts": [
                    {"frame_index": 0, "target": "protect", "box": [0, 0, 1, 1]}
                ],
            }
        )


def test_wrist_reinitializes_one_semantic_prompt_per_corrected_object(context):
    settings, database, _, _, _, dispatcher = context
    template = _template(context, wrist=True)
    camera = template["cameras"][0]
    camera["prompts"][0]["object_id"] = 1
    camera["prompts"].append(
        {**camera["prompts"][0], "frame_index": 2, "points": [{"x": 0.9, "y": 0.9}]}
    )
    payload = {
        key: value
        for key, value in template.items()
        if key not in {"id", "created_at", "updated_at", "archived_at"}
    }
    saved = workflow.save_template(
        database, settings, TemplateSave.model_validate(payload), template["id"]
    )
    batch = workflow.create_batch(
        database,
        dispatcher,
        settings,
        _request(context, saved, same_camera_setup_confirmed=False),
    )
    prompts = batch["items"][0]["spec"]["prompts"]
    assert len(prompts) == 1
    assert prompts[0]["object_id"] == 1 and prompts[0]["frame_index"] == 0
    assert prompts[0]["points"] == [] and prompts[0]["box"] is None


def test_fixed_coordinates_require_explicit_matching_camera_setup(context):
    settings, database, _, _, _, dispatcher = context
    template = _template(context)
    with pytest.raises(ValueError, match="설치 위치"):
        workflow.create_batch(
            database,
            dispatcher,
            settings,
            _request(context, template, same_camera_setup_confirmed=False),
        )
    assert database.list_jobs() == []
    batch = workflow.create_batch(
        database, dispatcher, settings, _request(context, template)
    )
    assert batch["items"][0]["spec"]["manual_regions"]
    assert batch["items"][0]["spec"]["prompts"][0]["frame_index"] == 1


def test_batch_limits_finite_unique_selection_and_frame_bounds(context):
    settings, database, _, _, _, dispatcher = context
    template = _template(context)
    for changes in (
        {"episode_indices": [0, 0]},
        {"video_keys": ["camera", "camera"]},
        {"episode_indices": list(range(129))},
        {"episode_indices": [-1]},
        {"episode_indices": [0.1]},
    ):
        with pytest.raises(ValidationError):
            _request(context, template, **changes)
    with pytest.raises(RequestRefusedError, match="원본에 없는 에피소드 2를"):
        workflow.create_batch(
            database,
            dispatcher,
            settings,
            _request(context, template, episode_indices=[2]),
        )
    with pytest.raises(RequestRefusedError, match="템플릿에 카메라 unknown의 설정이 없습니다"):
        workflow.create_batch(
            database,
            dispatcher,
            settings,
            _request(context, template, video_keys=["unknown"]),
        )
    with pytest.raises(ValidationError):
        CameraTemplate.model_validate(
            {
                "video_key": "camera",
                "camera_mode": "fixed",
                "prompts": [
                    {
                        "frame_index": 0,
                        "target": "protect",
                        "points": [{"x": float("nan"), "y": 0}],
                    }
                ],
            }
        )


def test_dispatch_failure_is_visible_and_recovery_does_not_duplicate_or_resurrect(
    context,
):
    settings, database, _, _, profile, dispatcher = context
    template = _template(context)
    dispatcher.available = False
    request = _request(context, template)
    batch = workflow.create_batch(database, dispatcher, settings, request)
    ids = [item["preview_id"] for item in batch["items"]]
    assert len(set(ids)) == 2 and len(database.list_jobs()) == 2
    assert all(item["dispatch_error"] for item in batch["items"])
    database.request_job_cancellation(ids[0], profile_id=profile["id"])
    dispatcher.available = True
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    retried = workflow.create_batch(database, dispatcher, settings, request)
    assert [item["preview_id"] for item in retried["items"]] == ids
    assert retried["items"][0]["job_status"] == "cancelled"
    assert dispatcher.enqueued == [(ids[1], "gpu")]
    assert len(database.list_jobs()) == 2
    assert not retried["ready_to_export"]
    with pytest.raises(IdempotencyConflictError):
        workflow.create_batch(
            database,
            dispatcher,
            settings,
            _request(context, template, video_keys=["observation.images.top"]),
        )


def test_recovery_finds_job_created_before_batch_item_link(context):
    settings, database, _, _, profile, dispatcher = context
    batch = _batch(context)
    item = batch["items"][0]
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batch_items SET preview_id=NULL WHERE id=?",
            (item["id"],),
        )
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    result = workflow.get_batch(database, batch["id"], profile["id"])
    assert result["items"][0]["preview_id"] == item["preview_id"]
    assert len(database.list_jobs()) == 2


def _recovery_state(database, batch_id):
    with database.connect() as connection:
        row = connection.execute(
            "SELECT recovery_failures,recovery_retry_at FROM segmentation_batches WHERE id=?",
            (batch_id,),
        ).fetchone()
    return row["recovery_failures"], row["recovery_retry_at"]


def _counted_dispatch(monkeypatch):
    calls: list[str] = []
    original = workflow.dispatch_batch

    def counted(database, dispatcher, settings, batch_id, profile_id):
        calls.append(batch_id)
        return original(database, dispatcher, settings, batch_id, profile_id)

    monkeypatch.setattr(workflow, "dispatch_batch", counted)
    return calls


def test_recovery_backs_off_a_changed_source_until_the_owner_retries(
    context, monkeypatch
):
    """A batch that cannot be queued is re-checked after 5 s, 1 min,
    then every 10 min, not every 5 s; the owner's retry starts again."""
    settings, database, root, _, profile, dispatcher = context
    dispatcher.available = False
    batch = _batch(context)
    dispatcher.available = True
    readme = (root / "README.md").read_bytes()
    (root / "README.md").write_text("changed source")
    calls = _counted_dispatch(monkeypatch)

    delays = []
    for failures in (1, 2, 3, 4):
        before = workflow.utc_now()
        workflow.recover_segmentation_batches(database, dispatcher, settings)
        count, retry_at = _recovery_state(database, batch["id"])
        assert (len(calls), count) == (failures, failures)
        assert retry_at > before
        # Waiting: the next cycle does not read the source again.
        workflow.recover_segmentation_batches(database, dispatcher, settings)
        assert len(calls) == failures
        delays.append(retry_at)
        with database.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batches SET recovery_retry_at=? WHERE id=?",
                ("2000-01-01T00:00:00.000Z", batch["id"]),
            )
    shown = workflow.get_batch(database, batch["id"], profile["id"])
    assert all(item["dispatch_error"] for item in shown["items"])
    assert dispatcher.enqueued == []

    workflow.resume_batch(database, batch["id"], profile["id"])
    assert _recovery_state(database, batch["id"]) == (0, None)
    (root / "README.md").write_bytes(readme)
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert _recovery_state(database, batch["id"]) == (0, None)
    assert len(dispatcher.enqueued) == 2


def test_recovery_backoff_grows_to_ten_minutes(context):
    settings, database, _, _, _, dispatcher = context
    dispatcher.available = False
    batch = _batch(context)
    seen = []
    for _ in range(4):
        with database.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batches SET recovery_retry_at=NULL WHERE id=?",
                (batch["id"],),
            )
        start = datetime.now(timezone.utc)
        workflow.recover_segmentation_batches(database, dispatcher, settings)
        _, retry_at = _recovery_state(database, batch["id"])
        waited = datetime.fromisoformat(retry_at.replace("Z", "+00:00")) - start
        seen.append(round(waited.total_seconds()))
    # Queue still unavailable: counted as a failed attempt, not an exception.
    assert seen == [5, 60, 600, 600]
    dispatcher.available = True
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batches SET recovery_retry_at=NULL WHERE id=?",
            (batch["id"],),
        )
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert _recovery_state(database, batch["id"]) == (0, None)
    assert len(dispatcher.enqueued) == 2


def test_owner_retry_during_a_recovery_attempt_restarts_the_waits(context, monkeypatch):
    """The wait after a failed attempt follows the failure count stored when the
    attempt ends: an owner's retry during the attempt is followed by the
    shortest wait, not by the one the count read before the attempt implied."""
    settings, database, _, _, _, dispatcher = context
    dispatcher.available = False
    batch = _batch(context)

    def attempt():
        with database.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batches SET recovery_retry_at=NULL WHERE id=?",
                (batch["id"],),
            )
        start = datetime.now(timezone.utc)
        workflow.recover_segmentation_batches(database, dispatcher, settings)
        count, retry_at = _recovery_state(database, batch["id"])
        waited = datetime.fromisoformat(retry_at.replace("Z", "+00:00")) - start
        return count, round(waited.total_seconds())

    assert [attempt(), attempt()] == [(1, 5), (2, 60)]
    original = workflow.dispatch_batch

    def retried_meanwhile(database, dispatcher, settings, batch_id, profile_id):
        # The owner presses "대기열 등록 재시도" while the attempt runs.
        workflow.resume_batch(database, batch_id, profile_id)
        return original(database, dispatcher, settings, batch_id, profile_id)

    monkeypatch.setattr(workflow, "dispatch_batch", retried_meanwhile)
    assert attempt() == (1, 5)


def test_recovery_skips_a_source_the_registry_shows_as_changed(context, monkeypatch):
    settings, database, _, dataset, profile, dispatcher = context
    dispatcher.available = False
    batch = _batch(context)
    dispatcher.available = True
    calls = _counted_dispatch(monkeypatch)
    registered = database.get_dataset(dataset["id"])["fingerprint"]
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", ("f" * 64, dataset["id"])
        )
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert calls == [] and _recovery_state(database, batch["id"]) == (0, None)
    # Still listed and shown, as changed.
    assert workflow.get_batch(database, batch["id"], profile["id"])["source_stale"]
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", (registered, dataset["id"])
        )
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert calls == [batch["id"]] and len(dispatcher.enqueued) == 2


def test_stale_source_rejects_template_batch_and_export(context):
    settings, database, root, _, profile, dispatcher = context
    batch = _approve_all(context, _batch(context))
    (root / "README.md").write_text("changed source")
    with pytest.raises(RecipeRevisionMismatchError):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])
    with pytest.raises(RecipeRevisionMismatchError):
        workflow.dispatch_batch(
            database, dispatcher, settings, batch["id"], profile["id"]
        )
    with pytest.raises(RecipeRevisionMismatchError):
        _template(context)


def test_export_requires_every_approval_and_worker_rechecks_invalidation(context):
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    first = batch["items"][0]
    result = _finish(context, first["preview_id"])
    workflow.approve_item(
        database,
        settings,
        batch["id"],
        first["id"],
        profile["id"],
        result["recipe_hash"],
    )
    with pytest.raises(ValueError, match="모든 결과"):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])
    second = batch["items"][1]
    result = _finish(context, second["preview_id"])
    workflow.approve_item(
        database,
        settings,
        batch["id"],
        second["id"],
        profile["id"],
        result["recipe_hash"],
    )
    ids, hashes = workflow.verify_batch_approvals(
        database, settings, batch["id"], profile["id"]
    )
    payload = {
        "profile_id": profile["id"],
        "batch_id": batch["id"],
        "output_name": "segmented",
        "preview_ids": ids,
        "approval_hashes": hashes,
    }
    assert workflow.verify_batch_export(database, settings, payload) == ids
    workflow.invalidate_item(database, batch["id"], first["id"], profile["id"])
    with pytest.raises(ValueError):
        workflow.verify_batch_export(database, settings, payload)


def test_export_check_hashes_previews_in_child_processes(context, monkeypatch):
    """The export job's preview check reads several previews at once, each in
    a child process, and still finds a changed preview."""
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    ids, hashes = workflow.verify_batch_approvals(
        database, settings, batch["id"], profile["id"], verify_files=False
    )
    payload = {
        "profile_id": profile["id"],
        "batch_id": batch["id"],
        "output_name": "segmented",
        "preview_ids": ids,
        "approval_hashes": hashes,
    }
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "2")
    assert workflow.verify_batch_export(database, settings, payload) == ids
    (settings.jobs_root / "segmentation" / ids[1] / "extra.png").write_bytes(b"x")
    with pytest.raises(ValueError, match="미리보기 파일이 변경"):
        workflow.verify_batch_export(database, settings, payload)


def test_candidates_require_explicit_selection_before_approval(context):
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    item = batch["items"][0]
    result = _finish(context, item["preview_id"], selection_required=True)
    with pytest.raises(ValueError, match="객체 후보"):
        workflow.approve_item(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            result["recipe_hash"],
        )


def test_empty_clip_cannot_be_batch_approved_or_marked_export_ready(context):
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    item = batch["items"][0]
    result = _finish(context, item["preview_id"], review_blocked=True)
    with pytest.raises(ValueError, match="비어"):
        workflow.approve_item(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            result["recipe_hash"],
        )
    # Even a persisted approval of such an item must remain invalid on reads and export.
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batch_items SET approved_at='earlier',approved_token_hash=?,approved_recipe_hash=?,approved_artifact_fingerprint=? WHERE id=?",
            (
                "a" * 64,
                result["recipe_hash"],
                result["artifact_fingerprint"],
                item["id"],
            ),
        )
    reviewed = workflow.get_batch(database, batch["id"], profile["id"])
    assert reviewed["items"][0]["review_status"] == "pending"
    assert not reviewed["ready_to_export"]
    with pytest.raises(ValueError, match="변경"):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])


def test_preview_binding_ownership_scope_and_approval_reset(context):
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    item = batch["items"][0]
    other = database.create_profile("Other owner")
    spec = item["spec"]
    unrelated, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=other["id"],
        payload={"spec": spec},
        idempotency_key="other",
    )
    with pytest.raises(ValueError, match="동일 프로필"):
        workflow.bind_preview(
            database, settings, batch["id"], item["id"], profile["id"], unrelated["id"]
        )
    with pytest.raises(ValueError):
        workflow.bind_preview(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            batch["items"][1]["preview_id"],
        )
    edited, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={
            "spec": {
                **spec,
                "source_preview_id": item["preview_id"],
                "selected_candidate_ids": ["0-1"],
            }
        },
        idempotency_key="edited",
    )
    bound = workflow.bind_preview(
        database, settings, batch["id"], item["id"], profile["id"], edited["id"]
    )
    assert not bound["ready_to_export"]
    assert bound["items"][0]["review_status"] == "pending"
    assert bound["items"][0]["spec"]["selected_candidate_ids"] == ["0-1"]


def test_tampered_artifacts_and_missing_selection_fail_closed(context):
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    item = batch["items"][0]
    path = settings.jobs_root / "segmentation" / item["preview_id"] / "manifest.json"
    path.write_text("changed")
    with pytest.raises(ValueError, match="변경"):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])
    with database.connect() as connection:
        connection.execute(
            "DELETE FROM segmentation_batch_items WHERE id=?", (item["id"],)
        )
    with pytest.raises(ValueError, match="모든 에피소드"):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])


def test_batch_export_checks_and_export_report_to_one_plan(context, monkeypatch):
    """A batch export's source and approval checks are the first step
    of the export's whole-job plan, so the bar keeps its place between them."""
    import datasetui.segmentation.export as export
    from datasetui.config import Settings
    from datasetui.jobs import run_registered_job

    settings, database, _, _, profile, dispatcher = context
    app = FastAPI()
    app.include_router(
        create_segmentation_workflow_router(database, dispatcher, settings)
    )
    batch = _approve_all(context, _batch(context))
    job = TestClient(app).post(
        f"/api/v1/segmentation/batches/{batch['id']}/exports",
        json={
            "profile_id": profile["id"],
            "idempotency_key": "plan",
            "output_name": "plan",
            "edge_margin_px": 2,
        },
    ).json()
    database.claim_job(job["id"], worker_id="io")
    events: list[dict] = []
    seen: dict[str, object] = {}
    monkeypatch.setattr(Settings, "from_env", classmethod(lambda cls: settings))
    monkeypatch.setattr(
        export, "JobProgressReporter", lambda *args, **kwargs: events.append
    )

    def checked(database, settings, payload, *, on_progress=None):
        seen["checks"] = on_progress
        on_progress({"stage": "verify", "completed": 5, "total": 10, "unit": "bytes"})
        return payload["preview_ids"]

    def exported(*args, progress=None, **kwargs):
        seen["export"] = progress
        seen["margin"] = kwargs["edge_margin_px"]
        progress({"stage": "video", "completed": 1, "total": 2, "unit": "frames"})
        return {"dataset_id": "out"}

    monkeypatch.setattr(workflow, "verify_batch_export", checked)
    monkeypatch.setattr(export, "export_preview", exported)
    run_registered_job(
        "segmentation.batch_export",
        database.get_job(job["id"])["payload"],
        job_id=job["id"],
        worker_id="io",
    )
    assert seen["checks"] is seen["export"]
    assert seen["margin"] == 2  # the export option reaches the encoder
    checks, encoding = events
    assert 0 < checks["overall"] < encoding["overall"] < 1


def test_api_export_is_one_job_for_entire_selection_and_idempotent(context):
    settings, database, _, _, profile, dispatcher = context
    app = FastAPI()
    app.include_router(
        create_segmentation_workflow_router(database, dispatcher, settings)
    )
    client = TestClient(app)
    batch = _approve_all(context, _batch(context))
    payload = {
        "profile_id": profile["id"],
        "idempotency_key": "export-one",
        "output_name": "black-scenes",
    }
    url = f"/api/v1/segmentation/batches/{batch['id']}/exports"
    response = client.post(url, json=payload)
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["kind"] == "segmentation.batch_export"
    actual = database.get_job(job["id"])
    assert len(actual["payload"]["preview_ids"]) == 2
    assert actual["payload"]["recompute_statistics"] is False
    assert actual["payload"]["episodes"] == "processed"  # only the batch's episodes by default
    assert actual["payload"]["include_annotations"] is False
    assert actual["payload"]["background"] == "preview"
    assert actual["payload"]["edge_margin_px"] is None  # each preview's own margin
    assert client.post(url, json=payload).json()["id"] == job["id"]
    assert client.post(url, json={**payload, "output_name": "other"}).status_code == 409
    assert client.post(url, json={**payload, "episodes": "all"}).status_code == 409
    assert client.post(url, json={**payload, "background": "white"}).status_code == 409
    assert client.post(url, json={**payload, "idempotency_key": "export-green", "background": "green"}).status_code == 422
    white = client.post(url, json={**payload, "idempotency_key": "export-white", "background": "white"})
    assert white.status_code == 202, white.text
    assert database.get_job(white.json()["id"])["payload"]["background"] == "white"
    gray = client.post(url, json={**payload, "idempotency_key": "export-gray", "background": "gray"})
    assert gray.status_code == 202, gray.text
    # One edge margin for every preview: another export of the same approvals.
    assert client.post(url, json={**payload, "edge_margin_px": 2}).status_code == 409
    for bad in (-1, 65, "2", 2.5):
        assert client.post(url, json={**payload, "idempotency_key": f"export-margin-{bad}", "edge_margin_px": bad}).status_code == 422
    margin = client.post(url, json={**payload, "idempotency_key": "export-margin", "edge_margin_px": 2})
    assert margin.status_code == 202, margin.text
    assert database.get_job(margin.json()["id"])["payload"]["edge_margin_px"] == 2
    assert client.post(url, json={**payload, "idempotency_key": "export-margin", "edge_margin_px": 2}).json()["id"] == margin.json()["id"]
    # Annotations are a different export of the same selection; they need the
    # processed-only writer, which rewrites episode data.
    assert client.post(url, json={**payload, "include_annotations": True}).status_code == 409
    assert (
        client.post(
            url,
            json={**payload, "idempotency_key": "export-all-annotated", "episodes": "all", "include_annotations": True},
        ).status_code
        == 422
    )
    annotated = client.post(
        url, json={**payload, "idempotency_key": "export-annotated", "include_annotations": True}
    )
    assert annotated.status_code == 202, annotated.text
    assert database.get_job(annotated.json()["id"])["payload"]["include_annotations"] is True
    from datasetui.segmentation.workflow_contract import BatchExportPayload

    queued_before = {k: v for k, v in actual["payload"].items() if k != "episodes"}
    assert BatchExportPayload.model_validate(queued_before).episodes == "all"
    assert (
        client.get(
            f"/api/v1/segmentation/batches/{batch['id']}",
            params={"profile_id": str(uuid4())},
        ).status_code
        == 404
    )


def test_api_dispatch_failure_returns_visible_batch_not_partial_success(context):
    settings, database, _, _, profile, dispatcher = context
    app = FastAPI()
    app.include_router(
        create_segmentation_workflow_router(database, dispatcher, settings)
    )
    client = TestClient(app)
    template = _template(context)
    dispatcher.available = False
    request = _request(context, template)
    response = client.post(
        "/api/v1/segmentation/batches", json=request.model_dump(mode="json")
    )
    assert response.status_code == 202, response.text
    assert len(response.json()["items"]) == 2
    assert all(item["dispatch_error"] for item in response.json()["items"])
    assert (
        len(
            client.get(
                "/api/v1/segmentation/batches", params={"profile_id": profile["id"]}
            ).json()["batches"]
        )
        == 1
    )


def test_partial_enqueue_ack_loss_recovers_same_jobs(context, monkeypatch):
    settings, database, _, _, profile, dispatcher = context
    original = RecordingDispatcher.enqueue
    calls = 0

    def ack_lost(self, **kwargs):
        nonlocal calls
        original(self, **kwargs)
        calls += 1
        if calls == 1:
            raise ConnectionError("acknowledgement lost after enqueue")

    monkeypatch.setattr(RecordingDispatcher, "enqueue", ack_lost)
    batch = _batch(context)
    ids = [item["preview_id"] for item in batch["items"]]
    assert batch["items"][0]["dispatch_error"]
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert len(database.list_jobs()) == len(dispatcher.enqueued) == 2
    assert [
        item["preview_id"]
        for item in workflow.get_batch(database, batch["id"], profile["id"])["items"]
    ] == ids


def test_failed_jobs_remain_required_and_can_be_explicitly_replaced(context):
    settings, database, _, _, profile, dispatcher = context
    batch = _batch(context)
    item = batch["items"][0]
    database.claim_job(item["preview_id"], worker_id="test")
    database.fail_job(
        item["preview_id"], "test_failure", "test failure", worker_id="test"
    )
    workflow.dispatch_batch(database, dispatcher, settings, batch["id"], profile["id"])
    assert database.get_job(item["preview_id"])["status"] == "failed"
    with pytest.raises(ValueError):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])
    with pytest.raises(ValueError):
        workflow.bind_preview(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            item["preview_id"],
        )


def test_rebind_and_reapproval_invalidate_queued_export_snapshot(context):
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    ids, hashes = workflow.verify_batch_approvals(
        database, settings, batch["id"], profile["id"]
    )
    payload = {
        "profile_id": profile["id"],
        "batch_id": batch["id"],
        "output_name": "scene",
        "preview_ids": ids,
        "approval_hashes": hashes,
    }
    first = batch["items"][0]
    rerender, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={"spec": first["spec"]},
        idempotency_key="rerender",
    )
    workflow.bind_preview(
        database, settings, batch["id"], first["id"], profile["id"], rerender["id"]
    )
    result = _finish(context, rerender["id"])
    workflow.approve_item(
        database,
        settings,
        batch["id"],
        first["id"],
        profile["id"],
        result["recipe_hash"],
    )
    assert workflow.get_batch(database, batch["id"], profile["id"])["ready_to_export"]
    with pytest.raises(ValueError, match="등록 후"):
        workflow.verify_batch_export(database, settings, payload)


def test_template_and_expanded_batch_byte_budgets(context, monkeypatch):
    from datasetui.segmentation import workflow_contract as segmentation_workflow_contract

    settings, database, _, _, _, dispatcher = context
    template = _template(context)
    monkeypatch.setattr(segmentation_workflow_contract, "MAX_TEMPLATE_BYTES", 10)
    with pytest.raises(ValidationError, match="MiB"):
        _template(context)
    monkeypatch.setattr(workflow, "MAX_BATCH_SPEC_BYTES", 10)
    with pytest.raises(ValueError, match="MiB"):
        workflow.create_batch(
            database, dispatcher, settings, _request(context, template)
        )
    assert database.list_jobs() == []


def test_metadata_only_registry_marker_is_distinct_from_content_revision(context):
    settings, database, root, dataset, profile, _ = context
    marker = hashlib.sha256((root / "meta/info.json").read_bytes()).hexdigest()
    assert marker != dataset["fingerprint"]
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", (marker, dataset["id"])
        )
    batch = _approve_all(context, _batch(context))
    assert batch["fingerprint"] == dataset["fingerprint"]
    assert not batch["source_stale"] and batch["ready_to_export"]
    assert (
        len(
            workflow.verify_batch_approvals(
                database, settings, batch["id"], profile["id"]
            )[0]
        )
        == 2
    )


def test_approval_drift_marks_review_pending_even_before_export(context):
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batch_items SET approved_artifact_fingerprint=? WHERE id=?",
            ("f" * 64, batch["items"][0]["id"]),
        )
    assert not workflow.get_batch(database, batch["id"], profile["id"])[
        "ready_to_export"
    ]
    with pytest.raises(ValueError):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])


def test_independent_batches_can_review_same_preview_without_revoking_each_other(
    context,
):
    settings, database, _, _, profile, dispatcher = context
    first = _approve_all(context, _batch(context))
    template = _template(context)
    second = workflow.create_batch(
        database,
        dispatcher,
        settings,
        _request(context, template, idempotency_key="batch-two"),
    )
    for original, target in zip(first["items"], second["items"], strict=True):
        workflow.bind_preview(
            database,
            settings,
            second["id"],
            target["id"],
            profile["id"],
            original["preview_id"],
        )
        workflow.approve_item(
            database,
            settings,
            second["id"],
            target["id"],
            profile["id"],
            original["result"]["recipe_hash"],
        )
    assert workflow.get_batch(database, first["id"], profile["id"])["ready_to_export"]
    assert workflow.get_batch(database, second["id"], profile["id"])["ready_to_export"]
    first_ids, first_hashes = workflow.verify_batch_approvals(
        database, settings, first["id"], profile["id"]
    )
    second_ids, second_hashes = workflow.verify_batch_approvals(
        database, settings, second["id"], profile["id"]
    )
    assert first_ids == second_ids and first_hashes != second_hashes
    workflow.invalidate_item(
        database, second["id"], second["items"][0]["id"], profile["id"]
    )
    assert workflow.get_batch(database, first["id"], profile["id"])["ready_to_export"]


def test_invalidation_during_expensive_verification_fails_closed(context, monkeypatch):
    from datasetui.segmentation import preview as segmentation_api

    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    original = segmentation_api.verified_preview
    invalidated = False

    def verify_then_edit(*args, **kwargs):
        nonlocal invalidated
        result = original(*args, **kwargs)
        if not invalidated:
            invalidated = True
            workflow.invalidate_item(
                database, batch["id"], batch["items"][0]["id"], profile["id"]
            )
        return result

    monkeypatch.setattr(segmentation_api, "verified_preview", verify_then_edit)
    with pytest.raises(ValueError, match="검증 중"):
        workflow.verify_batch_approvals(database, settings, batch["id"], profile["id"])


def test_fixed_manual_only_template_batches_without_model_but_wrist_rejects(context):
    settings, database, _, dataset, profile, dispatcher = context
    settings = replace(settings, sam3_checkpoint=None, sam3_checkpoint_sha256="")
    camera = {
        "video_key": "observation.images.top",
        "camera_mode": "fixed",
        "manual_regions": [{"box": [0, 0, 0.5, 0.5]}],
    }
    template = workflow.save_template(
        database,
        settings,
        TemplateSave.model_validate(
            {
                "profile_id": profile["id"],
                "dataset_id": dataset["id"],
                "fingerprint": dataset["fingerprint"],
                "name": "Manual protected work area",
                "cameras": [camera],
            }
        ),
    )
    app = FastAPI()
    app.include_router(
        create_segmentation_workflow_router(database, dispatcher, settings)
    )
    request = _request(context, template, video_keys=[camera["video_key"]])
    response = TestClient(app).post(
        "/api/v1/segmentation/batches", json=request.model_dump(mode="json")
    )
    assert response.status_code == 202, response.text
    assert response.json()["items"][0]["spec"]["prompts"] == []
    assert (
        database.get_job(response.json()["items"][0]["preview_id"])["queue_name"]
        == "io"
    )
    with pytest.raises(ValidationError, match="손목"):
        CameraTemplate.model_validate({**camera, "camera_mode": "wrist"})


def test_selection_token_preview_binds_by_resolved_fingerprint(context):
    """AUGMENT corrections are submitted with a selection token, not a fingerprint."""
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    item = batch["items"][0]

    def pending_job(key):
        spec = {**item["spec"], "fingerprint": None, "frame_token": str(uuid4())}
        job, _ = database.create_job(
            kind="segmentation.preview",
            queue_name="gpu",
            profile_id=profile["id"],
            payload={"spec": spec},
            idempotency_key=key,
        )
        return job

    queued = pending_job("pending-queued")
    workflow.bind_preview(
        database, settings, batch["id"], item["id"], profile["id"], queued["id"]
    )
    finished = pending_job("pending-finished")
    _finish(context, finished["id"])
    bound = workflow.bind_preview(
        database, settings, batch["id"], item["id"], profile["id"], finished["id"]
    )
    assert bound["items"][0]["preview_id"] == finished["id"]
    result = database.get_job(finished["id"])["result"]
    approved = workflow.approve_item(
        database, settings, batch["id"], item["id"], profile["id"], result["recipe_hash"]
    )
    assert approved["batch"]["items"][0]["review_status"] == "approved"

    other = pending_job("pending-other-source")
    database.claim_job(other["id"], worker_id="test")
    root = settings.jobs_root / "segmentation" / other["id"]
    root.mkdir(parents=True)
    database.succeed_job(
        other["id"],
        {
            "preview_id": other["id"],
            "fingerprint": "f" * 64,
            "recipe_hash": "e" * 64,
            "artifact_fingerprint": dataset_content_fingerprint(root),
        },
        worker_id="test",
    )
    with pytest.raises(ValueError, match="동일 프로필"):
        workflow.bind_preview(
            database, settings, batch["id"], item["id"], profile["id"], other["id"]
        )


def test_text_redetection_keeps_source_episode_and_reports_dropped_objects(context):
    _, _, _, dataset, profile, _ = context
    camera = CameraTemplate.model_validate(
        {
            "video_key": "observation.images.top",
            "camera_mode": "fixed",
            "mode": "object_selection",
            "reuse_policy": "text_by_default",
            "source_episode_index": 0,
            "prompts": [
                {"object_id": 1, "frame_index": 1, "target": "protect", "text": "board"},
                {
                    "object_id": 2,
                    "frame_index": 1,
                    "target": "replace",
                    "box": [0.1, 0.1, 0.3, 0.3],
                },
            ],
        }
    ).model_dump(mode="json")
    payload = BatchCreate.model_validate(
        {
            "profile_id": profile["id"],
            "idempotency_key": "redetect",
            "template_id": str(uuid4()),
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "episode_indices": [0, 1],
            "video_keys": ["observation.images.top"],
        }
    )
    source = workflow._instantiate_camera(camera, payload, 0)
    other = workflow._instantiate_camera(camera, payload, 1)
    assert {p["object_id"] for p in source["prompts"]} == {1, 2}
    assert source["prompts"][0]["frame_index"] == 1
    assert {p["object_id"] for p in other["prompts"]} == {1}
    [warning] = workflow.reuse_warnings(
        {"cameras": [camera]}, payload.model_dump(mode="json")
    )
    assert "객체 2" in warning and "observation.images.top" in warning
    assert not workflow.reuse_warnings(
        {"cameras": [camera]},
        {**payload.model_dump(mode="json"), "same_camera_setup_confirmed": True},
    )


def test_template_edge_margin_reaches_every_batch_spec(context):
    _, _, _, dataset, profile, _ = context
    template = {
        "video_key": "observation.images.top",
        "camera_mode": "wrist",
        "mode": "object_selection",
        "prompts": [{"object_id": 1, "frame_index": 0, "target": "protect", "text": "arm"}],
    }
    payload = BatchCreate.model_validate(
        {
            "profile_id": profile["id"],
            "idempotency_key": "margin",
            "template_id": str(uuid4()),
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "episode_indices": [0],
            "video_keys": ["observation.images.top"],
        }
    )
    plain = CameraTemplate.model_validate(template).model_dump(mode="json")
    assert "edge_margin_px" not in plain
    assert "edge_margin_px" not in workflow._instantiate_camera(plain, payload, 0)
    wide = CameraTemplate.model_validate({**template, "edge_margin_px": 5}).model_dump(
        mode="json"
    )
    assert workflow._instantiate_camera(wide, payload, 0)["edge_margin_px"] == 5


def _candidate(candidate_id, object_id, **extra):
    return {
        "candidate_id": candidate_id,
        "object_id": object_id,
        "target": "protect",
        "frame_index": 0,
        "area_pixels": 100,
        "artifact_name": f"candidate-{candidate_id}.png",
        "requires_selection": True,
        **extra,
    }


def test_confirm_queue_lists_unresolved_text_objects_with_ranked_candidates(context):
    settings, database, _, _, profile, _ = context
    batch = _batch(context)
    first, second = batch["items"]
    _finish(
        context,
        first["preview_id"],
        selection_required=True,
        frame_count=10,
        candidates=[
            _candidate("1-3", 1, frame_index=4, area_pixels=500, detection_score=0.4, visible_ranges=[[0, 9]]),
            _candidate("1-7", 1, frame_index=6, area_pixels=900, detection_score=0.8, late_track=True, first_visible_frame=6),
            _candidate("2-1", 2, auto_selected=True),            # decided by auto_select: not queued
            _candidate("2-4", 2, detection_score=0.2),           # the same object's runner-up: still not queued
            _candidate("3-1", 3, requires_selection=False),      # a geometry object: never queued
        ],
    )
    _finish(context, second["preview_id"])                      # resolved episode: not queued
    queue = workflow.confirm_queue(database, batch["id"], profile["id"])
    assert queue["batch_id"] == batch["id"] and queue["total_objects"] == 1
    [item] = queue["items"]
    assert item["item_id"] == first["id"] and item["preview_id"] == first["preview_id"]
    assert item["episode_index"] == first["episode_index"] and item["video_key"] == first["video_key"]
    [obj] = item["objects"]
    assert obj["object_id"] == 1 and obj["target"] == "protect"
    assert [c["candidate_id"] for c in obj["candidates"]] == ["1-7", "1-3"]   # score, then size
    best = obj["candidates"][0]
    assert best["frame_index"] == 6 and best["late_track"] and best["first_visible_frame"] == 6
    assert best["thumbnail"] == (
        f"/api/v1/segmentation/previews/{first['preview_id']}/candidates/1-7/thumbnail?frame_index=6"
    )
    assert obj["name"] is None   # nothing saved for the object: the UI shows its words
    other = database.create_profile("Other")
    with pytest.raises(FileNotFoundError):
        workflow.confirm_queue(database, batch["id"], other["id"])


def _saved_objects(context, episode_index, video_key, names):
    _, database, _, dataset, profile, _ = context
    objects = [
        {"object_id": object_id, "name": name, "target": "protect", "prompts": [], "corrections": []}
        for object_id, name in names.items()
    ]
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO segmentation_workspaces VALUES (?,?,?,?,?,?,?,?)",
            (profile["id"], dataset["id"], episode_index, video_key, 1, "m", json.dumps(objects), "now"),
        )


def test_confirm_queue_names_objects_from_the_episode_then_the_template(context, monkeypatch):
    _, database, _, _, profile, _ = context
    batch = _batch(context)
    first = batch["items"][0]
    _finish(
        context,
        first["preview_id"],
        selection_required=True,
        candidates=[_candidate("1-3", 1), _candidate("2-1", 2), _candidate("3-1", 3)],
    )
    key = first["video_key"]
    # The template was drawn on episode 5 of this camera; this episode renamed object 2.
    full = workflow.get_batch(database, batch["id"], profile["id"])
    full["template_snapshot"] = {"cameras": [{"video_key": key, "source_episode_index": 5}]}
    monkeypatch.setattr(workflow, "get_batch", lambda *args, **kwargs: full)
    _saved_objects(context, 5, key, {1: "plug", 2: "cable", 3: "객체 3"})
    _saved_objects(context, first["episode_index"], key, {2: "white cable", 3: " "})
    [item] = workflow.confirm_queue(database, batch["id"], profile["id"])["items"]
    assert {obj["object_id"]: obj["name"] for obj in item["objects"]} == {
        1: "plug",
        2: "white cable",
        3: "객체 3",   # a blank name here keeps the template's (the UI drops the default)
    }


def _no_file_reads(monkeypatch):
    """Fail on any walk or hash of a dataset or preview tree."""
    import datasetui.content_integrity as integrity

    monkeypatch.setattr(
        integrity,
        "_safe_entries",
        lambda root: pytest.fail(f"the request walked {root}"),
    )


def test_export_request_checks_records_and_the_job_checks_files(context, monkeypatch):
    """The request reads no dataset or preview file; the job does."""
    settings, database, root, dataset, profile, dispatcher = context
    app = FastAPI()
    app.include_router(
        create_segmentation_workflow_router(database, dispatcher, settings)
    )
    client = TestClient(app)
    batch = _approve_all(context, _batch(context))
    url = f"/api/v1/segmentation/batches/{batch['id']}/exports"
    payload = {"profile_id": profile["id"], "output_name": "recorded"}
    # Changed on disk, not yet rescanned: only the job can notice.
    (root / "README.md").write_text("changed source")
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        response = client.post(url, json={**payload, "idempotency_key": "recorded"})
    assert response.status_code == 202, response.text
    job = database.get_job(response.json()["id"])
    with pytest.raises(RecipeRevisionMismatchError):
        workflow.verify_batch_export(database, settings, job["payload"])
    # A rescan that changed the registry record is refused at once.
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", ("e" * 64, dataset["id"])
        )
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        refused = client.post(url, json={**payload, "idempotency_key": "rescanned"})
    assert refused.status_code == 409


def test_binding_reads_the_registry_not_the_source(context, monkeypatch):
    settings, database, _, dataset, profile, _ = context
    batch = _approve_all(context, _batch(context))
    item = batch["items"][0]
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        bound = workflow.bind_preview(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            item["preview_id"],
        )
    assert bound["items"][0]["review_status"] == "pending"
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", ("e" * 64, dataset["id"])
        )
    with pytest.raises(RecipeRevisionMismatchError):
        workflow.bind_preview(
            database,
            settings,
            batch["id"],
            item["id"],
            profile["id"],
            item["preview_id"],
        )


def test_preview_request_does_not_hash_the_source(context, monkeypatch):
    from datasetui.api.segmentation import create_segmentation_router

    settings, database, _, dataset, profile, dispatcher = context
    app = FastAPI()
    app.include_router(create_segmentation_router(database, dispatcher, settings))
    client = TestClient(app)
    spec = {
        "dataset_id": dataset["id"],
        "fingerprint": dataset["fingerprint"],
        "episode_index": 0,
        "video_key": "observation.images.top",
        "mode": "protect_foreground",
        "render_mode": "black",
        "prompts": [],
        "corrections": [],
        "manual_regions": [{"box": [0.1, 0.1, 0.5, 0.5]}],
    }
    request = {"profile_id": profile["id"], "spec": spec}
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        response = client.post(
            "/api/v1/segmentation/previews",
            json={**request, "idempotency_key": "manual-preview"},
        )
    assert response.status_code == 202, response.text
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET missing_since=? WHERE id=?",
            ("2026-11-14T00:00:00+00:00", dataset["id"]),
        )
    missing = client.post(
        "/api/v1/segmentation/previews",
        json={**request, "idempotency_key": "missing-source"},
    )
    assert missing.status_code == 409


def test_job_verification_reports_progress(context):
    """The export job's approval check reports bytes, then previews."""
    settings, database, _, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    events = []
    workflow.verify_batch_approvals(
        database, settings, batch["id"], profile["id"], on_progress=events.append
    )
    assert {event["stage"] for event in events} == {"verify"}
    hashed = [event for event in events if event["unit"] == "bytes"]
    assert hashed and hashed[-1]["completed"] == hashed[-1]["total"] > 0
    previews = [event for event in events if event["unit"] == "items"]
    assert [event["completed"] for event in previews] == [1, 2]
    assert all(event["total"] == 2 for event in previews)


def test_full_batch_reads_previews_at_once_and_sends_no_copies(context, monkeypatch):
    """One query for every preview of the batch; the response leaves out
    review_warnings and model_provenance.candidates, the stored result keeps them."""
    _, database, _, _, profile, _ = context
    batch = _batch(context)
    first, second = batch["items"]
    candidates = [_candidate("1-3", 1)]
    signals = [{"frame_index": 2, "reason": "abrupt_area_change"}]
    _finish(
        context,
        first["preview_id"],
        candidates=candidates,
        model_provenance={"engine": "sam3.1-multiplex", "candidates": candidates},
        review_signals=signals,
        review_warnings=signals,
    )
    # A result stored before the top-level list existed still lists its candidates.
    _finish(context, second["preview_id"], model_provenance={"candidates": candidates})
    stored = database.get_job(first["preview_id"])["result"]
    monkeypatch.setattr(
        database, "get_job", lambda job_id: pytest.fail("one query per preview")
    )
    loaded = workflow.get_batch(database, batch["id"], profile["id"])
    result = loaded["items"][0]["result"]
    assert "review_warnings" not in result and result["review_signals"] == signals
    assert result["model_provenance"] == {"engine": "sam3.1-multiplex"}
    assert result["candidates"] == candidates
    assert loaded["items"][1]["result"]["candidates"] == candidates
    assert loaded["items"][0]["spec"]["episode_index"] == first["episode_index"]
    assert stored["review_warnings"] == signals
    assert stored["model_provenance"]["candidates"] == candidates
    assert database.get_jobs([first["preview_id"]])[first["preview_id"]]["result"] == stored


def test_compact_batch_list_counts_items_approvals_and_statuses(context):
    """One aggregate query per list, filtered by dataset; the approval
    count follows the same rule as the batch view."""
    settings, database, _, dataset, profile, dispatcher = context
    approved = _approve_all(context, _batch(context))
    template = _template(context)
    waiting = workflow.create_batch(
        database, dispatcher, settings, _request(context, template, idempotency_key="batch-two")
    )
    rows = workflow.list_batches(
        database, profile["id"], dataset_id=dataset["id"], compact=True
    )
    by_id = {row["id"]: row for row in rows}
    assert [row["id"] for row in rows] == [
        item["id"] for item in workflow.list_batches(database, profile["id"])
    ]
    assert by_id[approved["id"]]["item_count"] == 2
    assert by_id[approved["id"]]["approved_count"] == 2
    assert by_id[approved["id"]]["status_counts"] == {"succeeded": 2}
    assert by_id[waiting["id"]]["approved_count"] == 0
    assert by_id[waiting["id"]]["status_counts"] == {"queued": 2}
    assert "items" not in by_id[waiting["id"]]
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batch_items SET approved_artifact_fingerprint=? WHERE id=?",
            ("f" * 64, approved["items"][0]["id"]),
        )
    drifted = workflow.get_batch(database, approved["id"], profile["id"])
    [row] = [
        row
        for row in workflow.list_batches(database, profile["id"], compact=True)
        if row["id"] == approved["id"]
    ]
    assert row["approved_count"] == 1 == sum(
        item["review_status"] == "approved" for item in drifted["items"]
    )
    assert workflow.list_batches(database, profile["id"], dataset_id=str(uuid4())) == []

    app = FastAPI()
    app.include_router(create_segmentation_workflow_router(database, dispatcher, settings))
    client = TestClient(app)
    response = client.get(
        "/api/v1/segmentation/batches",
        params={"profile_id": profile["id"], "dataset_id": dataset["id"], "compact": "true"},
    )
    assert response.status_code == 200, response.text
    assert {row["id"]: row["item_count"] for row in response.json()["batches"]} == {
        approved["id"]: 2,
        waiting["id"]: 2,
    }
    full = client.get("/api/v1/segmentation/batches", params={"profile_id": profile["id"]})
    assert all(len(row["items"]) == 2 for row in full.json()["batches"])
