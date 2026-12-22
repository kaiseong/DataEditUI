"""Connection handling, migrations and shared row decoding."""

from __future__ import annotations

import json
import sqlite3
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from datasetui.database.schema import json_dump, MIGRATIONS, utc_now


class DatabaseCore:
    """Connection handling, migrations and shared row decoding."""

    def __init__(self, path: Path):
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    applied_at TEXT NOT NULL
                )
                """
            )
            applied = {
                row["version"]
                for row in connection.execute("SELECT version FROM schema_migrations")
            }
            for version, statements in MIGRATIONS:
                if version in applied:
                    continue
                for statement in statements:
                    connection.execute(statement)
                connection.execute(
                    "INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                    (version, utc_now()),
                )

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.path, timeout=5.0)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA busy_timeout = 5000")
        deadline = time.monotonic() + 5.0
        while True:
            try:
                connection.execute("PRAGMA journal_mode = WAL")
                break
            except sqlite3.OperationalError as exc:
                if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                    connection.close()
                    raise
                time.sleep(0.025)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def ping(self) -> bool:
        with self.connect() as connection:
            return connection.execute("SELECT 1").fetchone()[0] == 1

    def schema_versions(self) -> list[int]:
        with self.connect() as connection:
            return [
                row["version"]
                for row in connection.execute(
                    "SELECT version FROM schema_migrations ORDER BY version"
                )
            ]

    @staticmethod
    def _append_event(
        connection: sqlite3.Connection,
        job_id: str,
        event_type: str,
        payload: dict[str, Any],
        *,
        now: str,
    ) -> None:
        sequence = connection.execute(
            "SELECT COALESCE(MAX(sequence), 0) + 1 FROM job_events WHERE job_id = ?",
            (job_id,),
        ).fetchone()[0]
        connection.execute(
            """
            INSERT INTO job_events(job_id, sequence, event_type, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (job_id, sequence, event_type, json_dump(payload), now),
        )

    @staticmethod
    def _decode_job(row: sqlite3.Row) -> dict[str, Any]:
        job = dict(row)
        ready = job.pop("validation_ready", 1)
        job["wait_reason"] = (
            ("credentials" if ready == -1 else "validation")
            if ready != 1 and job["status"] == "queued"
            else None
        )
        job["queue_position"] = None
        job["cancellation_requested"] = job["cancellation_requested_at"] is not None
        job["payload"] = json.loads(job.pop("payload_json"))
        result_json = job.pop("result_json")
        job["result"] = json.loads(result_json) if result_json else None
        progress_json = job.pop("progress_json")
        job["progress"] = json.loads(progress_json) if progress_json else None
        return job

    @staticmethod
    def _decode_dataset(row: sqlite3.Row) -> dict[str, Any]:
        dataset = dict(row)
        display_name = dataset.pop("display_name")
        if display_name is not None:
            dataset["name"] = display_name
        dataset["available"] = dataset.pop("missing_since") is None
        dataset["file_check"] = _decode_file_check(dataset.pop("file_check_json"))
        return dataset

    @staticmethod
    def _decode_recipe(row: sqlite3.Row) -> dict[str, Any]:
        result = dict(row)
        result["trim_config"] = json.loads(result.pop("trim_config_json"))
        result["include_annotations"] = bool(result["include_annotations"])
        result["relative_action"] = json.loads(result.pop("relative_action_json"))
        result["split_config"] = json.loads(result.pop("split_config_json"))
        return result


_FILE_PROBLEM_KINDS = frozenset({"data", "video", "episodes"})
_FILE_PROBLEM_BASES = frozenset({"info", "episodes"})


def _decode_file_check(raw: str | None) -> dict[str, Any] | None:
    """The data/video file count check of the last scan (schema 19). None for
    a row not scanned since (NULL) or a value of another shape. The scan's own
    meta/episodes facts stay internal; a problem written before "basis" and
    "cut" existed reads as an info.json count with no cut file."""
    if not raw:
        return None
    try:
        check = json.loads(raw)
    except ValueError:
        return None
    if (
        not isinstance(check, dict)
        or not isinstance(check.get("data_files"), int)
        or not isinstance(check.get("video_files"), dict)
        or not all(isinstance(count, int) for count in check["video_files"].values())
        or not isinstance(check.get("problems"), list)
    ):
        return None
    problems = []
    for problem in check["problems"]:
        if not isinstance(problem, dict):
            return None
        decoded = {
            "what": problem.get("what"),
            "key": problem.get("key"),
            "files": problem.get("files"),
            "expected": problem.get("expected"),
            "exact": problem.get("exact"),
            "basis": problem.get("basis", "info"),
            "cut": problem.get("cut", 0),
        }
        if (
            decoded["what"] not in _FILE_PROBLEM_KINDS
            or not (decoded["key"] is None or isinstance(decoded["key"], str))
            or not all(type(decoded[name]) is int for name in ("files", "expected", "cut"))
            or not isinstance(decoded["exact"], bool)
            or decoded["basis"] not in _FILE_PROBLEM_BASES
        ):
            return None
        problems.append(decoded)
    return {
        "data_files": check["data_files"],
        "video_files": check["video_files"],
        "problems": problems,
    }
