"""Job queues, retries, history paging and acknowledgement."""

from __future__ import annotations

import sqlite3
import time
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from datasetui import tasks
from datasetui.database import Database, JobLeaseLostError
from datasetui.delivery.workflow import recover_workflows
from datasetui.queueing import (
    RecordingDispatcher,
    RQDispatcher,
    job_queue,
    same_queue_family,
)
from test_curation_api import _register


def _expire(database: Database, job_id: str) -> None:
    expired = (
        (datetime.now(timezone.utc) - timedelta(seconds=5))
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    with database.connect() as connection:
        connection.execute(
            "UPDATE jobs SET lease_expires_at = ? WHERE id = ?", (expired, job_id)
        )


def _job(database: Database, profile: dict, key: str, **overrides) -> dict:
    job, _ = database.create_job(
        kind=overrides.pop("kind", "phase2.smoke"),
        queue_name=overrides.pop("queue_name", "cpu"),
        profile_id=profile["id"],
        payload=overrides.pop("payload", {}),
        idempotency_key=key,
    )
    return job


# Lost and failed workers ------------------------------------------------------


def test_worker_lost_job_fails_after_the_attempt_limit(database):
    profile = database.create_profile("Retry limit")
    job = _job(database, profile, "retry-limit")
    for attempt in (1, 2, 3):
        claimed = database.claim_job(job["id"], worker_id=f"w{attempt}")
        assert claimed["attempt"] == attempt
        _expire(database, job["id"])
        requeued = database.requeue_expired_jobs(max_attempts=3)
        assert requeued == ([job["id"]] if attempt < 3 else [])
    final = database.get_job(job["id"])
    assert final["status"] == "failed"
    assert final["error_code"] == "worker_lost_repeated"
    assert final["attempt"] == 3
    events = [event["event_type"] for event in database.list_job_events(job["id"])]
    assert events.count("failed") == 1


def test_zero_attempt_limit_keeps_retrying(database):
    profile = database.create_profile("No limit")
    job = _job(database, profile, "no-limit")
    for attempt in range(4):
        database.claim_job(job["id"], worker_id=f"w{attempt}")
        _expire(database, job["id"])
        assert database.requeue_expired_jobs(max_attempts=0) == [job["id"]]


def test_server_recovery_uses_the_configured_attempt_limit(database, monkeypatch):
    from dataclasses import replace

    from datasetui.config import Settings

    monkeypatch.setenv("DATASETUI_JOB_MAX_ATTEMPTS", "1")
    settings = Settings.from_env()
    assert settings.job_max_attempts == 1
    profile = database.create_profile("Recovery limit")
    job = _job(database, profile, "recovery-limit")
    database.claim_job(job["id"], worker_id="lost")
    _expire(database, job["id"])
    recover_workflows(database, RecordingDispatcher(), replace(settings))
    assert database.get_job(job["id"])["error_code"] == "worker_lost_repeated"


def test_job_list_reports_the_attempt(client, database):
    profile = database.create_profile("Attempts")
    job = _job(database, profile, "attempt-list")
    database.claim_job(job["id"], worker_id="first")
    _expire(database, job["id"])
    database.requeue_expired_jobs()
    database.claim_job(job["id"], worker_id="second")
    (listed,) = client.get("/api/v1/jobs").json()
    assert listed["attempt"] == 2


# Heartbeats -------------------------------------------------------------------


class _Heartbeats:
    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = 0

    def heartbeat_job(self, job_id, *, worker_id, lease_seconds):
        self.calls += 1
        answer = self.answers.pop(0) if self.answers else True
        if isinstance(answer, Exception):
            raise answer
        return answer


def _wait_for(condition, seconds: float = 5.0) -> None:
    deadline = time.monotonic() + seconds
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.02)


def test_heartbeat_retries_a_busy_database(monkeypatch):
    monkeypatch.setattr(tasks, "HEARTBEAT_RETRY_SECONDS", 0.05)
    database = _Heartbeats([sqlite3.OperationalError("database is locked")] * 2)
    with tasks._heartbeat_lease(
        database, job_id="job", worker_id="w", lease_seconds=3, heartbeat_seconds=1
    ):
        _wait_for(lambda: database.calls >= 3)
    assert database.calls >= 3  # two failures, then a renewal; no lost lease


