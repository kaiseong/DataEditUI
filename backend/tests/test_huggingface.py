from __future__ import annotations

import json
import asyncio
from pathlib import Path
from types import SimpleNamespace

import httpx
from fastapi import FastAPI

from datasetui.api import _hf_dataset_status, create_router
from datasetui.config import Settings
from datasetui.database import Database
from datasetui.hf_errors import (
    HuggingFaceImportConflictError,
    HuggingFaceImportValidationError,
)
from datasetui.huggingface import HuggingFaceGateway, import_huggingface_dataset
from datasetui.jobs import _validate_hf_import_payload
from datasetui.queueing import RecordingDispatcher


SHA = "a" * 40
NEW_SHA = "b" * 40


def _parquet_bytes() -> bytes:
    import io

    import pyarrow as pa
    import pyarrow.parquet as pq

    buffer = io.BytesIO()
    pq.write_table(pa.table({"index": [0, 1, 2]}), buffer)
    return buffer.getvalue()


PARQUET = _parquet_bytes()


class LocalClient:
    def __init__(self, app: FastAPI):
        self.app = app

    def get(self, path: str) -> httpx.Response:
        return self.request("GET", path)

    def post(self, path: str, *, json: dict) -> httpx.Response:
        return self.request("POST", path, json=json)

    def request(self, method: str, path: str, **kwargs) -> httpx.Response:
        async def send() -> httpx.Response:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=self.app),
                base_url="http://testserver",
            ) as client:
                return await client.request(method, path, **kwargs)

        return asyncio.run(send())


class FakeGateway:
    def __init__(self, *, commit_sha: str = SHA):
        self.commit_sha = commit_sha
        self.queries: list[tuple[str | None, int]] = []

    def list_datasets(self, *, query: str | None, limit: int):
        self.queries.append((query, limit))
        return [
            {
                "repo_id": "rainbowrobotics/pick-cup",
                "name": "pick-cup",
                "private": True,
                "gated": False,
                "downloads": 12,
                "likes": 2,
                "last_modified": "2026-09-03T00:00:00Z",
                "latest_commit_sha": self.commit_sha,
                "tags": ["lerobot"],
            }
        ]

    def list_revisions(self, dataset_name: str):
        assert dataset_name == "pick-cup"
        return [{"name": "main", "kind": "branch", "commit_sha": self.commit_sha}]

    def resolve_revision(self, dataset_name: str, revision: str):
        assert dataset_name == "pick-cup"
        return {
            "repo_id": "rainbowrobotics/pick-cup",
            "requested_revision": revision,
            "commit_sha": self.commit_sha,
            "file_count": 2,
            "total_bytes": 512,
        }

    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        assert repo_id == "rainbowrobotics/pick-cup"
        assert commit_sha == self.commit_sha
        (local_dir / "meta").mkdir(parents=True, exist_ok=True)
        (local_dir / "data").mkdir(exist_ok=True)
        (local_dir / "meta" / "info.json").write_text(
            json.dumps(
                {
                    "codebase_version": "v3.0",
                    "features": {},
                    "total_episodes": 1,
                    "total_frames": 3,
                }
            ),
            encoding="utf-8",
        )
        (local_dir / "data" / "part-000.parquet").write_bytes(PARQUET)
        return local_dir


class InvalidDatasetGateway(FakeGateway):
    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        (local_dir / "meta").mkdir(parents=True)
        (local_dir / "meta" / "info.json").write_text(
            '{"codebase_version":"v3.0","features":{}}',
            encoding="utf-8",
        )
        return local_dir


def _settings(tmp_path: Path) -> Settings:
    nas_root = tmp_path / "nas"
    for directory in ("raw", "derived", "exports", "manifests"):
        (nas_root / directory).mkdir(parents=True)
    for directory in ("cache", "staging", "jobs"):
        (tmp_path / directory).mkdir()
    return Settings(
        database_path=tmp_path / "datasetui.sqlite3",
        redis_url="redis://unused",
        allowed_origins=("https://localhost",),
        nas_root=nas_root,
        cache_root=tmp_path / "cache",
        staging_root=tmp_path / "staging",
        jobs_root=tmp_path / "jobs",
    )


def _client(tmp_path: Path):
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    dispatcher = RecordingDispatcher()
    gateway = FakeGateway()
    app = FastAPI()
    app.include_router(
        create_router(
            database,
            dispatcher,
            settings=settings,
            hf_gateway=gateway,
        )
    )
    return LocalClient(app), database, dispatcher, gateway, settings


def test_hf_gateway_uses_current_list_datasets_contract() -> None:
    captured: dict = {}

    class Api:
        def list_datasets(self, **kwargs):
            captured.update(kwargs)
            return [
                SimpleNamespace(
                    id="rainbowrobotics/pick-cup",
                    private=False,
                    gated=False,
                    downloads=3,
                    likes=1,
                    last_modified=None,
                    sha=SHA,
                    tags=["lerobot"],
                ),
                SimpleNamespace(
                    id="rainbowrobotics/safe_trailing_underscore_",
                    private=False,
                    gated=False,
                    downloads=0,
                    likes=0,
                    last_modified=None,
                    sha=NEW_SHA,
                    tags=[],
                ),
            ]

    gateway = HuggingFaceGateway()
    gateway.api = Api()

    datasets = gateway.list_datasets(query="pick", limit=5)
    assert [item["name"] for item in datasets] == [
        "pick-cup",
        "safe_trailing_underscore_",
    ]
    assert captured == {
        "author": "rainbowrobotics",
        "search": "pick",
        "sort": "last_modified",
        "limit": 5,
        "token": None,
    }


