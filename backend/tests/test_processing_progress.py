from __future__ import annotations

from dataclasses import replace
from pathlib import Path

from test_transforms import _settings, _write_v21
from test_validation_conversion import _write_v3

from datasetui.conversion import convert_dataset_to_v21
from datasetui.curation.materialize import materialize_curation_recipe
from datasetui.database import Database, JobLeaseLostError
from datasetui.datasets import inspect_dataset


def _capture_progress(database: Database, monkeypatch) -> list[dict]:
    events: list[dict] = []
    original = database.update_job_progress

    def capture(job_id, *, worker_id, progress):
        events.append(progress)
        original(job_id, worker_id=worker_id, progress=progress)

    monkeypatch.setattr(database, "update_job_progress", capture)
    return events


def _register(database: Database, settings, relative_path: str) -> dict:
    candidate = inspect_dataset(
        area_root=settings.nas_root / "raw",
        storage_area="raw",
        relative_path=relative_path,
    )
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=[candidate.as_record()],
        scan_generation=generation,
    )
    return database.list_datasets()[0]


def test_curation_materialization_persists_measured_progress(
    tmp_path: Path, monkeypatch
) -> None:
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/source")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/source")
    profile = database.create_profile("Processing progress")
    recipe = database.create_curation_recipe(
        dataset_id=dataset["id"],
        profile_id=profile["id"],
        name="Progress recipe",
        selection_mode="all",
    )
    snapshot = database.snapshot_curation_recipe(recipe["id"], profile_id=profile["id"])
    payload = {"snapshot_id": snapshot["id"], "output_name": "progress-output"}
    job, _ = database.create_job(
        kind="curation.materialize",
        queue_name="cpu",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="progress-curation",
    )
    database.claim_job(job["id"], worker_id="worker", lease_seconds=120)
    events = _capture_progress(database, monkeypatch)

    materialize_curation_recipe(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job["id"],
        worker_id="worker",
    )

    stages = {event["stage"] for event in events}
    assert {
        "preparing",
        "read",
        "write",
        "statistics",
        "validate",
        "publish",
        "register",
        "complete",
    } <= stages
    assert any(
        event["stage"] == "read" and event["completed"] == event["total"] == 2
        for event in events
    )
    assert database.get_job(job["id"])["progress"]["stage"] == "complete"


def test_conversion_persists_validation_and_completion_progress(
    tmp_path: Path, monkeypatch
) -> None:
    settings = _settings(tmp_path)
    _write_v3(settings.nas_root / "raw/lab/v3")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/v3")
    profile = database.create_profile("Conversion progress")
    payload = {
        "dataset_id": dataset["id"],
        "fingerprint": dataset["fingerprint"],
        "storage_area": dataset["storage_area"],
        "relative_path": dataset["relative_path"],
        "output_name": "converted-progress",
    }
    job, _ = database.create_job(
        kind="datasets.convert_v21",
        queue_name="converter-v21",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="progress-conversion",
    )
    database.claim_job(job["id"], worker_id="converter", lease_seconds=120)
    events = _capture_progress(database, monkeypatch)

    convert_dataset_to_v21(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job["id"],
        worker_id="converter",
    )

    # Both export gates report their checked episodes.
    episode_events = [
        event
        for event in events
        if event["stage"] == "validate" and event["unit"] == "episodes"
    ]
    assert any(event["completed"] == event["total"] > 0 for event in episode_events)
    assert {event.get("current_item", "").split(" · ")[0] for event in episode_events} >= {
        "원본 Export Gate 검사",
        "변환 결과 Export Gate 검사",
    }
    assert events[-1]["stage"] == "complete"
    assert events[-1]["output_name"] == "converted-progress"