def test_heartbeat_stops_when_the_job_is_no_longer_ours():
    database = _Heartbeats([False])
    with pytest.raises(JobLeaseLostError):
        with tasks._heartbeat_lease(
            database, job_id="job", worker_id="w", lease_seconds=3, heartbeat_seconds=1
        ):
            _wait_for(lambda: database.calls >= 1)
            time.sleep(0.1)


# Reading the job list ---------------------------------------------------------


def test_reading_the_job_list_does_not_recover_jobs(client, database, dispatcher):
    profile = database.create_profile("Reader")
    job = _job(database, profile, "read-only")
    database.claim_job(job["id"], worker_id="lost")
    _expire(database, job["id"])
    assert client.get("/api/v1/jobs").json()[0]["status"] == "running"
    assert dispatcher.enqueued == []


def test_queue_positions_are_cached_briefly(monkeypatch):
    import rq

    reads = []

    class Queue:
        def __init__(self, name, **kwargs):
            reads.append(name)
            self.job_ids = ["datasetui-a", "datasetui-b"]

    monkeypatch.setattr(rq, "Queue", Queue)
    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: object())
    dispatcher = RQDispatcher("redis://unused", 900, 86400)
    jobs = [
        {"id": "a", "queue_name": "io", "rq_job_id": "datasetui-a"},
        {"id": "b", "queue_name": "io", "rq_job_id": "datasetui-b"},
    ]
    assert dispatcher.positions(jobs) == {"a": 1, "b": 2}
    assert dispatcher.ahead_of(jobs) == {"b": "datasetui-a"}
    assert reads == ["io"]  # one Redis read for both calls


# Queues of light and interactive work -----------------------------------------


def test_light_and_interactive_work_have_their_own_queues():
    assert job_queue("datasets.scan") == "io-light"
    assert job_queue("hf.delete") == "io-light"
    assert job_queue("datasets.empty_trash") == "io"
    assert same_queue_family("io", "io-light")
    assert same_queue_family("io", "io-rerender")
    assert same_queue_family("gpu", "gpu-interactive")
    assert not same_queue_family("io", "gpu")
    assert not same_queue_family("io-rerender", "gpu")


def test_replay_across_the_queue_split_returns_the_stored_job(database):
    profile = database.create_profile("Replay")
    old = _job(database, profile, "scan-before-split", kind="datasets.scan", queue_name="io")
    again, created = database.create_job(
        kind="datasets.scan",
        queue_name="io-light",
        profile_id=profile["id"],
        payload={},
        idempotency_key="scan-before-split",
    )
    assert not created and again["id"] == old["id"] and again["queue_name"] == "io"


def test_gpu_place_counts_the_samples_its_worker_takes_first(monkeypatch):
    import rq

    queued = {
        "gpu-interactive": ["datasetui-s1", "datasetui-s2"],
        "gpu": ["datasetui-p1", "datasetui-p2"],
    }

    class Queue:
        def __init__(self, name, **kwargs):
            self.job_ids = queued[name]

    monkeypatch.setattr(rq, "Queue", Queue)
    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: object())
    dispatcher = RQDispatcher("redis://unused", 900, 86400)
    jobs = [
        {"id": "p1", "queue_name": "gpu", "rq_job_id": "datasetui-p1"},
        {"id": "s1", "queue_name": "gpu-interactive", "rq_job_id": "datasetui-s1"},
    ]
    # Both samples go before the first batch preview; samples skip previews.
    assert dispatcher.positions(jobs) == {"p1": 3, "s1": 1}
    assert dispatcher.ahead_of(jobs) == {"p1": "datasetui-s2"}


def test_re_renders_go_to_their_own_rq_queue_with_the_long_timeout(monkeypatch):
    """A re-render from saved masks can take as long as a preview: the io timeout."""
    import rq
    from rq.job import Job

    made = {}

    class Queue:
        def __init__(self, name, **kwargs):
            made.update(name=name, timeout=kwargs.get("default_timeout"))

        def enqueue(self, *args, job_id, **kwargs):
            return type("RQJob", (), {"id": job_id})()

    monkeypatch.setattr(rq, "Queue", Queue)
    monkeypatch.setattr(Job, "exists", staticmethod(lambda *args, **kwargs: False))
    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: object())
    dispatcher = RQDispatcher("redis://unused", 900, 86400)

    dispatcher.enqueue(job_id="j", queue_name="io-rerender", rq_job_id="datasetui-j")

    assert made == {"name": "io-rerender", "timeout": 86400}