def test_hf_discovery_and_revision_endpoints_are_server_scoped(tmp_path: Path) -> None:
    client, _, _, gateway, _ = _client(tmp_path)

    datasets = client.get("/api/v1/hf/datasets?q=pick").json()
    assert gateway.queries == [("pick", 100)]
    assert datasets[0]["repo_id"] == "rainbowrobotics/pick-cup"
    assert datasets[0]["status"] == "not_downloaded"
    assert "token" not in client.get("/api/v1/hf/datasets").text.lower()

    revisions = client.get("/api/v1/hf/datasets/pick-cup/revisions")
    assert revisions.status_code == 200
    assert revisions.json() == [{"name": "main", "kind": "branch", "commit_sha": SHA}]


def test_hf_list_reuses_the_remote_list_until_fresh_is_asked(tmp_path: Path) -> None:
    client, _, _, gateway, _ = _client(tmp_path)

    assert client.get("/api/v1/hf/datasets?q=pick").status_code == 200
    assert client.get("/api/v1/hf/datasets?q=pick").status_code == 200
    assert gateway.queries == [("pick", 100)]
    client.get("/api/v1/hf/datasets?q=cup")
    assert gateway.queries == [("pick", 100), ("cup", 100)]
    client.get("/api/v1/hf/datasets?q=pick&fresh=true")
    assert gateway.queries == [("pick", 100), ("cup", 100), ("pick", 100)]


def test_hf_list_cache_can_be_switched_off(tmp_path: Path) -> None:
    from dataclasses import replace

    settings = replace(_settings(tmp_path), hf_list_cache_seconds=0)
    database = Database(settings.database_path)
    database.initialize()
    gateway = FakeGateway()
    app = FastAPI()
    app.include_router(
        create_router(
            database, RecordingDispatcher(), settings=settings, hf_gateway=gateway
        )
    )
    client = LocalClient(app)

    client.get("/api/v1/hf/datasets")
    client.get("/api/v1/hf/datasets")
    assert gateway.queries == [(None, 100), (None, 100)]


def test_hf_list_status_follows_the_newest_import_request(tmp_path: Path) -> None:
    client, database, _, _, _ = _client(tmp_path)
    profile = database.create_profile("Researcher")

    def import_job(key: str, repo: str = "pick-cup") -> dict:
        job, _ = database.create_hf_import_job(
            profile_id=profile["id"],
            repo_id=f"rainbowrobotics/{repo}",
            dataset_name=repo,
            requested_revision="main",
            commit_sha=SHA,
            expected_file_count=2,
            expected_total_bytes=512,
            idempotency_key=key,
        )
        return job

    def status() -> str:
        return client.get("/api/v1/hf/datasets?fresh=true").json()[0]["status"]

    first = import_job("first")
    database.claim_job(first["id"], worker_id="w", lease_seconds=120)
    database.fail_job(first["id"], "validation_failed", "bad", worker_id="w")
    assert status() == "validation_failed"

    import_job("second")
    # More than the 200 newest imports of other repositories: the status of
    # this one is read from its own newest request, not from a job window.
    for index in range(201):
        import_job(f"other-{index}", repo=f"other-{index}")
    assert status() == "queued"


def test_hf_import_endpoint_pins_revision_and_dispatches_opaque_job(
    tmp_path: Path,
) -> None:
    client, database, dispatcher, _, _ = _client(tmp_path)
    profile_id = client.post("/api/v1/profiles", json={"name": "Researcher"}).json()[
        "id"
    ]
    response = client.post(
        "/api/v1/hf/imports",
        json={
            "profile_id": profile_id,
            "dataset_name": "pick-cup",
            "requested_revision": "main",
            "commit_sha": SHA,
            "idempotency_key": "hf-pick-cup-main",
        },
    )
    assert response.status_code == 202
    job = response.json()
    assert job["kind"] == "hf.import"
    assert job["payload"]["repo_id"] == "rainbowrobotics/pick-cup"
    assert set(job["payload"]).isdisjoint({"token", "password", "api_key"})
    assert dispatcher.enqueued == [(job["id"], "io")]
    assert database.list_hf_sources()[0]["desired_commit_sha"] == SHA

    generic = client.post(
        "/api/v1/jobs",
        json={
            "kind": "hf.import",
            "profile_id": profile_id,
            "payload": {},
            "idempotency_key": "bypass",
        },
    )
    assert generic.status_code == 422


def test_moved_revision_is_rejected_before_job_creation(tmp_path: Path) -> None:
    client, database, dispatcher, _, _ = _client(tmp_path)
    profile_id = client.post("/api/v1/profiles", json={"name": "Researcher"}).json()[
        "id"
    ]
    response = client.post(
        "/api/v1/hf/imports",
        json={
            "profile_id": profile_id,
            "dataset_name": "pick-cup",
            "requested_revision": "main",
            "commit_sha": NEW_SHA,
            "idempotency_key": "moved-ref",
        },
    )
    assert response.status_code == 409
    assert database.list_jobs() == []
    assert dispatcher.enqueued == []


def test_import_publishes_immutable_revision_and_confirmed_pointer(
    tmp_path: Path,
) -> None:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="main",
        commit_sha=SHA,
        expected_file_count=2,
        expected_total_bytes=512,
        idempotency_key="publish",
    )
    database.claim_job(job["id"], worker_id="worker-1", lease_seconds=120)

    result = import_huggingface_dataset(
        database=database,
        settings=settings,
        payload=database.get_job(job["id"])["payload"],
        job_id=job["id"],
        worker_id="worker-1",
        gateway=FakeGateway(),
    )

    revision = settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/revisions" / SHA
    assert result["current"] is True
    assert (revision / "meta/info.json").is_file()
    pointer = json.loads((revision.parent.parent / "current.json").read_text())
    assert pointer["commit_sha"] == SHA
    assert pointer["generation"] == 1
    source = database.list_hf_sources()[0]
    assert source["pointer_confirmed"] is True
    remote = {"latest_commit_sha": SHA}
    assert (
        _hf_dataset_status(
            remote=remote,
            source=source,
            latest_job=None,
            raw_root=settings.nas_root / "raw",
        )
        == "ready"
    )
    (revision.parent.parent / "current.json").write_text("{}", encoding="utf-8")
    assert (
        _hf_dataset_status(
            remote=remote,
            source=source,
            latest_job=None,
            raw_root=settings.nas_root / "raw",
        )
        == "incomplete"
    )


