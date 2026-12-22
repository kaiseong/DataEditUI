from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from datasetui.database import Database, JobLeaseLostError
from datasetui.job_cancellation import JobCancellationRequested


def _register(database: Database, path: str, area: str = "derived") -> str:
    generation = database.begin_dataset_scan(area)
    database.synchronize_datasets(
        storage_area=area,
        scan_generation=generation,
        records=[{
            "storage_area": area,
            "relative_path": path,
            "name": path.rsplit("/", 1)[-1],
            "codebase_version": "v3.0",
            "readiness": "ready",
            "robot_type": "rby1",
            "total_episodes": 2,
            "total_frames": 10,
            "total_tasks": 1,
            "fps": 30,
            "fingerprint": "a" * 64,
            "info_mtime_ns": 1,
            "info_size": 100,
            "scan_error": None,
        }],
    )
    return next(
        row["id"] for row in database.list_datasets(storage_area=area)
        if row["relative_path"] == path
    )


def _running_job(database: Database, kind: str) -> str:
    profile = database.create_profile("Output researcher")
    job, _ = database.create_job(
        kind=kind, queue_name="cpu", profile_id=profile["id"],
        payload={}, idempotency_key="output-identity",
    )
    database.claim_job(job["id"], worker_id="worker")
    return job["id"]


@pytest.mark.parametrize("kind", ["datasets.merge", "datasets.convert_v21"])
def test_single_output_binds_live_derived_identity(database: Database, kind: str) -> None:
    # Given
    dataset_id = _register(database, "nested/result")
    job_id = _running_job(database, kind)
    result = {"output": {"name": "result", "relative_path": "nested/result",
                         "episodes": 2, "manifest_sha256": "manifest"},
              "reused": False}

    # When
    finished = database.succeed_job(job_id, result, worker_id="worker")

    # Then
    assert finished["result"] == {
        **result,
        "registered_outputs": [{
            "dataset_id": dataset_id, "dataset_fingerprint": "a" * 64,
            "name": "result", "relative_path": "nested/result",
        }],
    }
    assert "registered_outputs" not in result


def test_multiple_outputs_preserve_roles_and_only_bind_live_paths(database: Database) -> None:
    # Given: one scan registers both outputs without marking the other missing.
    first_id = _register(database, "train")
    second_id = _register(database, "test")
    with database.connect() as connection:
        connection.execute("UPDATE datasets SET missing_since = NULL")
    job_id = _running_job(database, "curation.materialize")
    result = {"operation": "split", "outputs": [
        {"name": "train", "relative_path": "train", "role": "train", "frames": 6},
        {"name": "test", "relative_path": "test", "role": "test", "frames": 4},
        {"name": "absent", "relative_path": "absent", "role": "unused"},
    ]}

    # When
    finished = database.succeed_job(job_id, result, worker_id="worker")

    # Then
    assert finished["result"] == {
        **result,
        "registered_outputs": [
            {"dataset_id": first_id, "dataset_fingerprint": "a" * 64,
             "name": "train", "relative_path": "train", "role": "train"},
            {"dataset_id": second_id, "dataset_fingerprint": "a" * 64,
             "name": "test", "relative_path": "test", "role": "test"},
        ],
    }


@pytest.mark.parametrize("kind", ["segmentation.export", "segmentation.batch_export"])
def test_segmentation_preserves_existing_identity_fields(database: Database, kind: str) -> None:
    # Given
    dataset_id = _register(database, "masked")
    job_id = _running_job(database, kind)
    result = {"dataset_id": dataset_id, "fingerprint": "a" * 64,
              "output_name": "masked", "relative_path": "masked",
              "manifest_sha256": "manifest"}

    # When
    finished = database.succeed_job(job_id, result, worker_id="worker")

    # Then
    assert finished["result"] == {
        **result,
        "registered_outputs": [{
            "dataset_id": dataset_id, "dataset_fingerprint": "a" * 64,
            "name": "masked", "relative_path": "masked",
        }],
    }