# Queue position ---------------------------------------------------------------


def test_queued_job_names_the_job_ahead(client, database):
    class Dispatcher(RecordingDispatcher):
        """One queue, oldest queued job first."""

        @staticmethod
        def _line(jobs):
            return sorted(
                (job for job in jobs if job["status"] == "queued"),
                key=lambda job: job["created_at"],
            )

        def positions(self, jobs):
            return {job["id"]: index + 1 for index, job in enumerate(self._line(jobs))}

        def ahead_of(self, jobs):
            line = self._line(jobs)
            return {
                job["id"]: line[index - 1]["rq_job_id"]
                for index, job in enumerate(line)
                if index
            }

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from datasetui.api import create_router

    app = FastAPI()
    app.include_router(create_router(database, Dispatcher()))
    local = TestClient(app)
    owner = database.create_profile("김하늘")
    other = database.create_profile("이바다")
    running = _job(database, owner, "gpu-running", kind="segmentation.preview", queue_name="gpu")
    database.claim_job(running["id"], worker_id="gpu-worker")
    first = _job(database, other, "sample-first", kind="segmentation.sample", queue_name="gpu-interactive")
    second = _job(database, owner, "sample-second", kind="segmentation.sample", queue_name="gpu-interactive")
    for job in (first, second):
        database.mark_enqueued(job["id"], database.rq_job_id_for(job["id"]))
    listed = {job["id"]: job for job in local.get("/api/v1/jobs").json()}
    assert listed[first["id"]]["queue_position"] == 1
    # First in line: the single GPU worker is busy with a batch preview.
    assert listed[first["id"]]["queue_ahead"] == {
        "kind": "segmentation.preview",
        "status": "running",
        "profile_name": "김하늘",
    }
    assert listed[second["id"]]["queue_ahead"] == {
        "kind": "segmentation.sample",
        "status": "queued",
        "profile_name": "이바다",
    }


# Compact results, job lists and history ---------------------------------------


def test_finished_jobs_store_a_compact_result(database):
    profile = database.create_profile("Summary")
    job = _job(database, profile, "summary-column", kind="datasets.merge")
    database.claim_job(job["id"], worker_id="w")
    database.succeed_job(
        job["id"],
        {"output": {"name": "m", "relative_path": "m", "episodes": 12, "lineage": list(range(5000))}},
        worker_id="w",
    )
    with database.connect() as connection:
        stored = connection.execute(
            "SELECT result_summary_json FROM jobs WHERE id = ?", (job["id"],)
        ).fetchone()[0]
    assert "lineage" not in stored and '"episodes":12' in stored.replace(" ", "")
    (summary,) = database.list_jobs(summary=True)
    assert summary["result"]["output"] == {"name": "m", "relative_path": "m", "episodes": 12}
    (full,) = database.list_jobs()
    assert len(full["result"]["output"]["lineage"]) == 5000


def test_rows_from_before_the_summary_column_are_summarized_on_read(client, database):
    profile = database.create_profile("Old row")
    job = _job(database, profile, "old-row", kind="datasets.merge")
    database.claim_job(job["id"], worker_id="w")
    database.succeed_job(job["id"], {"episode_map": list(range(3000)), "reused": False}, worker_id="w")
    with database.connect() as connection:
        connection.execute("UPDATE jobs SET result_summary_json = NULL")
    (listed,) = client.get("/api/v1/jobs?result_detail=summary").json()
    assert listed["result"] == {"reused": False}


def test_list_leaves_out_preview_background_images(database):
    profile = database.create_profile("Background")
    _job(
        database,
        profile,
        "background",
        kind="segmentation.preview",
        queue_name="gpu",
        payload={"spec": {"episode_index": 1, "background_base64": "A" * 4096}},
    )
    (listed,) = database.list_jobs()
    assert listed["payload"] == {"spec": {"episode_index": 1}}


