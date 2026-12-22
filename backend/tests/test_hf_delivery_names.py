"""A taken Hugging Face repository name fails before the dataset is
hashed or copied, and a refused repository creation or upload (an HTTP 4xx) is
not an uncertain outcome. The request-time check waits a few seconds at most."""

from __future__ import annotations

from dataclasses import replace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from huggingface_hub.errors import (
    GatedRepoError,
    HfHubHTTPError,
    RepositoryNotFoundError,
)

import datasetui.huggingface as huggingface
from test_delivery import _pass_gate, _registered

from datasetui.api import create_router
from datasetui.api.delivery import HF_NAME_CHECK_TIMEOUT_SECONDS
from datasetui.delivery import transfer
from datasetui.delivery.transfer import (
    HuggingFaceExternalOperationAmbiguousError,
    upload_to_huggingface,
)
from datasetui.queueing import RecordingDispatcher
from datasetui.tasks import _public_failure
from datasetui.transform_errors import (
    DeliveryDestinationExistsError,
    DeliveryNotConfiguredError,
    DeliveryRejectedError,
)


def _not_found(repo_id: str) -> RepositoryNotFoundError:
    url = f"https://huggingface.co/api/datasets/{repo_id}"
    return RepositoryNotFoundError(
        "Repository not found",
        response=httpx.Response(404, request=httpx.Request("GET", url)),
    )


def _upload_job(tmp_path, name="taken-name"):
    settings, database, dataset, profile, _ = _registered(tmp_path)
    _pass_gate(database, dataset, profile)
    settings = replace(settings, hf_write_token="test-token")
    payload = {key: dataset[key] for key in ("fingerprint", "storage_area", "relative_path")}
    payload.update(dataset_id=dataset["id"], repo_name=name, visibility="private")
    job, _ = database.create_job(
        kind="datasets.upload_hf",
        queue_name="io",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key=name,
    )
    database.claim_job(job["id"], worker_id="worker", lease_seconds=120)
    return settings, database, payload, job


def _run(settings, database, payload, job):
    return upload_to_huggingface(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job["id"],
        worker_id="worker",
    )


def test_a_taken_name_fails_before_the_copy(tmp_path, monkeypatch):
    settings, database, payload, job = _upload_job(tmp_path)
    calls = []
    # The name is asked before the source is hashed.
    monkeypatch.setattr(
        transfer,
        "gated_source",
        lambda *args, **kwargs: pytest.fail("hashed the source for a taken name"),
    )

    class FakeApi:
        def __init__(self, **kwargs):
            pass

        def repo_exists(self, repo_id, **kwargs):
            calls.append(("exists", repo_id))
            return True

        def create_repo(self, **kwargs):
            calls.append("create")

    monkeypatch.setattr("huggingface_hub.HfApi", FakeApi)
    with pytest.raises(DeliveryDestinationExistsError) as failure:
        _run(settings, database, payload, job)
    assert calls == [("exists", "rainbowrobotics/taken-name")]
    assert not (settings.staging_root / "hf-uploads").exists()
    code, message = _public_failure(failure.value)
    assert code == "destination_exists" and "taken-name" in message
    # Nothing was created: the job is not finalizing.
    assert database.get_job(job["id"])["cancellation_guarded_at"] is None


def test_a_missing_write_token_fails_before_the_source_is_hashed(
    tmp_path, monkeypatch
):
    settings, database, payload, job = _upload_job(tmp_path)
    monkeypatch.setattr(
        transfer,
        "gated_source",
        lambda *args, **kwargs: pytest.fail("hashed the source without a token"),
    )
    with pytest.raises(DeliveryNotConfiguredError):
        _run(replace(settings, hf_write_token=None), database, payload, job)


def test_a_refused_repository_creation_is_a_name_conflict(tmp_path, monkeypatch):
    settings, database, payload, job = _upload_job(tmp_path)

    class FakeApi:
        def __init__(self, **kwargs):
            pass

        def repo_exists(self, repo_id, **kwargs):
            return False  # created by someone else meanwhile

        def create_repo(self, **kwargs):
            response = httpx.Response(
                409, request=httpx.Request("POST", "https://huggingface.co/api/repos/create")
            )
            raise HfHubHTTPError("You already created this dataset repo", response=response)

        def upload_folder(self, **kwargs):
            raise AssertionError("no upload after a refused creation")

    monkeypatch.setattr("huggingface_hub.HfApi", FakeApi)
    with pytest.raises(DeliveryDestinationExistsError):
        _run(settings, database, payload, job)


def _http_error(status: int, url: str) -> HfHubHTTPError:
    response = httpx.Response(status, request=httpx.Request("POST", url))
    return HfHubHTTPError(f"HTTP {status} from Hugging Face", response=response)


