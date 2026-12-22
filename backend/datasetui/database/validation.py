"""Validation runs and the content-bound export gate."""

from __future__ import annotations

import json
import uuid
from typing import Any

from datasetui.database.errors import (
    JobLeaseLostError,
    ValidationRunActiveError,
    ValidationRunNotFoundError,
)
from datasetui.database.schema import json_dump, utc_now
from datasetui.queueing import job_queue

# Issues a polled (summary) validation list carries per run.
SUMMARY_ISSUES = 20


class ValidationMixin:
    """Validation runs and the content-bound export gate."""

    def record_validation_run(
        self,
        *,
        job_id: str,
        dataset_id: str,
        dataset_fingerprint: str,
        mode: str,
    ) -> None:
        with self.connect() as connection:
            connection.execute(
                """
                INSERT OR IGNORE INTO validation_runs(
                    job_id, dataset_id, dataset_fingerprint, mode, created_at
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (job_id, dataset_id, dataset_fingerprint, mode, utc_now()),
            )

    def record_export_gate(
        self, *, source_job_id: str, dataset_id: str, result: dict[str, Any]
    ) -> str | None:
        """Keep a passing export gate that the job ``source_job_id`` ran itself
        (on its output, or on its source) as a finished export-gate run of
        ``dataset_id``: the validation screen lists it and deliveries
        reuse it like any other run.

        The run is a succeeded ``datasets.validate`` job of the same profile
        that is never queued. Nothing is recorded unless the gate passed under
        the current validator policy and checked the dataset's registered
        revision; recording the same job's gate again returns the same run.
        Returns the run's job id, or None.
        """
        from datasetui.job_results import summarize_result
        from datasetui.policies import VALIDATOR_POLICY

        if (
            result.get("mode") != "export_gate"
            or result.get("passed") is not True
            or result.get("validator_policy") != VALIDATOR_POLICY
            or not isinstance(result.get("content_manifest"), dict)
        ):
            return None
        key = f"export-gate-of-{source_job_id}-{dataset_id}"
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            source = connection.execute(
                "SELECT profile_id FROM jobs WHERE id = ?", (source_job_id,)
            ).fetchone()
            dataset = connection.execute(
                "SELECT fingerprint, storage_area, relative_path FROM datasets "
                "WHERE id = ?",
                (dataset_id,),
            ).fetchone()
            if (
                source is None
                or dataset is None
                or dataset["fingerprint"] != result.get("fingerprint")
            ):
                return None
            existing = connection.execute(
                "SELECT id FROM jobs WHERE profile_id = ? AND idempotency_key = ?",
                (source["profile_id"], key),
            ).fetchone()
            if existing is not None:
                return str(existing["id"])
            job_id = str(uuid.uuid4())
            payload = {
                "dataset_id": dataset_id,
                "fingerprint": dataset["fingerprint"],
                "storage_area": dataset["storage_area"],
                "relative_path": dataset["relative_path"],
                "mode": "export_gate",
                "recorded_from_job_id": source_job_id,
            }
            connection.execute(
                """
                INSERT INTO jobs(
                    id, kind, queue_name, status, profile_id, payload_json,
                    idempotency_key, result_json, result_summary_json,
                    created_at, started_at, finished_at
                ) VALUES (?, 'datasets.validate', ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    job_queue("datasets.validate"),
                    source["profile_id"],
                    json_dump(payload),
                    key,
                    json_dump(result),
                    json_dump(summarize_result(result)),
                    now,
                    now,
                    now,
                ),
            )
            connection.execute(
                """
                INSERT INTO validation_runs(
                    job_id, dataset_id, dataset_fingerprint, mode, created_at
                ) VALUES (?, ?, ?, 'export_gate', ?)
                """,
                (job_id, dataset_id, dataset["fingerprint"], now),
            )
            self._append_event(
                connection,
                job_id,
                "succeeded",
                {"recorded_from_job_id": source_job_id},
                now=now,
            )
        return job_id

    def update_validation_progress(
        self, job_id: str, *, worker_id: str, progress: dict[str, Any]
    ) -> None:
        with self.connect() as connection:
            updated = connection.execute(
                """UPDATE validation_runs SET progress_json = ?
                WHERE job_id = ? AND EXISTS (
                    SELECT 1 FROM jobs WHERE id = validation_runs.job_id
                    AND status = 'running' AND worker_id = ?
                    AND lease_expires_at >= ?
                )""",
                (json_dump(progress), job_id, worker_id, utc_now()),
            ).rowcount
            if updated != 1:
                raise JobLeaseLostError(job_id)

    def list_validation_runs(
        self, dataset_id: str, *, limit: int = 100, summary: bool = False
    ) -> list[dict[str, Any]]:
        """Newest first. ``summary`` (for polling) drops the duplicate raw
        ``result_json`` and keeps only the first issues; the full result stays
        available from the job itself."""
        self.get_dataset(dataset_id)
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT v.job_id, v.dataset_id, v.dataset_fingerprint, v.mode,
                       v.created_at, j.status, j.result_json, j.error_code,
                       j.error_message, j.finished_at, j.started_at, v.progress_json
                FROM validation_runs v
                JOIN jobs j ON j.id = v.job_id
                WHERE v.dataset_id = ? AND v.deleted_at IS NULL
                ORDER BY v.created_at DESC
                LIMIT ?
                """,
                (dataset_id, limit),
            ).fetchall()
        runs = [
            {
                **{key: row[key] for key in row.keys() if key != "progress_json"},
                "progress": json.loads(row["progress_json"])
                if row["progress_json"]
                else None,
                "result": json.loads(row["result_json"])
                if row["result_json"]
                else None,
            }
            for row in rows
        ]
        if summary:
            for run in runs:
                run["result_json"] = None
                run["result_detail"] = "summary"
                result = run["result"]
                if isinstance(result, dict) and isinstance(result.get("issues"), list):
                    result["issues_total"] = len(result["issues"])
                    result["issues"] = result["issues"][:SUMMARY_ISSUES]
        return runs

    def delete_validation_run(self, dataset_id: str, job_id: str) -> None:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                """
                SELECT j.status, v.deleted_at
                FROM validation_runs v
                JOIN jobs j ON j.id = v.job_id
                WHERE v.dataset_id = ? AND v.job_id = ?
                """,
                (dataset_id, job_id),
            ).fetchone()
            if row is None:
                raise ValidationRunNotFoundError(job_id)
            if row["status"] not in {
                "succeeded",
                "failed",
                "cancelled",
                "interrupted",
            }:
                raise ValidationRunActiveError(job_id)
            if row["deleted_at"] is None:
                connection.execute(
                    "UPDATE validation_runs SET deleted_at = ? WHERE job_id = ?",
                    (utc_now(), job_id),
                )

    def has_successful_export_gate(
        self, *, dataset_id: str, dataset_fingerprint: str
    ) -> bool:
        from datasetui.policies import VALIDATOR_POLICY

        result = self.export_gate_result(
            dataset_id=dataset_id, dataset_fingerprint=dataset_fingerprint
        )
        return bool(
            result
            and result.get("job_status") == "succeeded"
            and result.get("passed") is True
            and result.get("validator_policy") == VALIDATOR_POLICY
            and isinstance(result.get("content_manifest"), dict)
            and result["content_manifest"].get("tree_sha256")
        )

    def export_gate_result(
        self,
        *,
        dataset_id: str,
        dataset_fingerprint: str,
        exclude_job_id: str | None = None,
    ) -> dict[str, Any] | None:
        with self.connect() as connection:
            row = connection.execute(
                """
                SELECT j.result_json, j.status, v.deleted_at
                FROM validation_runs v JOIN jobs j ON j.id = v.job_id
                WHERE v.dataset_id = ? AND v.dataset_fingerprint = ?
                  AND v.mode = 'export_gate'
                  AND (? IS NULL OR v.job_id != ?)
                ORDER BY v.created_at DESC, v.rowid DESC LIMIT 1
            """,
                (dataset_id, dataset_fingerprint, exclude_job_id, exclude_job_id),
            ).fetchone()
        if not row:
            return None
        if row["deleted_at"] is not None:
            return None
        result = json.loads(row["result_json"]) if row["result_json"] else {}
        return {**result, "job_status": row["status"]}