def test_list_leaves_out_the_selection_of_a_batch_export(database):
    profile = database.create_profile("Group export")
    selection = {"preview_ids": ["p"] * 3, "approval_hashes": ["a" * 64] * 3}
    job = _job(
        database,
        profile,
        "group-export",
        kind="segmentation.batch_export",
        queue_name="io",
        payload={"batch_id": "b", "output_name": "grouped", **selection},
    )
    (listed,) = database.list_jobs()
    assert listed["payload"] == {"batch_id": "b", "output_name": "grouped"}
    # The job detail (and the worker) keeps the whole selection.
    assert database.get_job(job["id"])["payload"] == {
        "batch_id": "b",
        "output_name": "grouped",
        **selection,
    }


def test_older_pages_follow_a_cursor_that_new_jobs_do_not_shift(client, database):
    profile = database.create_profile("Pages")
    created = [_job(database, profile, f"page-{index}") for index in range(5)]
    first = client.get("/api/v1/jobs?limit=2").json()
    assert [job["id"] for job in first] == [created[4]["id"], created[3]["id"]]
    _job(database, profile, "arrived-later")
    older = client.get(f"/api/v1/jobs?limit=2&before={first[-1]['id']}").json()
    assert [job["id"] for job in older] == [created[2]["id"], created[1]["id"]]
    assert client.get("/api/v1/jobs?before=missing").status_code == 404


def test_search_finds_jobs_by_dataset_name_and_filters_by_dataset(client, database):
    dataset = _register(database)
    profile = database.create_profile("Search")
    validation = _job(
        database,
        profile,
        "validate-by-name",
        kind="datasets.validate",
        payload={"dataset_id": dataset["id"], "relative_path": "x"},
    )
    _job(database, profile, "unrelated", payload={"output_name": "other"})
    name = dataset["name"]
    found = client.get("/api/v1/jobs", params={"q": name[:4]}).json()
    assert [job["id"] for job in found] == [validation["id"]]
    assert found[0]["dataset_name"] == name
    by_dataset = client.get("/api/v1/jobs", params={"dataset_id": dataset["id"]}).json()
    assert [job["id"] for job in by_dataset] == [validation["id"]]
    # LIKE wildcards in the search text are literal.
    assert client.get("/api/v1/jobs", params={"q": "%"}).json() == []


def test_search_finds_a_job_by_its_id_or_the_start_of_it(client, database):
    """A job card links to /jobs?q=<its id>."""
    profile = database.create_profile("Job link")
    wanted = _job(database, profile, "wanted", payload={"output_name": "first"})
    _job(database, profile, "other", payload={"output_name": "second"})

    def ids(text):
        return [job["id"] for job in client.get("/api/v1/jobs", params={"q": text}).json()]

    assert ids(wanted["id"]) == [wanted["id"]]
    assert ids(wanted["id"][:8]) == [wanted["id"]]
    assert ids(wanted["id"][:8].upper()) == [wanted["id"]]
    # Only the start of an id, and 8 or more characters: hex inside ids
    # would match short words and episode numbers everywhere.
    assert ids(wanted["id"][1:9]) == []
    assert ids(wanted["id"][:4]) == []


def test_kind_filter_takes_several_kinds(client, database):
    """The delivery screen lists one dataset's deliveries and preflight
    checks in one request, whatever else ran on the dataset."""
    dataset = _register(database)
    profile = database.create_profile("Kinds")
    wanted = [
        _job(
            database,
            profile,
            f"kind-{kind}",
            kind=kind,
            queue_name="io",
            payload={"dataset_id": dataset["id"]},
        )
        for kind in ("datasets.delivery_preflight", "datasets.export_nas")
    ]
    _job(
        database,
        profile,
        "kind-validate",
        kind="datasets.validate",
        payload={"dataset_id": dataset["id"]},
    )
    listed = client.get(
        "/api/v1/jobs",
        params={
            "dataset_id": dataset["id"],
            "kind": ["datasets.delivery_preflight", "datasets.export_nas"],
        },
    ).json()
    assert [job["id"] for job in listed] == [wanted[1]["id"], wanted[0]["id"]]
    single = client.get("/api/v1/jobs", params={"kind": "datasets.validate"}).json()
    assert [job["kind"] for job in single] == ["datasets.validate"]
    assert client.get("/api/v1/jobs", params={"kind": "Bad Kind"}).status_code == 422


