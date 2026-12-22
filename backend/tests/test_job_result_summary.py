"""Compact job results for the polling job list (result_detail=summary)."""

from __future__ import annotations

import json

from datasetui.job_results import SUMMARY_CONTAINER_LIMIT_BYTES, summarize_result


def test_summary_keeps_scalars_and_identity_but_drops_large_lists() -> None:
    result = {
        "status": "ok",
        "episodes": 296,
        "registered_outputs": [
            {"dataset_id": "d1", "dataset_fingerprint": "f" * 64, "name": "n", "relative_path": "r"}
        ],
        "outputs": [
            {
                "name": "out",
                "relative_path": "derived/out",
                "dataset_id": "d1",
                "episodes": list(range(5000)),
                "frames": list(range(5000)),
            }
        ],
        "episode_map": [{"source": i, "target": i} for i in range(2000)],
        "small": {"a": 1, "b": [1, 2, 3]},
    }
    summary = summarize_result(result)
    assert summary is not None
    assert summary["status"] == "ok" and summary["episodes"] == 296
    assert summary["registered_outputs"] == result["registered_outputs"]
    assert summary["outputs"] == [
        {"name": "out", "relative_path": "derived/out", "dataset_id": "d1"}
    ]
    assert "episode_map" not in summary
    assert summary["small"] == {"a": 1, "b": [1, 2, 3]}
    assert len(json.dumps(summary)) < 1000


def test_summary_limit_boundary_and_none() -> None:
    assert summarize_result(None) is None
    small = {"items": ["x"] * 10}
    big = {"items": ["x" * 10] * (SUMMARY_CONTAINER_LIMIT_BYTES // 10)}
    assert summarize_result(small) == small
    assert summarize_result(big) == {}
    single = {"output": {"name": "o", "relative_path": "p", "rows": list(range(10_000))}}
    assert summarize_result(single) == {"output": {"name": "o", "relative_path": "p"}}


def test_jobs_list_result_detail_summary_drops_large_lists(client, database) -> None:
    profile = database.create_profile("Poller")
    job, _ = database.create_job(
        kind="datasets.merge", queue_name="cpu", profile_id=profile["id"],
        payload={}, idempotency_key="summary-list",
    )
    database.claim_job(job["id"], worker_id="worker")
    result = {
        "output": {"name": "merged", "relative_path": "derived/merged", "rows": list(range(20_000))},
        "episode_map": [{"source": i, "target": i} for i in range(3000)],
        "reused": False,
    }
    database.succeed_job(job["id"], result, worker_id="worker")

    full = client.get("/api/v1/jobs").json()
    assert full[0]["result"]["episode_map"][0] == {"source": 0, "target": 0}
    assert full[0]["result_detail"] == "full"

    summary = client.get("/api/v1/jobs?result_detail=summary").json()
    assert summary[0]["result_detail"] == "summary"
    assert summary[0]["result"]["output"] == {"name": "merged", "relative_path": "derived/merged"}
    assert "episode_map" not in summary[0]["result"]
    assert summary[0]["result"]["reused"] is False
    assert len(client.get("/api/v1/jobs?result_detail=summary").content) < 4000

    assert client.get("/api/v1/jobs?result_detail=verbose").status_code == 422
