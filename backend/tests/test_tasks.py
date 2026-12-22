from __future__ import annotations

from pathlib import Path
import json

import pytest

from datasetui.database import Database
from datasetui.tasks import run_job


def test_worker_claims_and_completes_job(tmp_path: Path, monkeypatch) -> None:
    database_path = tmp_path / "datasetui.sqlite3"
    monkeypatch.setenv("DATASETUI_DB_PATH", str(database_path))
    database = Database(database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_job(
        kind="phase2.smoke",
        queue_name="cpu",
        profile_id=profile["id"],
        payload={},
        idempotency_key="worker-completion",
    )

    result = run_job(job["id"])
    assert result == {"job_id": job["id"], "status": "succeeded", "claimed": True}
    stored = database.get_job(job["id"])
    assert stored["result"] == {"ok": True}
    assert [event["event_type"] for event in database.list_job_events(job["id"])] == [
        "queued",
        "running",
        "succeeded",
    ]


def test_worker_scans_nas_dataset_into_registry(tmp_path: Path, monkeypatch) -> None:
    database_path = tmp_path / "datasetui.sqlite3"
    nas_root = tmp_path / "nas"
    for area in ("raw", "derived"):
        (nas_root / area).mkdir(parents=True)
    dataset_root = nas_root / "raw" / "lab" / "demo"
    (dataset_root / "meta").mkdir(parents=True)
    (dataset_root / "data").mkdir()
    (dataset_root / "meta" / "info.json").write_text(
        json.dumps(
            {
                "codebase_version": "v2.1",
                "features": {},
                "total_episodes": 1,
                "total_frames": 10,
                "total_tasks": 1,
                "fps": 10,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("DATASETUI_DB_PATH", str(database_path))
    monkeypatch.setenv("DATASETUI_NAS_ROOT", str(nas_root))

    database = Database(database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_job(
        kind="datasets.scan",
        queue_name="io",
        profile_id=profile["id"],
        payload={"storage_areas": ["raw"]},
        idempotency_key="worker-scan",
    )

    result = run_job(job["id"])
    assert result["status"] == "succeeded"
    stored = database.get_job(job["id"])
    assert stored["result"] == {
        "storage_areas": {"raw": {"discovered": 1, "added": 1, "missing": 0}}
    }
    datasets = database.list_datasets()
    assert [(item["storage_area"], item["relative_path"]) for item in datasets] == [
        ("raw", "lab/demo")
    ]


def test_worker_does_not_persist_internal_exception_details(
    tmp_path: Path, monkeypatch
) -> None:
    database_path = tmp_path / "datasetui.sqlite3"
    monkeypatch.setenv("DATASETUI_DB_PATH", str(database_path))
    database = Database(database_path)
    database.initialize()
    profile = database.create_profile("Researcher")
    job, _ = database.create_job(
        kind="phase2.smoke",
        queue_name="cpu",
        profile_id=profile["id"],
        payload={},
        idempotency_key="worker-safe-error",
    )
    private_path = "/mnt/datasetui-nas/private/location"

    def fail_with_private_detail(kind: str, payload: dict[str, object]) -> dict:
        raise RuntimeError(f"unable to read {private_path}")

    monkeypatch.setattr("datasetui.tasks.run_registered_job", fail_with_private_detail)

    with pytest.raises(RuntimeError, match=private_path):
        run_job(job["id"])

    stored = database.get_job(job["id"])
    assert stored["status"] == "failed"
    assert stored["error_code"] == "job_failed"
    assert stored["error_message"].startswith("예상하지 못한 오류로 작업을 완료하지 못했습니다.")
    assert private_path not in stored["error_message"]


_LOG_SCRIPT = """
import logging, sys
from rq.logutils import setup_loghandlers
if sys.argv[1] == "pool":
    logging.basicConfig(level=logging.INFO)  # the adaptive pool's own setup
else:
    setup_loghandlers("INFO", name="rq.worker")  # what `rq worker` sets up
from datasetui.tasks import _show_package_logs
_show_package_logs()
_show_package_logs()
logging.getLogger("datasetui.segmentation.object_cache").info("usage line")
logging.getLogger("urllib3").info("library line")
"""


@pytest.mark.parametrize("setup", ["rq", "pool"])
def test_job_entry_prints_the_package_info_logs_once(setup: str) -> None:
    """`rq worker` gives only rq's loggers a handler, which would drop the
    package's INFO lines (segmentation disk usage, preview sizes). The job
    entry adds one for the package only, and keeps a process's own setup."""
    import subprocess
    import sys

    completed = subprocess.run(
        [sys.executable, "-c", _LOG_SCRIPT, setup],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    output = completed.stdout + completed.stderr
    assert output.count("usage line") == 1
    if setup == "rq":
        assert "INFO datasetui.segmentation.object_cache: usage line" in completed.stderr
        assert "library line" not in output
