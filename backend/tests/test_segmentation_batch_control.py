"""Batch previews as one unit: folded job lists, stop, summary polling."""

from __future__ import annotations

from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from datasetui.api import create_router
from datasetui.segmentation import workflows as workflow
from datasetui.api.segmentation_workflows import create_segmentation_workflow_router
from test_segmentation_workflows import _batch, _finish, _request, _template, context  # noqa: F401


def _clients(context):
    settings, database, _, _, _, dispatcher = context
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    app.include_router(create_segmentation_workflow_router(database, dispatcher, settings))
    return TestClient(app)


def test_job_list_folds_a_batch_into_one_row_with_counts(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    first, second = (item["preview_id"] for item in batch["items"])
    _finish(context, first)
    other = database.create_job(
        kind="phase2.smoke",
        queue_name="cpu",
        profile_id=profile["id"],
        payload={},
        idempotency_key="unrelated",
    )[0]

    rows = client.get("/api/v1/jobs?fold_batches=true").json()
    previews = [row for row in rows if row["kind"] == "segmentation.preview"]
    assert len(previews) == 1 and {row["id"] for row in rows} >= {other["id"]}
    summary = previews[0]["batch_summary"]
    assert summary["batch_id"] == batch["id"]
    assert summary["total"] == 2
    assert summary["counts"] == {"succeeded": 1, "queued": 1}
    # The active dock shows the batch once, by its queued preview.
    active = client.get("/api/v1/jobs?fold_batches=true&active_only=true").json()
    assert [row["id"] for row in active if row["kind"] == "segmentation.preview"] == [second]
    # Unfolded lists keep every preview.
    assert len([row for row in client.get("/api/v1/jobs").json() if row["kind"] == "segmentation.preview"]) == 2


def test_stopping_a_batch_cancels_queued_previews_and_keeps_results(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    finished, queued = (item["preview_id"] for item in batch["items"])
    _finish(context, finished)

    response = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/cancel",
        json={"profile_id": profile["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["cancelled"] == 1 and body["stopping"] == 0
    assert body["batch"]["stopped_at"]
    assert database.get_job(queued)["status"] == "cancelled"
    assert database.get_job(finished)["status"] == "succeeded"
    assert dispatcher.removed and dispatcher.removed[0][1] == "gpu"

    # Recovery never re-registers a stopped batch's items ...
    with database.connect() as connection:
        connection.execute(
            "UPDATE segmentation_batch_items SET preview_id=NULL WHERE preview_id=?",
            (queued,),
        )
    jobs_before = len(database.list_jobs())
    workflow.recover_segmentation_batches(database, dispatcher, settings)
    assert len(database.list_jobs()) == jobs_before
    # ... until the owner retries it.
    retried = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/retry",
        json={"profile_id": profile["id"]},
    ).json()
    assert retried["stopped_at"] is None


def test_running_preview_gets_a_safe_stop_request(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    running = batch["items"][0]["preview_id"]
    database.claim_job(running, worker_id="gpu")
    body = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/cancel",
        json={"profile_id": profile["id"]},
    ).json()
    assert body == {**body, "cancelled": 1, "stopping": 1}
    job = database.get_job(running)
    assert job["status"] == "running" and job["cancellation_requested"]


def test_other_profiles_cannot_stop_a_batch(context):
    settings, database, _, _, _, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    stranger = database.create_profile("Stranger")
    response = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/cancel",
        json={"profile_id": stranger["id"]},
    )
    assert response.status_code == 404
    assert {item["job_status"] for item in workflow.get_batch(
        database, batch["id"], batch["profile_id"]
    )["items"]} == {"queued"}


def test_summary_detail_keeps_review_fields_only(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    first = batch["items"][0]["preview_id"]
    _finish(
        context,
        first,
        selection_required=True,
        object_coverage=[{"object_id": 1, "missing_ranges": [[3, 4]], "frame_count": 9, "visible_frames": 7}],
        review_signals=[{"frame_index": i, "reason": "empty_mask"} for i in range(500)],
    )
    url = f"/api/v1/segmentation/batches/{batch['id']}"
    full = client.get(url, params={"profile_id": profile["id"]}).json()
    summary = client.get(url, params={"profile_id": profile["id"], "detail": "summary"}).json()
    assert full["detail"] == "full" and "spec" in full["items"][0]
    assert summary["detail"] == "summary" and "template_snapshot" not in summary
    item = summary["items"][0]
    assert "spec" not in item
    # The 500 signals travel as counts per reason only.
    assert item["result"] == {
        "selection_required": True,
        "review_blocked": False,
        "object_coverage": [{"object_id": 1, "missing_ranges": [[3, 4]], "frame_count": 9, "visible_frames": 7}],
        "review_signal_counts": {"empty_mask": 500},
    }
    # Same review state either way.
    for key in ("job_status", "review_status", "preview_id"):
        assert [entry[key] for entry in summary["items"]] == [entry[key] for entry in full["items"]]
    assert summary["ready_to_export"] == full["ready_to_export"]


def test_acknowledging_a_folded_batch_marks_its_failed_previews(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    previews = [item["preview_id"] for item in batch["items"]]
    for preview in previews:
        database.claim_job(preview, worker_id="gpu")
        database.fail_job(preview, "job_failed", "boom", worker_id="gpu")
    (row,) = client.get("/api/v1/jobs?fold_batches=true&needs_attention=true").json()
    assert row["batch_summary"]["attention"] == 2
    client.post(f"/api/v1/jobs/{row['id']}/acknowledge", json={"profile_id": profile["id"]})
    assert client.get("/api/v1/jobs?fold_batches=true&needs_attention=true").json() == []
    assert all(database.get_job(preview)["acknowledged_at"] for preview in previews)


def _preview_rows(client, query: str = "") -> list[dict]:
    rows = client.get(f"/api/v1/jobs?fold_batches=true{query}").json()
    return [row for row in rows if row["kind"] == "segmentation.preview"]


def test_folded_row_carries_the_batch_state_not_its_newest_preview(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    previews = [item["preview_id"] for item in batch["items"]]
    (row,) = _preview_rows(client, "&active_only=true")
    # The worker takes the other preview first; the row's own preview still waits.
    running = next(preview for preview in previews if preview != row["id"])
    database.claim_job(running, worker_id="gpu")
    for query in ("&active_only=true", ""):
        (row,) = _preview_rows(client, query)
        assert row["status"] == "running", query
        assert row["batch_summary"]["status"] == "running"
        assert row["batch_summary"]["counts"] == {"running": 1, "queued": 1}
    # Ended with a failure: failed until seen, and it stays failed (seen) after.
    database.fail_job(running, "job_failed", "boom", worker_id="gpu")
    _finish(context, row["id"])
    (row,) = _preview_rows(client)
    assert row["status"] == "failed" and row["batch_summary"]["attention"] == 1
    (attention,) = _preview_rows(client, "&needs_attention=true")
    client.post(f"/api/v1/jobs/{attention['id']}/acknowledge", json={"profile_id": profile["id"]})
    (row,) = _preview_rows(client)
    assert row["status"] == "failed" and row["batch_summary"]["attention"] == 0


def test_running_batch_does_not_need_attention_yet(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    failed, running = (item["preview_id"] for item in batch["items"])
    database.claim_job(failed, worker_id="gpu")
    database.fail_job(failed, "job_failed", "boom", worker_id="gpu")
    database.claim_job(running, worker_id="gpu")
    assert _preview_rows(client, "&needs_attention=true") == []


def test_batch_counts_follow_the_review_list_after_a_correction(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    item = batch["items"][0]
    original = item["preview_id"]
    database.claim_job(original, worker_id="gpu")
    database.fail_job(original, "job_failed", "boom", worker_id="gpu")
    corrected, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={"spec": item["spec"]},
        idempotency_key="corrected-in-editor",
    )
    workflow.bind_preview(database, settings, batch["id"], item["id"], profile["id"], corrected["id"])
    _finish(context, corrected["id"])
    (row,) = [row for row in _preview_rows(client) if row.get("batch_summary")]
    # The replaced failure no longer counts; the corrected preview does.
    assert row["batch_summary"]["counts"] == {"succeeded": 1, "queued": 1}
    assert row["batch_summary"]["attention"] == 0
    assert [r for r in _preview_rows(client, "&needs_attention=true") if r.get("batch_summary")] == []
    # The bound corrected preview's own failure would count for the batch.
    database.claim_job(batch["items"][1]["preview_id"], worker_id="gpu")
    database.fail_job(batch["items"][1]["preview_id"], "job_failed", "boom", worker_id="gpu")
    (row,) = [r for r in _preview_rows(client, "&needs_attention=true") if r.get("batch_summary")]
    assert row["batch_summary"]["attention"] == 1
    # "확인함" on the batch also marks the replaced failure, so nothing lingers.
    client.post(f"/api/v1/jobs/{row['id']}/acknowledge", json={"profile_id": profile["id"]})
    assert database.get_job(original)["acknowledged_at"]
    assert database.get_job(batch["items"][1]["preview_id"])["acknowledged_at"]


def test_search_finds_a_batch_by_any_of_its_previews(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    for camera in ("top", "side"):
        (row,) = _preview_rows(client, f"&q={camera}")
        assert row["payload"]["spec"]["video_key"] == f"observation.images.{camera}"
        assert row["batch_summary"]["batch_id"] == batch["id"]
        assert row["batch_summary"]["total"] == 2


def test_stopped_previews_run_again_in_one_step(context):
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    finished, stopped = (item["preview_id"] for item in batch["items"])
    _finish(context, finished)
    url = f"/api/v1/segmentation/batches/{batch['id']}"
    client.post(f"{url}/cancel", json={"profile_id": profile["id"]})
    assert database.get_job(stopped)["status"] == "cancelled"

    stranger = database.create_profile("Stranger")
    assert client.post(f"{url}/rerun-stopped", json={"profile_id": stranger["id"]}).status_code == 404
    body = client.post(f"{url}/rerun-stopped", json={"profile_id": profile["id"]}).json()
    assert body["rerun"] == 1 and body["batch"]["stopped_at"] is None
    items = {item["id"]: item for item in body["batch"]["items"]}
    again = items[batch["items"][1]["id"]]
    assert again["preview_id"] != stopped and again["job_status"] == "queued"
    assert items[batch["items"][0]["id"]]["preview_id"] == finished
    rerun_job = database.get_job(again["preview_id"])
    assert rerun_job["payload"] == database.get_job(stopped)["payload"]
    assert (again["preview_id"], "gpu") in dispatcher.enqueued
    # The stopped preview stays in the history; the batch row counts the new one.
    assert database.get_job(stopped)["status"] == "cancelled"
    (row,) = _preview_rows(client)
    assert row["batch_summary"]["counts"] == {"succeeded": 1, "queued": 1}
    # A second click finds nothing stopped and makes no other job.
    jobs_before = len(database.list_jobs())
    second = client.post(f"{url}/rerun-stopped", json={"profile_id": profile["id"]}).json()
    assert second["rerun"] == 0 and len(database.list_jobs()) == jobs_before


def test_a_stopped_re_render_runs_again_on_its_own_queue(context):
    """A confirmed candidate's re-render, queued on "io" (older jobs) and
    stopped with its batch, runs again on "io-rerender"."""
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    first, second = batch["items"]
    _finish(context, second["preview_id"])
    rerender, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="io",
        profile_id=profile["id"],
        payload={"spec": {**second["spec"], "source_preview_id": second["preview_id"]}},
        idempotency_key="confirmed-candidate",
    )
    workflow.bind_preview(database, settings, batch["id"], second["id"], profile["id"], rerender["id"])
    url = f"/api/v1/segmentation/batches/{batch['id']}"
    client.post(f"{url}/cancel", json={"profile_id": profile["id"]})
    assert database.get_job(rerender["id"])["status"] == "cancelled"

    body = client.post(f"{url}/rerun-stopped", json={"profile_id": profile["id"]}).json()

    assert body["rerun"] == 2
    items = {item["id"]: item for item in body["batch"]["items"]}
    again = database.get_job(items[second["id"]]["preview_id"])
    assert again["payload"] == database.get_job(rerender["id"])["payload"]
    assert again["queue_name"] == "io-rerender"
    assert (again["id"], "io-rerender") in dispatcher.enqueued
    # The batch preview with SAM prompts stays on the GPU.
    assert database.get_job(items[first["id"]]["preview_id"])["queue_name"] == "gpu"


def _item_preview(context, item, key: str) -> dict:
    """A preview made for a batch item on the batch screen ("반영", a confirmed
    candidate, an editor correction), with the key the screen chose."""
    settings, database, _, _, profile, _ = context
    job, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile["id"],
        payload={"spec": item["spec"]},
        idempotency_key=key,
    )
    return job


def test_previews_bound_with_keys_of_their_own_fold_into_the_batch(context):
    """"반영" may make one preview per item with a key of its own; bound to
    the items, they are part of the batch's row instead of a row each."""
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    shared = []
    for item in batch["items"]:
        job = _item_preview(context, item, str(uuid4()))
        workflow.bind_preview(database, settings, batch["id"], item["id"], profile["id"], job["id"])
        shared.append(job["id"])
    # The same request outside any batch (the editor alone) keeps its own row.
    alone = _item_preview(context, batch["items"][0], str(uuid4()))
    for query in ("", "&active_only=true"):
        rows = _preview_rows(client, query)
        assert [row["id"] for row in rows if not row.get("batch_summary")] == [alone["id"]], query
        (row,) = [row for row in rows if row.get("batch_summary")]
        # The newest preview of the batch stands for it; the registered ones
        # the shared previews replaced still wait but no longer count.
        assert row["id"] == shared[-1], query
        assert row["batch_summary"]["batch_id"] == batch["id"]
        assert row["batch_summary"]["counts"] == {"queued": 2}
    assert len(_unfolded_previews(client)) == 5
    # Their failures are the batch's: one row, acknowledged together.
    for job_id in shared:
        database.claim_job(job_id, worker_id="gpu")
        database.fail_job(job_id, "job_failed", "boom", worker_id="gpu")
    (row,) = _preview_rows(client, "&needs_attention=true")
    assert row["id"] == shared[-1] and row["batch_summary"]["attention"] == 2
    client.post(f"/api/v1/jobs/{row['id']}/acknowledge", json={"profile_id": profile["id"]})
    assert all(database.get_job(job_id)["acknowledged_at"] for job_id in shared)
    assert _preview_rows(client, "&needs_attention=true") == []


def test_replaced_item_previews_with_batch_keys_stay_with_the_batch(context):
    """The batch screen keys an item's new preview in the batch's range: a
    share replaced by a later one stays in the batch's row and stops with it."""
    settings, database, _, _, profile, dispatcher = context
    client = _clients(context)
    batch = _batch(context)
    item = batch["items"][0]
    first, second = (
        _item_preview(context, item, f"seg-batch:{batch['id']}:{item['id']}:{uuid4()}")
        for _ in range(2)
    )
    for job in (first, second):
        workflow.bind_preview(database, settings, batch["id"], item["id"], profile["id"], job["id"])
    (row,) = _preview_rows(client, "&active_only=true")
    assert row["id"] == second["id"]
    # The other item's registered preview and the share bound now.
    assert row["batch_summary"]["counts"] == {"queued": 2}
    body = client.post(
        f"/api/v1/segmentation/batches/{batch['id']}/cancel",
        json={"profile_id": profile["id"]},
    ).json()
    assert body["cancelled"] == 4
    assert database.get_job(first["id"])["status"] == "cancelled"


def _unfolded_previews(client) -> list[dict]:
    return [row for row in client.get("/api/v1/jobs").json() if row["kind"] == "segmentation.preview"]