def test_older_import_cannot_replace_a_newer_requested_generation(
    tmp_path: Path,
) -> None:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    older, _ = database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="old",
        commit_sha=SHA,
        expected_file_count=2,
        expected_total_bytes=512,
        idempotency_key="older",
    )
    database.claim_job(older["id"], worker_id="worker-old", lease_seconds=120)
    database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="new",
        commit_sha=NEW_SHA,
        expected_file_count=2,
        expected_total_bytes=512,
        idempotency_key="newer",
    )

    result = import_huggingface_dataset(
        database=database,
        settings=settings,
        payload=database.get_job(older["id"])["payload"],
        job_id=older["id"],
        worker_id="worker-old",
        gateway=FakeGateway(),
    )
    assert result["current"] is False
    assert not (
        settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/current.json"
    ).exists()
    source = database.list_hf_sources()[0]
    assert source["desired_commit_sha"] == NEW_SHA
    assert source["current_commit_sha"] is None


def test_invalid_download_never_reaches_the_immutable_revision(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="main",
        commit_sha=SHA,
        expected_file_count=1,
        expected_total_bytes=100,
        idempotency_key="invalid-download",
    )
    database.claim_job(job["id"], worker_id="worker-1", lease_seconds=120)

    try:
        import_huggingface_dataset(
            database=database,
            settings=settings,
            payload=database.get_job(job["id"])["payload"],
            job_id=job["id"],
            worker_id="worker-1",
            gateway=InvalidDatasetGateway(),
        )
    except HuggingFaceImportValidationError:
        pass
    else:
        raise AssertionError("an incomplete dataset must not be published")
    assert not (
        settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/revisions" / SHA
    ).exists()
    assert database.list_hf_sources()[0]["current_commit_sha"] is None