@pytest.mark.parametrize("state", ["raw", "other_path", "missing", "deleted", "trashed"])
def test_unresolved_outputs_do_not_change_success(database: Database, state: str) -> None:
    # Given
    dataset_id = _register(
        database, "elsewhere/result" if state == "other_path" else "result",
        "raw" if state == "raw" else "derived",
    )
    job_id = _running_job(database, "datasets.merge")
    job = database.get_job(job_id)
    with database.connect() as connection:
        if state == "missing":
            connection.execute("UPDATE datasets SET missing_since = 'missing'")
        if state == "deleted":
            connection.execute("DELETE FROM datasets WHERE id = ?", (dataset_id,))
        if state == "trashed":
            connection.execute(
                """INSERT INTO dataset_trash(
                    dataset_id, storage_area, original_relative_path, trash_relative_path,
                    state, requested_by_profile_id, requested_at, updated_at
                ) VALUES (?, 'derived', 'result', '.trash/result', 'trashed', ?, 'now', 'now')""",
                (dataset_id, job["profile_id"]),
            )
    result = {"output": {"name": "result", "relative_path": "result"}}

    # When
    finished = database.succeed_job(job_id, result, worker_id="worker")

    # Then
    assert finished["status"] == "succeeded"
    assert finished["result"] == result


@pytest.mark.parametrize("kind", [
    "datasets.export_nas", "datasets.copy_pc_key", "datasets.copy_pc_password",
    "datasets.upload_hf", "hf.import", "segmentation.preview", "segmentation.sample",
    "segmentation.batch_prepare", "datasets.scan", "future.kind",
])
def test_non_creation_jobs_do_not_bind_derived_outputs(database: Database, kind: str) -> None:
    # Given
    _register(database, "result")
    job_id = _running_job(database, kind)
    result = {"output": {"name": "result", "relative_path": "result"},
              "outputs": [{"name": "result", "relative_path": "result"}],
              "relative_path": "result", "output_name": "result"}

    # When
    finished = database.succeed_job(job_id, result, worker_id="worker")

    # Then
    assert finished["result"] == result


def test_saved_identity_survives_path_reuse_on_api_reads(
    database: Database, client: TestClient,
) -> None:
    # Given
    original_id = _register(database, "result")
    job_id = _running_job(database, "datasets.merge")
    database.succeed_job(
        job_id, {"output": {"name": "result", "relative_path": "result"}},
        worker_id="worker",
    )
    with database.connect() as connection:
        connection.execute("DELETE FROM datasets WHERE id = ?", (original_id,))
    replacement_id = _register(database, "result")
    with database.connect() as connection:
        connection.execute("UPDATE datasets SET fingerprint = ?", ("b" * 64,))

    # When
    response = client.get(f"/api/v1/jobs/{job_id}")

    # Then
    assert response.status_code == 200
    assert replacement_id != original_id
    assert response.json()["result"]["registered_outputs"] == [{
        "dataset_id": original_id, "dataset_fingerprint": "a" * 64,
        "name": "result", "relative_path": "result",
    }]


def test_unresolved_historical_result_stays_unresolved(database: Database) -> None:
    # Given
    job_id = _running_job(database, "datasets.merge")
    result = {"output": {"name": "result", "relative_path": "result"}}
    database.succeed_job(job_id, result, worker_id="worker")
    _register(database, "result")

    # When
    historical = Database(database.path).get_job(job_id)

    # Then
    assert historical["result"] == result


def test_derived_output_ignores_raw_path_collision(database: Database) -> None:
    # Given
    _register(database, "result", "raw")
    derived_id = _register(database, "result")
    job_id = _running_job(database, "datasets.merge")
    database.begin_job_finalization(job_id, worker_id="worker")

    # When
    finished = database.succeed_job(
        job_id, {"output": {"name": "result", "relative_path": "result"}},
        worker_id="worker",
    )

    # Then
    assert finished["result"]["registered_outputs"][0]["dataset_id"] == derived_id
    assert finished["status"] == "succeeded"


