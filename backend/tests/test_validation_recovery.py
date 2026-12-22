from datetime import datetime, timedelta, timezone
import pytest
from datasetui.database import JobLeaseLostError
from datasetui.tasks import _public_failure
from rq.timeouts import JobTimeoutException
from test_curation_api import _register


def test_expired_validation_fails_once_and_is_not_requeued(client, database):
    dataset = _register(database)
    profile = database.create_profile("Validation recovery")
    job, _ = database.create_job(
        kind="datasets.validate",
        queue_name="cpu",
        profile_id=profile["id"],
        payload={},
        idempotency_key="expired-validation",
    )
    database.record_validation_run(
        job_id=job["id"],
        dataset_id=dataset["id"],
        dataset_fingerprint=dataset["fingerprint"],
        mode="full",
    )
    database.claim_job(job["id"], worker_id="lost-worker", lease_seconds=120)
    expired = (
        (datetime.now(timezone.utc) - timedelta(seconds=5))
        .isoformat()
        .replace("+00:00", "Z")
    )
    with database.connect() as connection:
        connection.execute(
            "UPDATE jobs SET lease_expires_at = ? WHERE id = ?", (expired, job["id"])
        )
    # Reading the list does not recover anything: the server loop does.
    response = client.get(f"/api/v1/datasets/{dataset['id']}/validations")
    assert response.status_code == 200
    assert response.json()[0]["status"] == "running"
    assert database.requeue_expired_jobs() == []
    response = client.get(f"/api/v1/datasets/{dataset['id']}/validations")
    assert response.json()[0]["status"] == "failed"
    assert response.json()[0]["error_code"] == "validation_interrupted"
    assert database.requeue_expired_jobs() == []
    assert [e["event_type"] for e in database.list_job_events(job["id"])].count(
        "failed"
    ) == 1
    with pytest.raises(JobLeaseLostError):
        database.succeed_job(job["id"], {}, worker_id="lost-worker")


def test_live_validation_is_not_interrupted(database):
    p = database.create_profile("Active")
    j, _ = database.create_job(
        kind="datasets.validate",
        queue_name="cpu",
        profile_id=p["id"],
        payload={},
        idempotency_key="live",
    )
    database.claim_job(j["id"], worker_id="alive", lease_seconds=120)
    assert database.requeue_expired_jobs() == []
    assert database.get_job(j["id"])["status"] == "running"


def test_timeout_has_a_distinct_public_error():
    assert _public_failure(JobTimeoutException("timeout")) == (
        "job_timeout",
        "The job exceeded its execution time limit",
    )


def test_timeout_message_names_the_limit():
    # RQ's own wording; the UI shows the limit from the stored message.
    exc = JobTimeoutException("Task exceeded maximum timeout value (86400 seconds)")
    assert _public_failure(exc) == (
        "job_timeout",
        "The job exceeded its execution time limit (86400 seconds)",
    )


def test_validation_dispatch_uses_separate_timeout(client, database, monkeypatch):
    from datasetui.queueing import RecordingDispatcher

    seen = []
    original = RecordingDispatcher.enqueue

    def capture(self, **kwargs):
        seen.append(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(RecordingDispatcher, "enqueue", capture)
    dataset = _register(database)
    profile = database.create_profile("Timeout policy")
    response = client.post(
        f"/api/v1/datasets/{dataset['id']}/validations",
        json={
            "profile_id": profile["id"],
            "mode": "full",
            "idempotency_key": "timeout-policy",
        },
    )
    assert response.status_code == 202
    assert seen[-1]["job_timeout"] == 3600


def test_export_gate_and_delivery_preflight_use_the_long_timeout(
    client, database, monkeypatch
):
    """Whole-dataset hashes and decodes do not stop after one hour."""
    from datasetui.queueing import RecordingDispatcher

    seen = []
    original = RecordingDispatcher.enqueue

    def capture(self, **kwargs):
        seen.append(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(RecordingDispatcher, "enqueue", capture)
    dataset = _register(database)
    profile = database.create_profile("Export gate timeout")
    response = client.post(
        f"/api/v1/datasets/{dataset['id']}/validations",
        json={
            "profile_id": profile["id"],
            "mode": "export_gate",
            "idempotency_key": "gate-timeout",
        },
    )
    assert response.status_code == 202
    assert seen[-1]["job_timeout"] == 86400

    response = client.post(
        f"/api/v1/datasets/{dataset['id']}/deliveries/nas",
        json={
            "profile_id": profile["id"],
            "output_name": "delivered",
            "idempotency_key": "preflight-timeout",
        },
    )
    assert response.status_code == 202
    preflight = database.get_job(response.json()["validation_job_id"])
    assert preflight["kind"] == "datasets.delivery_preflight"
    assert {
        "job_id": preflight["id"],
        "queue_name": preflight["queue_name"],
        "rq_job_id": preflight["rq_job_id"],
        "job_timeout": 86400,
    } in seen


def test_a_second_delivery_to_the_same_target_names_the_running_one(client, database):
    """A repeated click does not queue the same delivery twice."""
    dataset = _register(database)
    profile = database.create_profile("Delivery twice")
    url = f"/api/v1/datasets/{dataset['id']}/deliveries/nas"
    body = {"profile_id": profile["id"], "output_name": "same-target"}

    first = client.post(url, json={**body, "idempotency_key": "click-1"})
    assert first.status_code == 202
    replay = client.post(url, json={**body, "idempotency_key": "click-1"})
    assert replay.status_code == 200 and replay.json()["id"] == first.json()["id"]

    second = client.post(url, json={**body, "idempotency_key": "click-2"})
    assert second.status_code == 409
    detail = second.json()["detail"]
    assert detail["code"] == "delivery_in_progress"
    assert detail["job"]["id"] == first.json()["id"]
    assert detail["job"]["profile_name"] == "Delivery twice"

    other = client.post(
        url,
        json={**body, "output_name": "other-target", "idempotency_key": "click-3"},
    )
    assert other.status_code == 202