def test_dataset_filter_lists_merges_curation_and_exports_of_the_dataset(
    client, database
):
    """The overview's recent jobs include jobs that read the dataset
    without naming it at the top of the payload."""
    dataset = _register(database)
    profile = database.create_profile("Overview")
    recipe = database.create_curation_recipe(
        dataset_id=dataset["id"],
        profile_id=profile["id"],
        name="recipe",
        selection_mode="all",
    )
    snapshot = database.snapshot_curation_recipe(recipe["id"], profile_id=profile["id"])
    preview = _job(
        database,
        profile,
        "preview",
        kind="segmentation.preview",
        queue_name="gpu",
        payload={"spec": {"dataset_id": dataset["id"], "episode_index": 0}},
    )
    other_preview = _job(
        database,
        profile,
        "other-preview",
        kind="segmentation.preview",
        queue_name="gpu",
        payload={"spec": {"dataset_id": "other", "episode_index": 0}},
    )
    wanted = [
        preview,
        _job(
            database,
            profile,
            "merge",
            kind="datasets.merge",
            payload={
                "sources": [{"id": "other"}, {"id": dataset["id"]}],
                "output_name": "merged",
            },
        ),
        _job(
            database,
            profile,
            "curation",
            kind="curation.materialize",
            payload={"snapshot_id": snapshot["id"], "output_name": "curated"},
        ),
        _job(
            database,
            profile,
            "export",
            kind="segmentation.export",
            queue_name="io",
            payload={"previews": [{"preview_id": preview["id"]}], "output_name": "a"},
        ),
        _job(
            database,
            profile,
            "batch-export",
            kind="segmentation.batch_export",
            queue_name="io",
            payload={"batch_id": "b", "preview_ids": [preview["id"]], "output_name": "b"},
        ),
    ]
    _job(
        database,
        profile,
        "other-merge",
        kind="datasets.merge",
        payload={"sources": [{"id": "other"}], "output_name": "unrelated"},
    )
    _job(
        database,
        profile,
        "other-export",
        kind="segmentation.export",
        queue_name="io",
        payload={"preview_id": other_preview["id"], "output_name": "c"},
    )

    listed = client.get("/api/v1/jobs", params={"dataset_id": dataset["id"]})
    assert listed.status_code == 200, listed.text
    assert {job["id"] for job in listed.json()} == {job["id"] for job in wanted}
    folded = client.get(
        "/api/v1/jobs", params={"dataset_id": dataset["id"], "fold_batches": "true"}
    )
    assert folded.status_code == 200, folded.text


def test_overview_jobs_leave_out_samples_and_single_previews(client, database):
    """The overview's five recent jobs skip editor samples
    (exclude_kind) and previews outside any batch (exclude_single_previews),
    so they do not push merges and checks out; a batch's preview stays, and
    without the flag every job on the dataset is listed."""
    dataset = _register(database)
    profile = database.create_profile("Overview noise")
    spec = {"dataset_id": dataset["id"], "episode_index": 0}
    batch_preview = _job(
        database,
        profile,
        f"seg-batch:{uuid4()}:item-1:{uuid4()}",
        kind="segmentation.preview",
        queue_name="gpu",
        payload={"spec": spec},
    )
    single_preview = _job(
        database,
        profile,
        "single-preview",
        kind="segmentation.preview",
        queue_name="gpu",
        payload={"spec": spec},
    )
    sample = _job(
        database,
        profile,
        "sample",
        kind="segmentation.sample",
        queue_name="gpu-interactive",
        payload={"spec": spec},
    )
    check = _job(
        database,
        profile,
        "validate",
        kind="datasets.validate",
        payload={"dataset_id": dataset["id"]},
    )

    def ids(params) -> set[str]:
        response = client.get("/api/v1/jobs", params=params)
        assert response.status_code == 200, response.text
        return {job["id"] for job in response.json()}

    assert ids({"dataset_id": dataset["id"]}) == {
        batch_preview["id"],
        single_preview["id"],
        sample["id"],
        check["id"],
    }
    overview = [
        ("dataset_id", dataset["id"]),
        ("exclude_kind", "segmentation.sample"),
        ("exclude_single_previews", "true"),
    ]
    assert ids(overview) == {batch_preview["id"], check["id"]}
    assert ids([*overview, ("fold_batches", "true")]) == {
        batch_preview["id"],
        check["id"],
    }