@pytest.mark.parametrize(
    ("step", "failure", "expected"),
    [
        # A refusal: nothing was created, or the commit was not made.
        ("create", 403, ("delivery_rejected", "HTTP 403")),
        ("create", 429, ("delivery_rejected", "HTTP 429")),
        ("upload", 403, ("delivery_rejected", "holds none of the dataset files")),
        ("upload", 413, ("delivery_rejected", "HTTP 413")),
        # No answer or a server error: the outcome stays uncertain.
        ("create", 503, ("external_outcome_uncertain", "HTTP 503")),
        ("upload", 500, ("external_outcome_uncertain", "HTTP 500")),
        ("upload", 408, ("external_outcome_uncertain", "HTTP 408")),
        (
            "upload",
            httpx.ReadTimeout("no answer"),
            ("external_outcome_uncertain", "(ReadTimeout)"),
        ),
    ],
)
def test_a_refusal_is_certain_and_anything_else_stays_uncertain(
    tmp_path, monkeypatch, step, failure, expected
):
    settings, database, payload, job = _upload_job(tmp_path, name="pick-up")
    uploads = []

    def fail(url):
        if isinstance(failure, Exception):
            raise failure
        raise _http_error(failure, url)

    class FakeApi:
        def __init__(self, **kwargs):
            pass

        def repo_exists(self, repo_id, **kwargs):
            return False

        def create_repo(self, **kwargs):
            if step == "create":
                fail("https://huggingface.co/api/repos/create")

        def upload_folder(self, **kwargs):
            uploads.append(kwargs["repo_id"])
            fail("https://huggingface.co/api/datasets/rainbowrobotics/pick-up/commit/main")

    monkeypatch.setattr("huggingface_hub.HfApi", FakeApi)
    code, detail = expected
    error_class = (
        DeliveryRejectedError
        if code == "delivery_rejected"
        else HuggingFaceExternalOperationAmbiguousError
    )
    with pytest.raises(error_class) as failure_info:
        _run(settings, database, payload, job)
    public_code, message = _public_failure(failure_info.value)
    assert public_code == code
    assert "rainbowrobotics/pick-up" in message and detail in message
    # The library's own text (URLs, possibly a token) is not kept.
    assert "huggingface.co" not in message
    assert uploads == ([] if step == "create" else ["rainbowrobotics/pick-up"])
    # Every outcome leaves the staging copy behind.
    assert list((settings.staging_root / "hf-uploads").iterdir()) == []


def _client(settings, database):
    app = FastAPI()
    app.include_router(create_router(database, RecordingDispatcher(), settings=settings))
    return TestClient(app)


def test_the_request_is_refused_while_the_name_is_taken(tmp_path, monkeypatch):
    settings, database, dataset, profile, _ = _registered(tmp_path)
    settings = replace(settings, hf_upload_configured=True, hf_read_token="read-token")
    existing = {"rainbowrobotics/taken"}

    class FakeApi:
        def __init__(self, token=None):
            assert token == "read-token"

        def repo_info(self, repo_id, *, timeout=None, **kwargs):
            assert timeout == HF_NAME_CHECK_TIMEOUT_SECONDS
            if repo_id not in existing:
                raise _not_found(repo_id)
            return object()

    monkeypatch.setattr(huggingface, "HfApi", FakeApi)
    client = _client(settings, database)
    url = f"/api/v1/datasets/{dataset['id']}/deliveries/huggingface"
    body = {"profile_id": profile["id"], "visibility": "private"}

    refused = client.post(url, json={**body, "repo_name": "taken", "idempotency_key": "a"})
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "destination_exists"
    assert "rainbowrobotics/taken" in refused.json()["detail"]["message"]

    accepted = client.post(url, json={**body, "repo_name": "free", "idempotency_key": "b"})
    assert accepted.status_code == 202
    # The job creates the repository: a replay of the same request still
    # answers with the job instead of refusing the now taken name.
    existing.add("rainbowrobotics/free")
    replay = client.post(url, json={**body, "repo_name": "free", "idempotency_key": "b"})
    assert replay.status_code == 200 and replay.json()["id"] == accepted.json()["id"]


def test_an_unreachable_hugging_face_leaves_the_check_to_the_job(tmp_path, monkeypatch):
    settings, database, dataset, profile, _ = _registered(tmp_path)
    settings = replace(settings, hf_upload_configured=True)

    class FakeApi:
        def __init__(self, token=None):
            pass

        def repo_info(self, repo_id, **kwargs):
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(huggingface, "HfApi", FakeApi)
    response = _client(settings, database).post(
        f"/api/v1/datasets/{dataset['id']}/deliveries/huggingface",
        json={
            "profile_id": profile["id"],
            "repo_name": "unknown",
            "visibility": "private",
            "idempotency_key": "offline",
        },
    )
    assert response.status_code == 202


def test_a_slow_hugging_face_leaves_the_check_to_the_job(tmp_path, monkeypatch):
    settings, database, dataset, profile, _ = _registered(tmp_path)
    settings = replace(settings, hf_upload_configured=True)
    waited = []

    class FakeApi:
        def __init__(self, token=None):
            pass

        def repo_info(self, repo_id, *, timeout=None, **kwargs):
            waited.append(timeout)
            raise httpx.ReadTimeout("no answer in time")

    monkeypatch.setattr(huggingface, "HfApi", FakeApi)
    response = _client(settings, database).post(
        f"/api/v1/datasets/{dataset['id']}/deliveries/huggingface",
        json={
            "profile_id": profile["id"],
            "repo_name": "slow",
            "visibility": "private",
            "idempotency_key": "slow",
        },
    )
    assert response.status_code == 202
    assert waited == [HF_NAME_CHECK_TIMEOUT_SECONDS]


def test_a_bounded_name_check_answers_as_repo_exists_does():
    answers = {
        "rainbowrobotics/present": None,
        "rainbowrobotics/gated": GatedRepoError(
            "gated",
            response=httpx.Response(
                403, request=httpx.Request("GET", "https://huggingface.co")
            ),
        ),
        "rainbowrobotics/missing": _not_found("rainbowrobotics/missing"),
    }

    class FakeApi:
        def repo_info(self, repo_id, *, repo_type, token, timeout):
            assert (repo_type, token, timeout) == ("dataset", "t", 2.5)
            if answers[repo_id] is not None:
                raise answers[repo_id]

    def exists(name):
        return huggingface.dataset_repo_exists(
            name, token="t", api=FakeApi(), timeout=2.5
        )

    assert exists("present") is True
    # A gated repository exists even when this token cannot read it.
    assert exists("gated") is True
    assert exists("missing") is False