@pytest.mark.parametrize("guard", ["cancelled", "wrong_worker", "already_succeeded"])
def test_identity_binding_preserves_completion_guards(database: Database, guard: str) -> None:
    # Given
    _register(database, "result")
    job_id = _running_job(database, "datasets.merge")
    result = {"output": {"name": "result", "relative_path": "result"}}
    error = JobLeaseLostError
    if guard == "cancelled":
        database.cancel_queued_job(
            job_id, profile_id=database.get_job(job_id)["profile_id"],
        )
        error = JobCancellationRequested
    if guard == "already_succeeded":
        database.succeed_job(job_id, {"original": True}, worker_id="worker")

    # When / Then
    with pytest.raises(error):
        database.succeed_job(
            job_id, result, worker_id="other" if guard == "wrong_worker" else "worker",
        )
    assert database.get_job(job_id)["result"] == (
        {"original": True} if guard == "already_succeeded" else None
    )


def test_overview_lists_datasets_made_from_this_one(
    database: Database, client: TestClient
) -> None:
    """GET /datasets/{id}/derived lists the outputs that succeeded jobs
    reading the dataset registered, newest first, by their current names; a
    trashed one says so. Failed jobs and jobs on other datasets add nothing."""
    # Given
    source = _register(database, "source", "raw")
    profile = database.create_profile("Lineage")

    def output(path: str) -> str:
        registered = database.register_dataset({
            "storage_area": "derived", "relative_path": path, "name": path,
            "codebase_version": "v2.1", "readiness": "ready", "robot_type": "rby1",
            "total_episodes": 2, "total_frames": 10, "total_tasks": 1, "fps": 30,
            "fingerprint": "b" * 64, "info_mtime_ns": 1, "info_size": 100,
            "scan_error": None,
        })
        assert registered is not None
        return registered["id"]

    def finished(
        second: int, kind: str, payload: dict, path: str, *, ok: bool = True
    ) -> None:
        job, _ = database.create_job(
            kind=kind, queue_name="cpu", profile_id=profile["id"],
            payload=payload, idempotency_key=f"made-{second}",
        )
        with database.connect() as connection:
            # A fixed creation time per job: the list is newest first.
            connection.execute(
                "UPDATE jobs SET created_at = ? WHERE id = ?",
                (f"2026-11-15T00:00:{second:02d}.000Z", job["id"]),
            )
        database.claim_job(job["id"], worker_id="worker")
        if ok:
            database.succeed_job(
                job["id"], {"output": {"name": path, "relative_path": path}},
                worker_id="worker",
            )
        else:
            database.fail_job(job["id"], "boom", "failed", worker_id="worker")

    merged = output("merged")
    converted = output("converted")
    output("failed-output")
    output("other-output")
    finished(1, "datasets.merge", {"sources": [{"id": source}]}, "merged")
    finished(2, "datasets.convert_v21", {"dataset_id": source}, "converted")
    finished(3, "datasets.merge", {"sources": [{"id": source}]}, "failed-output", ok=False)
    finished(4, "datasets.merge", {"sources": [{"id": "other"}]}, "other-output")
    database.update_dataset_name(merged, name="합친 데이터", expected_name="merged")
    with database.connect() as connection:
        connection.execute(
            """
            INSERT INTO dataset_trash(
                dataset_id, storage_area, original_relative_path,
                trash_relative_path, state, requested_by_profile_id,
                requested_at, trashed_at, updated_at
            ) VALUES (?, 'derived', 'converted', '.datasetui-trash/converted',
                      'trashed', ?, 'now', 'now', 'now')
            """,
            (converted, profile["id"]),
        )

    # When
    response = client.get(f"/api/v1/datasets/{source}/derived")

    # Then
    assert response.status_code == 200, response.text
    listed = response.json()
    assert [
        (item["dataset"]["id"], item["dataset"]["name"], item["trashed"], item["kind"])
        for item in listed
    ] == [
        (converted, "converted", True, "datasets.convert_v21"),
        (merged, "합친 데이터", False, "datasets.merge"),
    ]
    assert all(item["finished_at"] and item["job_id"] for item in listed)
    assert client.get(f"/api/v1/datasets/{merged}/derived").json() == []
    assert client.get("/api/v1/datasets/unknown/derived").status_code == 404