def test_search_matches_screen_labels_episodes_and_cameras(client, database):
    profile = database.create_profile("Labels")
    merge = _job(database, profile, "merge", kind="datasets.merge", payload={"output_name": "merged_x"})
    preview = _job(
        database,
        profile,
        "preview",
        kind="segmentation.sample",
        queue_name="gpu-interactive",
        payload={"spec": {"episode_index": 12, "video_key": "observation.images.left"}},
    )
    _job(database, profile, "other", payload={"output_name": "unrelated"})

    def ids(params):
        response = client.get("/api/v1/jobs", params=params)
        assert response.status_code == 200, response.text
        return [job["id"] for job in response.json()]

    # The web app sends the kinds whose Korean label holds the text ("데이터셋 병합").
    assert ids([("q", "병합"), ("q_kind", "datasets.merge")]) == [merge["id"]]
    assert ids({"q": "병합"}) == []
    for text in ("Episode 12", "에피소드 12", "12", "left"):
        assert ids({"q": text}) == [preview["id"]], text
    assert ids({"q": "Episode 1"}) == []
    assert client.get("/api/v1/jobs", params={"q": "x", "q_kind": "drop table"}).status_code == 422


def test_attention_lists_can_skip_editor_kinds_and_old_failures(client, database):
    profile = database.create_profile("Window")

    def failed(key, **overrides):
        job = _job(database, profile, key, **overrides)
        database.claim_job(job["id"], worker_id="w")
        database.fail_job(job["id"], "job_failed", "boom", worker_id="w")
        return job

    old = failed("old-failure")
    recent = failed("recent-failure", kind="datasets.merge")
    failed("sample-failure", kind="segmentation.sample", queue_name="gpu-interactive")
    with database.connect() as connection:
        connection.execute(
            "UPDATE jobs SET finished_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
            (old["id"],),
        )
    week_ago = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat()
    rows = client.get(
        "/api/v1/jobs",
        params=[
            ("needs_attention", "true"),
            ("exclude_kind", "segmentation.sample"),
            ("exclude_kind", "robot_body.calibrate"),
            ("finished_after", week_ago),
        ],
    ).json()
    assert [job["id"] for job in rows] == [recent["id"]]
    # The page lists every unacknowledged failure, old ones included.
    assert len(client.get("/api/v1/jobs?needs_attention=true").json()) == 3
    for bad in ("yesterday", "2026-11-01T00:00:00"):
        assert client.get("/api/v1/jobs", params={"finished_after": bad}).status_code == 422


# Acknowledging failures -------------------------------------------------------


def test_owner_acknowledges_a_failure_and_it_leaves_needs_attention(client, database):
    owner = database.create_profile("Owner")
    other = database.create_profile("Other")
    failed = _job(database, owner, "failed-job")
    database.claim_job(failed["id"], worker_id="w")
    database.fail_job(failed["id"], "job_failed", "boom", worker_id="w")
    running = _job(database, owner, "still-running")
    database.claim_job(running["id"], worker_id="w2")

    attention = client.get("/api/v1/jobs?needs_attention=true").json()
    assert [job["id"] for job in attention] == [failed["id"]]
    denied = client.post(
        f"/api/v1/jobs/{failed['id']}/acknowledge", json={"profile_id": other["id"]}
    )
    assert denied.status_code == 403
    acknowledged = client.post(
        f"/api/v1/jobs/{failed['id']}/acknowledge", json={"profile_id": owner["id"]}
    ).json()
    assert acknowledged["acknowledged_at"] and acknowledged["status"] == "failed"
    assert client.get("/api/v1/jobs?needs_attention=true").json() == []
    # Other states are left as they are.
    unchanged = client.post(
        f"/api/v1/jobs/{running['id']}/acknowledge", json={"profile_id": owner["id"]}
    ).json()
    assert unchanged["acknowledged_at"] is None and unchanged["status"] == "running"
    assert client.post(
        "/api/v1/jobs/missing/acknowledge", json={"profile_id": owner["id"]}
    ).status_code == 404