def test_existing_revision_content_cannot_be_silently_replaced(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    profile = database.create_profile("Researcher")

    def create_and_claim(key: str, worker_id: str):
        job, _ = database.create_hf_import_job(
            profile_id=profile["id"],
            repo_id="rainbowrobotics/pick-cup",
            dataset_name="pick-cup",
            requested_revision="main",
            commit_sha=SHA,
            expected_file_count=2,
            expected_total_bytes=512,
            idempotency_key=key,
        )
        database.claim_job(job["id"], worker_id=worker_id, lease_seconds=120)
        return job

    first = create_and_claim("first-copy", "worker-1")
    import_huggingface_dataset(
        database=database,
        settings=settings,
        payload=database.get_job(first["id"])["payload"],
        job_id=first["id"],
        worker_id="worker-1",
        gateway=FakeGateway(),
    )
    revision = settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/revisions" / SHA
    (revision / "data/part-000.parquet").write_bytes(b"tampered")
    second = create_and_claim("second-copy", "worker-2")

    try:
        import_huggingface_dataset(
            database=database,
            settings=settings,
            payload=database.get_job(second["id"])["payload"],
            job_id=second["id"],
            worker_id="worker-2",
            gateway=FakeGateway(),
        )
    except HuggingFaceImportConflictError:
        pass
    else:
        raise AssertionError("tampered immutable content must raise a conflict")
    assert (revision / "data/part-000.parquet").read_bytes() == b"tampered"


def test_import_rejects_a_symlinked_managed_storage_component(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (settings.nas_root / "raw/hf").symlink_to(outside, target_is_directory=True)
    database = Database(settings.database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="main",
        commit_sha=SHA,
        expected_file_count=2,
        expected_total_bytes=512,
        idempotency_key="symlink-storage",
    )
    database.claim_job(job["id"], worker_id="worker-1", lease_seconds=120)

    try:
        import_huggingface_dataset(
            database=database,
            settings=settings,
            payload=database.get_job(job["id"])["payload"],
            job_id=job["id"],
            worker_id="worker-1",
            gateway=FakeGateway(),
        )
    except HuggingFaceImportValidationError:
        pass
    else:
        raise AssertionError("symlinked storage paths must be rejected")
    assert list(outside.iterdir()) == []


def test_import_request_forbids_credentials_and_path_overrides(tmp_path: Path) -> None:
    client, _, _, _, _ = _client(tmp_path)
    profile_id = client.post("/api/v1/profiles", json={"name": "Researcher"}).json()[
        "id"
    ]
    base = {
        "profile_id": profile_id,
        "dataset_name": "pick-cup",
        "requested_revision": "main",
        "commit_sha": SHA,
        "idempotency_key": "strict",
    }
    for field in ("token", "apiKey", "password_file", "path"):
        response = client.post("/api/v1/hf/imports", json={**base, field: "secret"})
        assert response.status_code == 422


def test_hf_request_accepts_shared_trailing_underscore_name_validator(
    tmp_path: Path,
) -> None:
    client, _, dispatcher, gateway, _ = _client(tmp_path)
    gateway.commit_sha = SHA
    gateway.resolve_revision = lambda dataset_name, revision: {
        "repo_id": f"rainbowrobotics/{dataset_name}",
        "requested_revision": revision,
        "commit_sha": SHA,
        "file_count": 2,
        "total_bytes": 512,
    }
    profile_id = client.post("/api/v1/profiles", json={"name": "Researcher"}).json()[
        "id"
    ]
    response = client.post(
        "/api/v1/hf/imports",
        json={
            "profile_id": profile_id,
            "dataset_name": "safe_trailing_underscore_",
            "requested_revision": "main",
            "commit_sha": SHA,
            "idempotency_key": "hf-trailing-underscore",
        },
    )
    assert response.status_code == 202
    assert response.json()["payload"]["dataset_name"] == "safe_trailing_underscore_"
    assert len(dispatcher.enqueued) == 1

    internal = _validate_hf_import_payload(response.json()["payload"])
    assert internal["repo_id"] == "rainbowrobotics/safe_trailing_underscore_"


def _claimed_import(database: Database, key: str, commit_sha: str = SHA) -> dict:
    profile = database.create_profile(f"Importer {key}")
    job, _ = database.create_hf_import_job(
        profile_id=profile["id"],
        repo_id="rainbowrobotics/pick-cup",
        dataset_name="pick-cup",
        requested_revision="main",
        commit_sha=commit_sha,
        expected_file_count=2,
        expected_total_bytes=512,
        idempotency_key=key,
    )
    database.claim_job(job["id"], worker_id=key, lease_seconds=120)
    return {**database.get_job(job["id"]), "worker": key}


def _run_import(settings: Settings, database: Database, job: dict, gateway):
    return import_huggingface_dataset(
        database=database,
        settings=settings,
        payload=job["payload"],
        job_id=job["id"],
        worker_id=job["worker"],
        gateway=gateway,
    )


class FlakyGateway(FakeGateway):
    """The first download breaks off after one file; later ones finish."""

    def __init__(self):
        super().__init__()
        self.found: list[list[str]] = []

    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        self.found.append(
            sorted(
                path.relative_to(local_dir).as_posix()
                for path in local_dir.rglob("*")
                if path.is_file()
            )
        )
        if len(self.found) == 1:
            (local_dir / "meta").mkdir()
            (local_dir / "meta" / "info.json").write_text("{", encoding="utf-8")
            from datasetui.hf_errors import HuggingFaceUnavailableError

            raise HuggingFaceUnavailableError("connection reset")
        return super().download_snapshot(
            repo_id=repo_id, commit_sha=commit_sha, local_dir=local_dir
        )


def test_failed_download_is_kept_and_resumed_by_the_next_try(tmp_path: Path) -> None:
    """The revision downloads into one fixed folder that a failure for
    a reason a retry can fix keeps; the next try continues it and a success
    deletes it."""
    import pytest

    from datasetui.hf_errors import HuggingFaceUnavailableError

    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    gateway = FlakyGateway()
    folder = settings.staging_root / "hf-imports" / f"pick-cup-{SHA}"

    first = _claimed_import(database, "first")
    with pytest.raises(HuggingFaceUnavailableError):
        _run_import(settings, database, first, gateway)
    assert (folder / "meta/info.json").read_text() == "{"
    database.fail_job(first["id"], "hf_unavailable", "down", worker_id="first")

    second = _claimed_import(database, "second")
    result = _run_import(settings, database, second, gateway)

    assert gateway.found == [[], ["meta/info.json"]]
    assert result["current"] is True
    assert not folder.exists()


def test_download_is_discarded_when_resume_is_off_or_the_revision_is_invalid(
    tmp_path: Path,
) -> None:
    import pytest
    from dataclasses import replace

    from datasetui.hf_errors import HuggingFaceUnavailableError

    settings = replace(_settings(tmp_path), hf_import_resume=False)
    database = Database(settings.database_path)
    database.initialize()
    with pytest.raises(HuggingFaceUnavailableError):
        _run_import(settings, database, _claimed_import(database, "off"), FlakyGateway())
    assert list((settings.staging_root / "hf-imports").iterdir()) == []

    settings = replace(settings, hf_import_resume=True)
    with pytest.raises(HuggingFaceImportValidationError):
        _run_import(
            settings, database, _claimed_import(database, "bad"), InvalidDatasetGateway()
        )
    assert list((settings.staging_root / "hf-imports").iterdir()) == []


class CancelledGateway(FakeGateway):
    """The person cancels while the download runs (the cancellation monitor
    raises in the job's thread)."""

    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        from datasetui.job_cancellation import JobCancellationRequested

        (local_dir / "meta").mkdir()
        (local_dir / "meta" / "info.json").write_text("{", encoding="utf-8")
        raise JobCancellationRequested("cancelled")


def test_cancelled_import_does_not_keep_its_download(tmp_path: Path) -> None:
    """No retry follows a cancel, so its download is removed
    instead of holding staging space that nothing shows."""
    import pytest

    from datasetui.job_cancellation import JobCancellationRequested

    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    with pytest.raises(JobCancellationRequested):
        _run_import(
            settings, database, _claimed_import(database, "cancel"), CancelledGateway()
        )
    assert list((settings.staging_root / "hf-imports").iterdir()) == []


def test_downloads_kept_for_other_revisions_are_removed(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    downloads = settings.staging_root / "hf-imports"
    downloads.mkdir()
    for name in (f"pick-cup-{NEW_SHA}", f"pick-cup-v2-{NEW_SHA}", "pick-cup-x"):
        (downloads / name).mkdir()
        (downloads / name / "partial").write_bytes(b"x")

    _run_import(settings, database, _claimed_import(database, "now"), FakeGateway())

    # Only the same repository's other revision; other names are not touched.
    assert sorted(path.name for path in downloads.iterdir()) == [
        f"pick-cup-v2-{NEW_SHA}",
        "pick-cup-x",
    ]


class TruncatedParquetGateway(FakeGateway):
    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        super().download_snapshot(
            repo_id=repo_id, commit_sha=commit_sha, local_dir=local_dir
        )
        (local_dir / "data" / "part-000.parquet").write_bytes(PARQUET[:-12])
        return local_dir


def test_parquet_cut_short_is_rejected_before_the_nas_copy(tmp_path: Path) -> None:
    """A newly downloaded revision whose parquet lost its footer (an
    upload that stopped mid-write) is not published; switched off, it is."""
    import pytest
    from dataclasses import replace

    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    revision = settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/revisions" / SHA

    with pytest.raises(HuggingFaceImportValidationError, match="data/part-000.parquet"):
        _run_import(
            settings, database, _claimed_import(database, "cut"), TruncatedParquetGateway()
        )
    assert not revision.exists()
    assert list((settings.staging_root / "hf-imports").iterdir()) == []

    unchecked = replace(settings, hf_import_parquet_check=False)
    _run_import(
        unchecked, database, _claimed_import(database, "unchecked"), TruncatedParquetGateway()
    )
    assert revision.is_dir()


def test_download_progress_reports_bytes_while_the_download_runs(tmp_path: Path) -> None:
    import threading

    from datasetui.huggingface import _download_progress

    events: list[dict] = []
    folder = tmp_path / "download"
    folder.mkdir()
    (folder / "done.bin").write_bytes(b"x" * 100)
    written = threading.Event()

    with _download_progress(
        events.append, folder, total=1000, item="pick-cup", interval_seconds=0.01
    ):
        (folder / ".cache").mkdir()
        (folder / ".cache" / "part.incomplete").write_bytes(b"y" * 300)
        written.set()
        for _ in range(200):
            if any(event["completed"] == 400 for event in events):
                break
            threading.Event().wait(0.01)

    assert events[0]["completed"] == 100 and events[0]["_force"] is True
    assert any(event["completed"] == 400 for event in events)
    assert {event["total"] for event in events} == {1000}
    assert {event["unit"] for event in events} == {"bytes"}


def test_download_progress_raises_a_failed_report_after_the_download(
    tmp_path: Path,
) -> None:
    import pytest

    from datasetui.huggingface import _download_progress

    calls: list[dict] = []

    def reporter(event: dict) -> None:
        calls.append(event)
        if len(calls) > 1:
            raise RuntimeError("cancelled")

    finished = []
    with pytest.raises(RuntimeError, match="cancelled"):
        with _download_progress(
            reporter, tmp_path, total=0, item="x", interval_seconds=0.01
        ):
            for _ in range(200):
                if len(calls) > 1:
                    break
                threading_wait(0.01)
            finished.append(True)
    assert finished == [True]


def threading_wait(seconds: float) -> None:
    import threading

    threading.Event().wait(seconds)


# An import registers its own revision in the NAS list ---------------------

REVISION = f"hf/rainbowrobotics/pick-cup/revisions/{SHA}"
NEW_REVISION = f"hf/rainbowrobotics/pick-cup/revisions/{NEW_SHA}"
# Columns every registry write sets by itself: the row's id, when it was first
# and last seen, and the scan generation it is stamped with.
WRITE_COLUMNS = {"id", "first_seen_at", "last_seen_at", "last_scan_generation"}


def _registry(tmp_path: Path) -> tuple[Settings, Database]:
    settings = _settings(tmp_path)
    database = Database(settings.database_path)
    database.initialize()
    return settings, database


def _stored_row(database: Database, relative_path: str = REVISION) -> dict | None:
    """Every column of the raw/ row of ``relative_path``."""
    with database.connect() as connection:
        row = connection.execute(
            "SELECT * FROM datasets WHERE storage_area = 'raw' AND relative_path = ?",
            (relative_path,),
        ).fetchone()
    return dict(row) if row else None


def _scan(monkeypatch, settings: Settings, database_path: Path | None = None) -> dict:
    """새로 확인 of raw/ (the datasets.scan handler) into the import's registry,
    or into ``database_path``."""
    from datasetui.jobs import _scan_datasets

    monkeypatch.setenv(
        "DATASETUI_DB_PATH", str(database_path or settings.database_path)
    )
    monkeypatch.setenv("DATASETUI_NAS_ROOT", str(settings.nas_root))
    return _scan_datasets({"storage_areas": ["raw"]})["storage_areas"]["raw"]


def _assert_scan_writes_the_same_row(
    tmp_path: Path, monkeypatch, settings: Settings, imported: dict
) -> None:
    """A 새로 확인 of the same NAS into a registry of its own writes the
    imported row column by column, but for WRITE_COLUMNS."""
    scanned_registry = tmp_path / f"scan-{imported['relative_path'][-8:]}.sqlite3"
    _scan(monkeypatch, settings, scanned_registry)
    scanned = _stored_row(Database(scanned_registry), imported["relative_path"])
    assert scanned is not None
    assert {key for key in imported if imported[key] != scanned[key]} <= WRITE_COLUMNS


def test_finished_import_is_in_the_nas_list_with_the_row_a_scan_writes(
    tmp_path: Path, monkeypatch
) -> None:
    """No 새로 확인 after an import: the revision is listed when the job ends,
    with the row the scan writes for that folder (readiness, sizes, counts,
    version, area, fingerprint, tree record)."""
    from datasetui import datasets as datasets_module

    # Record the tree at once, so the comparison covers that column too.
    monkeypatch.setattr(datasets_module, "RACY_MTIME_NS", 0)
    settings, database = _registry(tmp_path)

    result = _run_import(settings, database, _claimed_import(database, "now"), FakeGateway())

    (listed,) = database.list_datasets()
    assert (result["registered"], result["dataset_id"], result["readiness"]) == (
        True,
        listed["id"],
        "ready",
    )
    assert "partial_failure" not in result
    assert (
        listed["storage_area"],
        listed["relative_path"],
        listed["name"],
        listed["codebase_version"],
        listed["readiness"],
        listed["available"],
    ) == ("raw", REVISION, "pick-cup", "v3.0", "ready", True)
    imported = _stored_row(database)
    assert imported["file_count"] == 2 and imported["total_bytes"] > 0
    assert imported["tree_directories_json"] is not None
    _assert_scan_writes_the_same_row(tmp_path, monkeypatch, settings, imported)


def test_reimport_keeps_the_row_and_a_newer_revision_adds_its_own(
    tmp_path: Path, monkeypatch
) -> None:
    """A revision already on the NAS (reused) keeps its row, id and name, also
    one 새로 확인 wrote last; a newer revision of the repository is a folder
    and a row of its own, the older one stays listed, as a scan has it."""
    settings, database = _registry(tmp_path)
    first = _run_import(settings, database, _claimed_import(database, "first"), FakeGateway())
    assert _scan(monkeypatch, settings) == {"discovered": 1, "added": 0, "missing": 0}
    database.update_dataset_name(
        first["dataset_id"], name="pick-cup-main", expected_name="pick-cup"
    )

    again = _run_import(settings, database, _claimed_import(database, "again"), FakeGateway())
    assert (again["reused"], again["registered"], again["dataset_id"]) == (
        True,
        True,
        first["dataset_id"],
    )
    (row,) = database.list_datasets()
    assert (row["name"], row["readiness"]) == ("pick-cup-main", "ready")

    newer = _run_import(
        settings,
        database,
        _claimed_import(database, "newer", commit_sha=NEW_SHA),
        FakeGateway(commit_sha=NEW_SHA),
    )
    assert newer["reused"] is False and newer["registered"] is True
    assert newer["dataset_id"] != first["dataset_id"]
    assert {item["relative_path"] for item in database.list_datasets()} == {
        REVISION,
        NEW_REVISION,
    }
    assert _scan(monkeypatch, settings) == {"discovered": 2, "added": 0, "missing": 0}


def test_reimport_uses_the_record_a_scan_uses_and_keeps_the_work_on_the_row(
    tmp_path: Path, monkeypatch
) -> None:
    """A registered revision imported again (reused): the row is the one 새로
    확인 writes from the registry's last scan of the path. The tree has not
    changed, so neither walks it again, and a NAS read error at that moment
    leaves the row ready with its flags reachable instead of marking a file
    cut (which blocks every job on it until the next scan)."""
    import errno

    from datasetui import datasets as datasets_module

    monkeypatch.setattr(datasets_module, "RACY_MTIME_NS", 0)
    settings, database = _registry(tmp_path)
    first = _run_import(settings, database, _claimed_import(database, "first"), FakeGateway())
    assert _stored_row(database)["tree_directories_json"] is not None
    flagger = database.create_profile("Flagger")
    database.update_episode_flags(
        dataset_id=first["dataset_id"],
        profile_id=flagger["id"],
        expected_revision=0,
        changes=[{"episode_index": 0, "flagged": True}],
    )
    # A registry only 새로 확인 writes, holding the same record of the path.
    scanned_registry = tmp_path / "scanned.sqlite3"
    _scan(monkeypatch, settings, scanned_registry)

    def refused(*_args):
        raise OSError(errno.EIO, "Input/output error")

    monkeypatch.setattr(datasets_module, "_read_at", refused)
    again = _run_import(settings, database, _claimed_import(database, "again"), FakeGateway())

    assert (again["reused"], again["dataset_id"], again["readiness"]) == (
        True,
        first["dataset_id"],
        "ready",
    )
    flags = database.get_episode_flags(
        dataset_id=first["dataset_id"], profile_id=flagger["id"]
    )
    assert flags["episode_indices"] == [0]
    _scan(monkeypatch, settings, scanned_registry)
    imported = _stored_row(database)
    scanned = _stored_row(Database(scanned_registry))
    assert scanned["readiness"] == "ready"
    assert {key for key in imported if imported[key] != scanned[key]} <= WRITE_COLUMNS


def test_import_brings_back_a_missing_row_and_leaves_a_trashed_one(
    tmp_path: Path, monkeypatch
) -> None:
    import pytest

    from datasetui.database import DatasetTrashConflictError
    from datasetui.huggingface import _register_revision

    settings, database = _registry(tmp_path)
    first_job = _claimed_import(database, "first")
    first = _run_import(settings, database, first_job, FakeGateway())
    database.succeed_job(first_job["id"], first, worker_id=first_job["worker"])
    revision = settings.nas_root / "raw" / REVISION
    # The folder leaves the NAS: 새로 확인 marks the row missing.
    revision.rename(tmp_path / "moved-away")
    assert _scan(monkeypatch, settings)["missing"] == 1
    assert database.list_datasets() == []

    again_job = _claimed_import(database, "again")
    again = _run_import(settings, database, again_job, FakeGateway())
    database.succeed_job(again_job["id"], again, worker_id=again_job["worker"])
    assert again["reused"] is False and again["dataset_id"] == first["dataset_id"]
    (row,) = database.list_datasets()
    assert (row["available"], row["readiness"]) == (True, "ready")

    mover = database.create_profile("Mover")
    database.prepare_dataset_trash(
        row["id"],
        profile_id=mover["id"],
        expected_name=row["name"],
        expected_fingerprint=row["fingerprint"],
    )
    database.finalize_dataset_trash(row["id"])
    # An import of a path in the trash is refused when it is asked for, and a
    # trash move waits for an import of the repository: only a race meets it.
    with pytest.raises(DatasetTrashConflictError):
        _claimed_import(database, "refused")
    outcome = _register_revision(database, settings, settings.nas_root / "raw", REVISION)
    assert outcome == {
        "registered": False,
        "partial_failure": True,
        "registration_problem": "path_in_trash",
    }
    # The trashed row is not taken over, as a scan leaves it too.
    _scan(monkeypatch, settings)
    assert database.list_datasets(include_missing=True) == []
    (trashed,) = database.list_dataset_trash(profile_id=mover["id"])
    assert trashed["dataset_id"] == row["id"]


def test_failed_or_cancelled_import_registers_nothing(tmp_path: Path, monkeypatch) -> None:
    """Nothing half-written looks usable: a cancel during the NAS copy leaves
    no folder a scan could list, and an import that fails once its folder is
    in place registers nothing itself."""
    import shutil

    import pytest

    from datasetui.database import ImmutableRevisionConflictError
    from datasetui.datasets import scan_storage_area
    from datasetui.job_cancellation import JobCancellationRequested

    settings, database = _registry(tmp_path)
    revisions = settings.nas_root / "raw/hf/rainbowrobotics/pick-cup/revisions"
    copied: list[str] = []
    real_copy = shutil.copy2

    def cancel_after_one_file(source, destination, **kwargs):
        if copied:
            raise JobCancellationRequested("cancelled")
        copied.append(destination)
        return real_copy(source, destination, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(shutil, "copy2", cancel_after_one_file)
        with pytest.raises(JobCancellationRequested):
            _run_import(settings, database, _claimed_import(database, "cancel"), FakeGateway())
    assert len(copied) == 1 and ".incoming-" in copied[0]
    assert list(revisions.iterdir()) == []
    assert database.list_datasets(include_missing=True) == []
    assert scan_storage_area(settings.nas_root, "raw", max_depth=6) == []

    def conflict(**_kwargs):
        raise ImmutableRevisionConflictError("different content")

    with monkeypatch.context() as patch:
        patch.setattr(database, "record_hf_revision", conflict)
        with pytest.raises(HuggingFaceImportConflictError):
            _run_import(settings, database, _claimed_import(database, "fails"), FakeGateway())
    # The folder was renamed in place complete and verified; the next 새로
    # 확인 lists it, the failed job did not.
    assert (revisions / SHA / "meta/info.json").is_file()
    assert database.list_datasets(include_missing=True) == []


def test_import_beside_a_running_scan_keeps_one_row_and_no_missing_mark(
    tmp_path: Path, monkeypatch
) -> None:
    import threading
    import time

    from datasetui.datasets import scan_storage_area

    settings, database = _registry(tmp_path)
    # 새로 확인 started and walked raw/ before the revision was in place.
    generation = database.begin_dataset_scan("raw")
    walked = scan_storage_area(settings.nas_root, "raw", max_depth=6)
    result = _run_import(settings, database, _claimed_import(database, "beside"), FakeGateway())
    assert database.synchronize_datasets(
        storage_area="raw", records=walked, scan_generation=generation
    ) == {"discovered": 0, "added": 0, "missing": 0}
    (row,) = database.list_datasets()
    assert (row["id"], row["available"]) == (result["dataset_id"], True)
    # A scan queued behind the import, or one that walked after the folder
    # appeared, writes the same row: no second row.
    assert _scan(monkeypatch, settings) == {"discovered": 1, "added": 0, "missing": 0}
    assert [item["id"] for item in database.list_datasets()] == [row["id"]]

    # A scan's registry write (one transaction per area) holding the write
    # lock while the import registers: the registration waits for it, then
    # writes; neither waits on the other forever.
    held = threading.Event()

    def scan_transaction() -> None:
        with database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            held.set()
            time.sleep(0.5)

    real_register = database.register_dataset
    waited: list[float] = []

    def register_during_a_scan_write(record):
        writer = threading.Thread(target=scan_transaction)
        writer.start()
        assert held.wait(5)
        started = time.monotonic()
        try:
            return real_register(record)
        finally:
            waited.append(time.monotonic() - started)
            writer.join()

    monkeypatch.setattr(database, "register_dataset", register_during_a_scan_write)
    newer = _run_import(
        settings,
        database,
        _claimed_import(database, "locked", commit_sha=NEW_SHA),
        FakeGateway(commit_sha=NEW_SHA),
    )
    assert newer["registered"] is True and waited[0] >= 0.3
    assert len(database.list_datasets()) == 2


def test_two_imports_of_one_revision_at_once_list_it_once_when_complete(
    tmp_path: Path,
) -> None:
    """Two people import the same revision at the same moment: the second
    waits for the repository's lock while the first downloads, nothing is
    listed (or found by a scan) before the folder is complete, and both end
    with the same single row."""
    import threading

    from datasetui.datasets import scan_storage_area

    settings, database = _registry(tmp_path)
    downloading = threading.Event()
    release = threading.Event()

    class HeldGateway(FakeGateway):
        def download_snapshot(self, **kwargs):
            downloading.set()
            assert release.wait(10)
            return super().download_snapshot(**kwargs)

    jobs = {key: _claimed_import(database, key) for key in ("first", "second")}
    outcomes: dict[str, object] = {}

    def run(key: str, gateway: FakeGateway) -> None:
        try:
            outcomes[key] = _run_import(settings, database, jobs[key], gateway)
        except BaseException as exc:  # noqa: BLE001 - asserted below
            outcomes[key] = exc

    first = threading.Thread(target=run, args=("first", HeldGateway()))
    first.start()
    assert downloading.wait(10)
    second = threading.Thread(target=run, args=("second", FakeGateway()))
    second.start()
    second.join(0.3)
    assert second.is_alive()
    assert database.list_datasets(include_missing=True) == []
    assert scan_storage_area(settings.nas_root, "raw", max_depth=6) == []
    release.set()
    first.join(10)
    second.join(10)

    one, two = outcomes["first"], outcomes["second"]
    assert isinstance(one, dict) and isinstance(two, dict), outcomes
    assert (one["reused"], two["reused"]) == (False, True)
    assert one["registered"] is True and two["registered"] is True
    assert one["dataset_id"] == two["dataset_id"]
    (row,) = database.list_datasets(include_missing=True)
    assert (row["id"], row["readiness"]) == (one["dataset_id"], "ready")


def test_import_retried_after_a_lost_worker_registers_one_row(tmp_path: Path) -> None:
    settings, database = _registry(tmp_path)
    # The worker stops during the download: the job is queued again and its
    # second attempt registers the revision.
    job = _claimed_import(database, "lost")
    database.heartbeat_job(job["id"], worker_id=job["worker"], lease_seconds=-1)
    assert database.requeue_expired_jobs() == [job["id"]]
    database.claim_job(job["id"], worker_id="second", lease_seconds=120)
    first = _run_import(settings, database, {**job, "worker": "second"}, FakeGateway())
    assert first["registered"] is True
    # It stops again after registering, before the success is recorded: the
    # job ends interrupted (its outcome is uncertain) and is run again.
    database.heartbeat_job(job["id"], worker_id="second", lease_seconds=-1)
    assert database.requeue_expired_jobs() == []
    assert database.get_job(job["id"])["error_code"] == "finalization_outcome_uncertain"
    database.update_dataset_name(
        first["dataset_id"], name="pick-cup-kept", expected_name="pick-cup"
    )

    again = _run_import(settings, database, _claimed_import(database, "rerun"), FakeGateway())

    assert (again["reused"], again["registered"], again["dataset_id"]) == (
        True,
        True,
        first["dataset_id"],
    )
    (row,) = database.list_datasets(include_missing=True)
    assert (row["name"], row["readiness"]) == ("pick-cup-kept", "ready")


def test_registration_failure_keeps_the_finished_import_and_says_so(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    """Files in place, row not written: the job still succeeds (the download
    is not thrown away) and says so in its result and the log; the next
    새로 확인 registers the folder."""
    import logging
    import sqlite3

    from datasetui.job_results import summarize_result

    settings, database = _registry(tmp_path)

    def locked(_record):
        raise sqlite3.OperationalError("database is locked")

    job = _claimed_import(database, "locked")
    with monkeypatch.context() as patch, caplog.at_level(
        logging.ERROR, logger="datasetui.huggingface"
    ):
        patch.setattr(database, "register_dataset", locked)
        result = _run_import(settings, database, job, FakeGateway())

    assert result["current"] is True
    fields = ("registered", "partial_failure", "registration_problem", "registration_error")
    expected = (False, True, "failed", "OperationalError")
    assert tuple(result[key] for key in fields) == expected
    assert "dataset_id" not in result
    assert (settings.nas_root / "raw" / REVISION / "meta/info.json").is_file()
    assert "is on the NAS but was not registered" in caplog.text
    assert database.list_datasets(include_missing=True) == []
    # The dock and the job list read the summary: the fields stay in it.
    finished = database.succeed_job(job["id"], result, worker_id=job["worker"])
    assert finished["status"] == "succeeded"
    summary = summarize_result(result)
    assert tuple(summary[key] for key in fields) == expected

    assert _scan(monkeypatch, settings) == {"discovered": 1, "added": 1, "missing": 0}
    (row,) = database.list_datasets()
    assert (row["relative_path"], row["readiness"]) == (REVISION, "ready")


class CutVideoGateway(FakeGateway):
    """A revision whose video lost its end in the upload: the import's own
    checks (structure, parquet footers) pass, the scan's file-end check does
    not."""

    def download_snapshot(self, *, repo_id: str, commit_sha: str, local_dir: Path):
        super().download_snapshot(
            repo_id=repo_id, commit_sha=commit_sha, local_dir=local_dir
        )
        info_path = local_dir / "meta" / "info.json"
        info = json.loads(info_path.read_text(encoding="utf-8"))
        info["features"] = {
            "observation.images.top": {"dtype": "video", "shape": [8, 8, 3]}
        }
        info_path.write_text(json.dumps(info), encoding="utf-8")
        video = local_dir / "videos/observation.images.top/chunk-000/file-000.mp4"
        video.parent.mkdir(parents=True)
        # An ftyp box only: no moov, no mdat.
        video.write_bytes((16).to_bytes(4, "big") + b"ftypisom" + bytes(4))
        return local_dir


def test_import_registers_the_state_a_scan_gives_a_folder_with_a_problem(
    tmp_path: Path, monkeypatch
) -> None:
    """A file cut short, or a meta/info.json the NAS will not read at that
    moment: the row gets the readiness and error a scan gives (incomplete,
    invalid), and the result says the dataset cannot be opened yet."""
    from datasetui import datasets as datasets_module
    from datasetui.datasets import TRUNCATED_FILES_ERROR

    monkeypatch.setattr(datasets_module, "RACY_MTIME_NS", 0)
    settings, database = _registry(tmp_path)

    cut = _run_import(settings, database, _claimed_import(database, "cut"), CutVideoGateway())

    assert (cut["registered"], cut["readiness"]) == (True, "incomplete")
    imported = _stored_row(database, REVISION)
    assert imported["scan_error"] == (
        f"{TRUNCATED_FILES_ERROR}: 1 "
        "(videos/observation.images.top/chunk-000/file-000.mp4)"
    )
    _assert_scan_writes_the_same_row(tmp_path, monkeypatch, settings, imported)

    nas_raw = (settings.nas_root / "raw").resolve()
    real_read = datasets_module._read_info_safely

    def unreadable_on_the_nas(area_root, relative_path):
        if Path(area_root).resolve() == nas_raw:
            raise PermissionError("the NAS refused the read")
        return real_read(area_root, relative_path)

    monkeypatch.setattr(datasets_module, "_read_info_safely", unreadable_on_the_nas)
    unreadable = _run_import(
        settings,
        database,
        _claimed_import(database, "unreadable", commit_sha=NEW_SHA),
        FakeGateway(commit_sha=NEW_SHA),
    )

    assert (unreadable["registered"], unreadable["readiness"]) == (True, "invalid")
    imported = _stored_row(database, NEW_REVISION)
    assert imported["scan_error"] == "Unable to read meta/info.json safely"
    _assert_scan_writes_the_same_row(tmp_path, monkeypatch, settings, imported)