def test_conversion_records_its_gates_and_reuses_the_source_gate(
    tmp_path: Path, monkeypatch
) -> None:
    import datasetui.conversion as conversion

    settings = _settings(tmp_path)
    _write_v3(settings.nas_root / "raw/lab/v3")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/v3")
    profile = database.create_profile("Recorded gates")
    checked = []
    original = conversion.validate_dataset_root

    def counting(root, **kwargs):
        checked.append(Path(root))
        return original(root, **kwargs)

    monkeypatch.setattr(conversion, "validate_dataset_root", counting)

    def convert(name: str, settings=settings) -> None:
        payload = {
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "storage_area": dataset["storage_area"],
            "relative_path": dataset["relative_path"],
            "output_name": name,
        }
        job, _ = database.create_job(
            kind="datasets.convert_v21",
            queue_name="converter-v21",
            profile_id=profile["id"],
            payload=payload,
            idempotency_key=name,
        )
        database.claim_job(job["id"], worker_id="converter", lease_seconds=120)
        convert_dataset_to_v21(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job["id"],
            worker_id="converter",
        )

    convert("first-v21")
    source_root = settings.nas_root / "raw/lab/v3"
    assert checked.count(source_root) == 1
    (source_run,) = database.list_validation_runs(dataset["id"])
    assert source_run["mode"] == "export_gate" and source_run["status"] == "succeeded"
    output = next(
        item for item in database.list_datasets() if item["relative_path"] == "first-v21"
    )
    assert database.has_successful_export_gate(
        dataset_id=output["id"], dataset_fingerprint=output["fingerprint"]
    )

    convert("second-v21")
    # The unchanged source is not checked again; its recorded gate is reused.
    assert checked.count(source_root) == 1
    assert len(database.list_validation_runs(dataset["id"])) == 1

    convert("third-v21", replace(settings, record_job_export_gates=False))
    assert checked.count(source_root) == 2


def test_a_gate_record_that_fails_does_not_fail_the_conversion(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    """Recording a passed gate is best effort: the output is already
    published, and a missing record only means a delivery checks again."""
    import sqlite3

    settings = _settings(tmp_path)
    _write_v3(settings.nas_root / "raw/lab/v3")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/v3")
    profile = database.create_profile("Locked registry")
    payload = {
        "dataset_id": dataset["id"],
        "fingerprint": dataset["fingerprint"],
        "storage_area": dataset["storage_area"],
        "relative_path": dataset["relative_path"],
        "output_name": "locked-v21",
    }
    job, _ = database.create_job(
        kind="datasets.convert_v21",
        queue_name="converter-v21",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="locked-v21",
    )
    database.claim_job(job["id"], worker_id="converter", lease_seconds=120)

    def locked(**kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(database, "record_export_gate", locked)
    with caplog.at_level("WARNING", logger="datasetui.validation.run"):
        convert_dataset_to_v21(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job["id"],
            worker_id="converter",
        )

    assert any(
        item["relative_path"] == "locked-v21" for item in database.list_datasets()
    )
    assert database.list_validation_runs(dataset["id"]) == []
    warnings = [
        record for record in caplog.records if "export gate" in record.getMessage()
    ]
    assert len(warnings) == 2  # the source's gate and the output's


def test_processing_progress_lease_failure_stops_before_output(
    tmp_path: Path, monkeypatch
) -> None:
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/source")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/source")
    profile = database.create_profile("Lost lease")
    recipe = database.create_curation_recipe(
        dataset_id=dataset["id"],
        profile_id=profile["id"],
        name="Lease recipe",
        selection_mode="all",
    )
    snapshot = database.snapshot_curation_recipe(recipe["id"], profile_id=profile["id"])
    payload = {"snapshot_id": snapshot["id"], "output_name": "must-not-publish"}
    job, _ = database.create_job(
        kind="curation.materialize",
        queue_name="cpu",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="lost-lease-progress",
    )
    database.claim_job(job["id"], worker_id="worker", lease_seconds=120)

    def lose_lease(*args, **kwargs):
        raise JobLeaseLostError(job["id"])

    monkeypatch.setattr(database, "update_job_progress", lose_lease)

    try:
        materialize_curation_recipe(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job["id"],
            worker_id="worker",
        )
    except JobLeaseLostError:
        pass
    else:
        raise AssertionError("progress lease failure must propagate")
    assert not (settings.nas_root / "derived/must-not-publish").exists()