def test_owner_acknowledges_the_listed_failures_at_once(client, database):
    owner = database.create_profile("Many")
    other = database.create_profile("Someone else")

    def failed(profile, key):
        job = _job(database, profile, key)
        database.claim_job(job["id"], worker_id="w")
        database.fail_job(job["id"], "job_failed", "boom", worker_id="w")
        return job["id"]

    first, second, third = (failed(owner, f"mine-{index}") for index in range(3))
    theirs = failed(other, "theirs")
    url = "/api/v1/jobs/acknowledge"
    body = {"profile_id": owner["id"], "job_ids": [first, second, first]}
    assert client.post(url, json=body).json() == {"acknowledged": 2}
    # All or nothing: another profile's job refuses the whole request.
    denied = client.post(url, json={"profile_id": owner["id"], "job_ids": [third, theirs]})
    assert denied.status_code == 403
    assert database.get_job(third)["acknowledged_at"] is None
    assert database.get_job(theirs)["acknowledged_at"] is None
    assert client.post(url, json={"profile_id": owner["id"], "job_ids": ["missing"]}).status_code == 404
    assert client.post(url, json={"profile_id": owner["id"], "job_ids": []}).status_code == 422
    remaining = client.get(f"/api/v1/jobs?needs_attention=true&profile_id={owner['id']}").json()
    assert [job["id"] for job in remaining] == [third]


# Validation list --------------------------------------------------------------


def test_validation_list_summary_drops_the_raw_copy_and_long_issue_lists(client, database):
    dataset = _register(database)
    profile = database.create_profile("Validation summary")
    job = _job(database, profile, "validation-summary", kind="datasets.validate")
    database.record_validation_run(
        job_id=job["id"],
        dataset_id=dataset["id"],
        dataset_fingerprint=dataset["fingerprint"],
        mode="full",
    )
    database.claim_job(job["id"], worker_id="w")
    issues = [{"severity": "WARN", "code": "gap", "message": str(i)} for i in range(50)]
    database.succeed_job(job["id"], {"failures": 0, "warnings": 50, "issues": issues}, worker_id="w")

    full = client.get(f"/api/v1/datasets/{dataset['id']}/validations").json()[0]
    assert full["result_json"] and len(full["result"]["issues"]) == 50
    summary = client.get(
        f"/api/v1/datasets/{dataset['id']}/validations?detail=summary"
    ).json()[0]
    assert summary["result_json"] is None and summary["result_detail"] == "summary"
    assert len(summary["result"]["issues"]) == 20
    assert summary["result"]["issues_total"] == 50
    assert summary["result"]["warnings"] == 50


def test_validation_list_says_which_results_used_the_current_policy(client, database):
    """A delivery reuses only a gate checked under the current policy;
    the summary line says so instead of '통과'."""
    from datasetui.validation.integrity import VALIDATOR_POLICY

    dataset = _register(database)
    profile = database.create_profile("Validation policy")
    for key, result in (
        ("old-policy", {"passed": True, "validator_policy": "datasetui-semantic-v2"}),
        ("current-policy", {"passed": True, "validator_policy": VALIDATOR_POLICY}),
        ("no-result", None),
    ):
        job = _job(database, profile, key, kind="datasets.validate")
        database.record_validation_run(
            job_id=job["id"],
            dataset_id=dataset["id"],
            dataset_fingerprint=dataset["fingerprint"],
            mode="export_gate",
        )
        if result is not None:
            database.claim_job(job["id"], worker_id="w")
            database.succeed_job(job["id"], result, worker_id="w")

    for detail in ("full", "summary"):
        runs = client.get(
            f"/api/v1/datasets/{dataset['id']}/validations?detail={detail}"
        ).json()
        by_policy = {
            run["result"]["validator_policy"] if run["result"] else None: run[
                "current_policy"
            ]
            for run in runs
        }
        assert by_policy == {
            "datasetui-semantic-v2": False,
            VALIDATOR_POLICY: True,
            None: None,
        }
