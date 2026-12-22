"""Dataset registry scans, names, and the recoverable trash."""

from __future__ import annotations

import uuid
from typing import Any

from datasetui.database.errors import (
    DatasetNameConflictError,
    DatasetNotFoundError,
    DatasetTrashConflictError,
)
from datasetui.database.job_outputs import OUTPUT_LOCATIONS
from datasetui.database.schema import utc_now

# Columns of a dataset row as the API returns it (see _decode_dataset).
DATASET_COLUMNS = """
    id, storage_area, relative_path, name, display_name, codebase_version,
    readiness, robot_type, total_episodes, total_frames, total_tasks, fps,
    fingerprint, scan_error, first_seen_at, last_seen_at, missing_since,
    total_bytes, file_check_json
"""

# A trash row with its purge reservation's state, the name of the requester
# of its last move or restore and the name of who moved it to the trash
# (see DatasetsMixin._trash_entries).
TRASH_ENTRY_QUERY = """
    SELECT t.*, p.state AS purge_state, r.name AS requested_by_profile_name,
           m.name AS trashed_by_profile_name
    FROM dataset_trash t
    LEFT JOIN dataset_purge_reservations p ON p.dataset_id = t.dataset_id
    LEFT JOIN profiles r ON r.id = t.requested_by_profile_id
    LEFT JOIN profiles m ON m.id = t.trashed_by_profile_id
"""
# Purge reservation states shown as the trash entry's state ('failed' is not:
# the entry is marked recovery_required instead).
PURGE_ENTRY_STATES = {
    "reserved": "purge_queued",
    "purging": "purging",
    "purged": "purged",
}


class DatasetsMixin:
    """Dataset registry scans, names, and the recoverable trash."""

    def begin_dataset_scan(self, storage_area: str) -> int:
        if storage_area not in {"raw", "derived"}:
            raise ValueError("unsupported dataset storage area")
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if (
                connection.execute(
                    "SELECT 1 FROM dataset_trash WHERE state IN ('moving', 'restoring') LIMIT 1"
                ).fetchone()
                is not None
            ):
                raise DatasetTrashConflictError("trash_operation_in_progress")
            connection.execute(
                """
                INSERT INTO dataset_scan_generations(storage_area, generation, started_at)
                VALUES (?, 1, ?)
                ON CONFLICT(storage_area) DO UPDATE SET
                    generation = dataset_scan_generations.generation + 1,
                    started_at = excluded.started_at
                """,
                (storage_area, now),
            )
            generation = connection.execute(
                """
                SELECT generation FROM dataset_scan_generations
                WHERE storage_area = ?
                """,
                (storage_area,),
            ).fetchone()[0]
        return generation

    def synchronize_datasets(
        self,
        *,
        storage_area: str,
        records: list[dict[str, Any]],
        scan_generation: int,
    ) -> dict[str, int]:
        """Atomically merge one complete storage-area scan into the registry."""

        discovered = 0
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current_generation_row = connection.execute(
                """
                SELECT generation FROM dataset_scan_generations
                WHERE storage_area = ?
                """,
                (storage_area,),
            ).fetchone()
            if (
                current_generation_row is None
                or current_generation_row["generation"] != scan_generation
            ):
                return {"discovered": 0, "missing": 0, "stale": 1}
            count_rows = "SELECT COUNT(*) FROM datasets WHERE storage_area = ?"
            rows_before = connection.execute(count_rows, (storage_area,)).fetchone()[0]
            for record in records:
                if record["storage_area"] != storage_area:
                    raise ValueError("dataset record belongs to another storage area")
                _upsert_dataset(
                    connection, record, scan_generation=scan_generation, now=now
                )
                discovered += 1
            # Rows never seen before (an existing path keeps its row and id).
            added = (
                connection.execute(count_rows, (storage_area,)).fetchone()[0]
                - rows_before
            )

            missing = connection.execute(
                """
                UPDATE datasets
                SET missing_since = ?, last_scan_generation = ?
                WHERE storage_area = ?
                  AND missing_since IS NULL
                  AND last_scan_generation < ?
                  AND NOT EXISTS (
                      SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
                  )
                """,
                (now, scan_generation, storage_area, scan_generation),
            ).rowcount

        return {"discovered": discovered, "added": added, "missing": missing}

    def register_dataset(self, record: dict[str, Any]) -> dict[str, Any] | None:
        """Upsert one dataset (a job's published output) without a full scan.

        The row is stamped with the area's current scan generation, so a full
        scan that is already running does not mark it missing, and no other
        row is touched. Unlike a full scan this never waits for a trash move.
        A path still held by a trashed dataset is not taken over: None."""
        storage_area = record["storage_area"]
        if storage_area not in {"raw", "derived"}:
            raise ValueError("unsupported dataset storage area")
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            current = connection.execute(
                "SELECT generation FROM dataset_scan_generations WHERE storage_area = ?",
                (storage_area,),
            ).fetchone()
            _upsert_dataset(
                connection,
                record,
                scan_generation=current["generation"] if current else 0,
                now=utc_now(),
            )
            row = connection.execute(
                """
                SELECT id FROM datasets
                WHERE storage_area = ? AND relative_path = ? AND fingerprint = ?
                  AND NOT EXISTS (
                      SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
                  )
                """,
                (storage_area, record["relative_path"], record["fingerprint"]),
            ).fetchone()
        return self.get_dataset(row["id"]) if row else None

    def dataset_scan_baseline(self, storage_area: str) -> dict[str, dict[str, Any]]:
        """The last scan of each registered path of the area, for skipping
        the per-file walk of unchanged trees (scan_storage_area previous=)."""
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT relative_path, readiness, file_count, total_bytes,
                       tree_directories_json, file_check_json
                FROM datasets
                WHERE storage_area = ? AND tree_directories_json IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
                  )
                """,
                (storage_area,),
            ).fetchall()
        return {row["relative_path"]: dict(row) for row in rows}

    def get_dataset(
        self, dataset_id: str, *, include_trashed: bool = False
    ) -> dict[str, Any]:
        trash_clause = (
            ""
            if include_trashed
            else (
                "AND NOT EXISTS (SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id)"
            )
        )
        with self.connect() as connection:
            row = connection.execute(
                f"""
                SELECT {DATASET_COLUMNS}
                FROM datasets WHERE id = ? {trash_clause}
                """,
                (dataset_id,),
            ).fetchone()
        if row is None:
            raise DatasetNotFoundError(dataset_id)
        return self._decode_dataset(row)

    def update_dataset_name(
        self, dataset_id: str, *, name: str, expected_name: str
    ) -> dict[str, Any]:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT name, display_name FROM datasets WHERE id = ?",
                (dataset_id,),
            ).fetchone()
            if row is None:
                raise DatasetNotFoundError(dataset_id)
            current_name = (
                row["display_name"] if row["display_name"] is not None else row["name"]
            )
            if current_name != expected_name:
                raise DatasetNameConflictError(dataset_id)
            display_name = None if name == row["name"] else name
            connection.execute(
                "UPDATE datasets SET display_name = ? WHERE id = ?",
                (display_name, dataset_id),
            )
        return self.get_dataset(dataset_id)

    def list_datasets(
        self,
        *,
        storage_area: str | None = None,
        readiness: str | None = None,
        include_missing: bool = False,
        limit: int = 100,
        sort: str = "name_asc",
        query: str | None = None,
        offset: int = 0,
        missing_only: bool = False,
    ) -> list[dict[str, Any]]:
        where, parameters = _dataset_filters(
            storage_area=storage_area,
            readiness=readiness,
            include_missing=include_missing,
            missing_only=missing_only,
            query=query,
        )
        parameters.extend((limit, offset))
        ordering = {
            "name_asc": "COALESCE(display_name, name) COLLATE NOCASE ASC",
            "name_desc": "COALESCE(display_name, name) COLLATE NOCASE DESC",
            "newest": "first_seen_at DESC",
            "oldest": "first_seen_at ASC",
        }.get(sort)
        if ordering is None:
            raise ValueError("Unsupported dataset sort")
        with self.connect() as connection:
            rows = connection.execute(
                f"""
                SELECT {DATASET_COLUMNS}
                FROM datasets
                {where}
                ORDER BY {ordering},
                         storage_area, relative_path
                LIMIT ? OFFSET ?
                """,
                parameters,
            ).fetchall()
        return [self._decode_dataset(row) for row in rows]

    def count_datasets(
        self,
        *,
        storage_area: str | None = None,
        readiness: str | None = None,
        include_missing: bool = False,
        query: str | None = None,
        missing_only: bool = False,
    ) -> dict[str, int]:
        """Totals for the rows list_datasets would return with the same filters."""
        where, parameters = _dataset_filters(
            storage_area=storage_area,
            readiness=readiness,
            include_missing=include_missing,
            missing_only=missing_only,
            query=query,
        )
        with self.connect() as connection:
            row = connection.execute(
                f"""
                SELECT COUNT(*) AS total,
                       COALESCE(SUM(readiness = 'ready' AND missing_since IS NULL), 0) AS ready,
                       COALESCE(SUM(storage_area = 'raw'), 0) AS raw,
                       COALESCE(SUM(storage_area = 'derived'), 0) AS derived,
                       COALESCE(SUM(missing_since IS NOT NULL), 0) AS missing
                FROM datasets {where}
                """,
                parameters,
            ).fetchone()
        return dict(row)

    def prepare_dataset_trash(
        self,
        dataset_id: str,
        *,
        profile_id: str,
        expected_name: str,
        expected_fingerprint: str,
    ) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._assert_active_profile(connection, profile_id)
            dataset = connection.execute(
                """
                SELECT id, storage_area, relative_path, name, display_name, fingerprint
                FROM datasets WHERE id = ?
                """,
                (dataset_id,),
            ).fetchone()
            if dataset is None:
                raise DatasetNotFoundError(dataset_id)
            existing = connection.execute(
                "SELECT state FROM dataset_trash WHERE dataset_id = ?",
                (dataset_id,),
            ).fetchone()
            if existing is not None:
                raise DatasetTrashConflictError("dataset_already_trashed")
            current_name = dataset["display_name"] or dataset["name"]
            if (
                current_name != expected_name
                or dataset["fingerprint"] != expected_fingerprint
            ):
                raise DatasetTrashConflictError("confirmation_mismatch")
            blocking = self._active_job_using_dataset(connection, dataset_id)
            if blocking is not None:
                raise DatasetTrashConflictError("dataset_in_use", job=blocking)
            connection.execute(
                """
                INSERT INTO dataset_trash(
                    dataset_id, storage_area, original_relative_path,
                    trash_relative_path, source_device, source_inode, state,
                    requested_by_profile_id, trashed_by_profile_id,
                    requested_at, trashed_at, updated_at
                ) VALUES (?, ?, ?, ?, NULL, NULL, 'moving', ?, ?, ?, NULL, ?)
                """,
                (
                    dataset_id,
                    dataset["storage_area"],
                    dataset["relative_path"],
                    f".datasetui-trash/{dataset_id}",
                    profile_id,
                    profile_id,
                    now,
                    now,
                ),
            )
        return self.get_dataset_trash(dataset_id)

    def record_dataset_trash_source_identity(
        self, dataset_id: str, *, source_device: int, source_inode: int
    ) -> dict[str, Any]:
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE dataset_trash
                SET source_device = ?, source_inode = ?, updated_at = ?
                WHERE dataset_id = ? AND state = 'moving'
                  AND source_device IS NULL AND source_inode IS NULL
                """,
                (source_device, source_inode, utc_now(), dataset_id),
            ).rowcount
        if updated != 1:
            raise DatasetTrashConflictError("trash_recovery_required")
        return self.get_dataset_trash(dataset_id)

    def finalize_dataset_trash(self, dataset_id: str) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            updated = connection.execute(
                """
                UPDATE dataset_trash
                SET state = 'trashed', trashed_at = COALESCE(trashed_at, ?),
                    updated_at = ?
                WHERE dataset_id = ? AND state = 'moving'
                """,
                (now, now, dataset_id),
            ).rowcount
            if updated != 1:
                raise DatasetTrashConflictError("trash_recovery_required")
            connection.execute(
                "UPDATE datasets SET missing_since = COALESCE(missing_since, ?) WHERE id = ?",
                (now, dataset_id),
            )
        return self.get_dataset_trash(dataset_id)

    def abort_dataset_trash(self, dataset_id: str) -> None:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "DELETE FROM dataset_trash WHERE dataset_id = ? AND state = 'moving'",
                (dataset_id,),
            )
            connection.execute(
                "UPDATE datasets SET missing_since = NULL WHERE id = ?", (dataset_id,)
            )

    def prepare_dataset_restore(
        self, dataset_id: str, *, profile_id: str, expected_fingerprint: str
    ) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._assert_active_profile(connection, profile_id)
            if connection.execute(
                "SELECT 1 FROM dataset_purge_reservations WHERE dataset_id = ? AND state IN ('reserved','purging','purged')",
                (dataset_id,),
            ).fetchone():
                raise DatasetTrashConflictError("trash_operation_in_progress")
            row = connection.execute(
                """
                SELECT t.state, d.fingerprint
                FROM dataset_trash t JOIN datasets d ON d.id = t.dataset_id
                WHERE t.dataset_id = ?
                """,
                (dataset_id,),
            ).fetchone()
            if row is None:
                raise DatasetNotFoundError(dataset_id)
            if row["state"] != "trashed":
                raise DatasetTrashConflictError("trash_recovery_required")
            if row["fingerprint"] != expected_fingerprint:
                raise DatasetTrashConflictError("confirmation_mismatch")
            blocking = self._active_job_using_dataset(connection, dataset_id)
            if blocking is not None:
                raise DatasetTrashConflictError("dataset_in_use", job=blocking)
            # The restorer becomes the requester (it alone may retry). A row
            # trashed before schema 20 keeps its requester as the mover first,
            # so a restore that goes back to the trash still names the mover
            # (SQLite evaluates every SET expression on the old row).
            connection.execute(
                """
                UPDATE dataset_trash
                SET state = 'restoring', requested_by_profile_id = ?, updated_at = ?,
                    trashed_by_profile_id = COALESCE(
                        trashed_by_profile_id, requested_by_profile_id
                    )
                WHERE dataset_id = ? AND state = 'trashed'
                """,
                (profile_id, now, dataset_id),
            )
        return self.get_dataset_trash(dataset_id)

    def finalize_dataset_restore(self, dataset_id: str) -> dict[str, Any]:
        """The restored row is stamped with its area's current scan
        generation (as register_dataset does): a scan already running may
        have walked the area while the folder was in the trash, and it must
        not mark the row missing. That scan's result stays valid, so datasets
        it found meanwhile are still registered."""
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            state = connection.execute(
                "SELECT state, storage_area FROM dataset_trash WHERE dataset_id = ?",
                (dataset_id,),
            ).fetchone()
            if state is None or state["state"] != "restoring":
                raise DatasetTrashConflictError("trash_recovery_required")
            connection.execute(
                "DELETE FROM dataset_trash WHERE dataset_id = ?", (dataset_id,)
            )
            connection.execute(
                """
                UPDATE datasets SET missing_since = NULL, last_seen_at = ?,
                    last_scan_generation = MAX(last_scan_generation, COALESCE((
                        SELECT generation FROM dataset_scan_generations
                        WHERE storage_area = ?
                    ), 0))
                WHERE id = ?
                """,
                (now, state["storage_area"], dataset_id),
            )
        return self.get_dataset(dataset_id)

    def return_dataset_restore_to_trash(self, dataset_id: str) -> dict[str, Any]:
        with self.connect() as connection:
            connection.execute(
                """
                UPDATE dataset_trash SET state = 'trashed', updated_at = ?
                WHERE dataset_id = ? AND state = 'restoring'
                """,
                (utc_now(), dataset_id),
            )
        return self.get_dataset_trash(dataset_id)

    def mark_dataset_trash_recovery_required(self, dataset_id: str) -> dict[str, Any]:
        with self.connect() as connection:
            connection.execute(
                """
                UPDATE dataset_trash SET state = 'recovery_required', updated_at = ?
                WHERE dataset_id = ?
                """,
                (utc_now(), dataset_id),
            )
        return self.get_dataset_trash(dataset_id)

    def reserve_dataset_purges(self, job_id: str, items: list[dict[str, Any]]) -> None:
        """Reserve for a queued 휴지통 비우기 job the items ({"dataset_id",
        "expected_fingerprint"}) that are still in the trash with that
        fingerprint, are not used by an active job and have no reservation.
        Nothing is reserved once the job left the queue or was asked to
        cancel."""
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            status = connection.execute(
                "SELECT status,cancellation_requested_at FROM jobs WHERE id=?", (job_id,)
            ).fetchone()
            if (
                status is None
                or status["status"] != "queued"
                or status["cancellation_requested_at"]
            ):
                return
            for item in items:
                row = connection.execute(
                    """SELECT t.state,d.fingerprint FROM dataset_trash t
                    JOIN datasets d ON d.id=t.dataset_id WHERE t.dataset_id=?""",
                    (item["dataset_id"],),
                ).fetchone()
                if (
                    row is None
                    or row["state"] != "trashed"
                    or row["fingerprint"] != item["expected_fingerprint"]
                ):
                    continue
                if self._active_job_using_dataset(connection, item["dataset_id"]):
                    continue
                connection.execute(
                    """INSERT INTO dataset_purge_reservations(dataset_id,job_id,state,updated_at)
                    VALUES (?,?,'reserved',?) ON CONFLICT(dataset_id) DO NOTHING""",
                    (item["dataset_id"], job_id, utc_now()),
                )

    def reserved_dataset_purges(self, job_id: str) -> list[Any]:
        """(dataset_id, name, file_count) of the datasets reserved for a job."""
        with self.connect() as connection:
            return connection.execute(
                """SELECT p.dataset_id, COALESCE(d.display_name, d.name) AS name,
                       d.file_count
                FROM dataset_purge_reservations p
                JOIN datasets d ON d.id = p.dataset_id
                WHERE p.job_id=? AND p.state='reserved'""",
                (job_id,),
            ).fetchall()

    def start_dataset_purge(self, dataset_id: str, job_id: str) -> int:
        """'reserved' -> 'purging'; 0 when the job no longer holds the reservation."""
        with self.connect() as connection:
            return connection.execute(
                "UPDATE dataset_purge_reservations SET state='purging',updated_at=? WHERE dataset_id=? AND job_id=? AND state='reserved'",
                (utc_now(), dataset_id, job_id),
            ).rowcount

    def finish_dataset_purge(self, dataset_id: str, job_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE dataset_purge_reservations SET state='purged',updated_at=? WHERE dataset_id=? AND job_id=?",
                (utc_now(), dataset_id, job_id),
            )

    def fail_dataset_purge(self, dataset_id: str, job_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE dataset_purge_reservations SET state='failed',updated_at=? WHERE dataset_id=? AND job_id=?",
                (utc_now(), dataset_id, job_id),
            )

    def get_dataset_trash(self, dataset_id: str) -> dict[str, Any]:
        with self.connect() as connection:
            rows = connection.execute(
                f"{TRASH_ENTRY_QUERY} WHERE t.dataset_id = ?", (dataset_id,)
            ).fetchall()
            if not rows:
                raise DatasetNotFoundError(dataset_id)
            return self._trash_entries(connection, rows)[0]

    def list_dataset_trash(
        self, *, profile_id: str, limit: int = 100
    ) -> list[dict[str, Any]]:
        with self.connect() as connection:
            self._assert_active_profile(connection, profile_id)
            rows = connection.execute(
                f"""
                {TRASH_ENTRY_QUERY}
                WHERE p.state IS NULL OR p.state != 'purged'
                ORDER BY COALESCE(t.trashed_at, t.requested_at) DESC LIMIT ?
                """,
                (limit,),
            ).fetchall()
            return self._trash_entries(connection, rows)

    def _trash_entries(self, connection: Any, rows: list[Any]) -> list[dict[str, Any]]:
        """API records of trash rows read with TRASH_ENTRY_QUERY: a purge
        reservation shows as the entry's state, and each entry carries its
        dataset row (read in one query on the same connection).

        A row trashed before schema 20 has no recorded mover until a restore
        is asked for (which records it): its requester is shown as the mover
        unless a restore was under way at the upgrade (the restorer is the
        requester then). One whose restore failed before schema 20 still
        names that restorer; nothing else recorded the mover."""
        dataset_ids = [row["dataset_id"] for row in rows]
        datasets: dict[str, dict[str, Any]] = {}
        # At most 500 entries are listed, below SQLite's parameter limit.
        if dataset_ids:
            for row in connection.execute(
                f"""
                SELECT {DATASET_COLUMNS} FROM datasets
                WHERE id IN ({",".join("?" for _ in dataset_ids)})
                """,
                dataset_ids,
            ):
                datasets[row["id"]] = self._decode_dataset(row)
        records = []
        for row in rows:
            record = dict(row)
            if record["trashed_by_profile_id"] is None and record["state"] != "restoring":
                record["trashed_by_profile_id"] = record["requested_by_profile_id"]
                record["trashed_by_profile_name"] = record["requested_by_profile_name"]
            purge_state = record.pop("purge_state")
            if purge_state in PURGE_ENTRY_STATES:
                record["state"] = PURGE_ENTRY_STATES[purge_state]
            if record["dataset_id"] not in datasets:
                raise DatasetNotFoundError(record["dataset_id"])
            record["dataset"] = datasets[record["dataset_id"]]
            records.append(record)
        return records

    def dataset_locations_for_trash(self, dataset_id: str) -> list[dict[str, Any]]:
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT id, storage_area, relative_path, root_device, root_inode
                FROM datasets
                WHERE id != ? AND missing_since IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
                  )
                """,
                (dataset_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def derived_datasets(
        self, dataset_id: str, *, limit: int = 20
    ) -> list[dict[str, Any]]:
        """Datasets made from this one, newest first: the outputs that
        succeeded jobs reading it registered when they finished (merges,
        curations, v2.1 conversions, segmentation exports; see job_outputs),
        each once with the newest job that made it, as its registry row is
        now. Outputs no longer registered are left out; trashed ones are
        listed as such. Read-only."""
        jobs = self.list_jobs(
            dataset_id=dataset_id,
            kinds=sorted(OUTPUT_LOCATIONS),
            status="succeeded",
            limit=200,
            summary=True,
        )
        made: dict[str, dict[str, Any]] = {}
        for job in jobs:
            outputs = (job["result"] or {}).get("registered_outputs")
            for output in outputs if isinstance(outputs, list) else []:
                output_id = output.get("dataset_id") if isinstance(output, dict) else None
                if isinstance(output_id, str) and output_id != dataset_id:
                    made.setdefault(
                        output_id,
                        {
                            "job_id": job["id"],
                            "kind": job["kind"],
                            "finished_at": job["finished_at"],
                        },
                    )
        # The newest 500 at most, below SQLite's parameter limit.
        wanted = list(made)[:500]
        if not wanted:
            return []
        with self.connect() as connection:
            rows = {
                row["id"]: row
                for row in connection.execute(
                    f"""
                    SELECT {DATASET_COLUMNS},
                           EXISTS (
                               SELECT 1 FROM dataset_trash t
                               WHERE t.dataset_id = datasets.id
                           ) AS trashed
                    FROM datasets WHERE id IN ({",".join("?" for _ in wanted)})
                    """,
                    wanted,
                )
            }
        derived = []
        for output_id in wanted:
            if output_id not in rows:
                continue
            dataset = self._decode_dataset(rows[output_id])
            trashed = bool(dataset.pop("trashed"))
            derived.append({"dataset": dataset, "trashed": trashed, **made[output_id]})
            if len(derived) == limit:
                break
        return derived

    def dataset_usage(self, dataset_ids: list[str]) -> list[dict[str, Any]]:
        """Work linked to each dataset (read-only; unknown ids are left out):
        segmentation workspaces and batches per profile, flags, annotations
        and recipes kept under the current metadata fingerprint and under
        earlier ones, and for a dataset whose folder is gone, registered
        datasets with the same fingerprint and episode count."""
        with self.connect() as connection:
            tables = {
                row["name"]
                for row in connection.execute(
                    """
                    SELECT name FROM sqlite_master WHERE type = 'table'
                      AND name IN ('segmentation_workspaces', 'segmentation_batches',
                                   'segmentation_templates')
                    """
                )
            }
            usage = []
            for dataset_id in dict.fromkeys(dataset_ids):
                dataset = connection.execute(
                    """
                    SELECT id, fingerprint, total_episodes, missing_since,
                           EXISTS (
                               SELECT 1 FROM dataset_trash t
                               WHERE t.dataset_id = datasets.id
                           ) AS trashed
                    FROM datasets WHERE id = ?
                    """,
                    (dataset_id,),
                ).fetchone()
                if dataset is None:
                    continue
                usage.append(
                    {
                        "dataset_id": dataset_id,
                        "segmentation": _segmentation_usage(
                            connection, dataset_id, tables
                        ),
                        **_work_by_version(
                            connection, dataset_id, dataset["fingerprint"]
                        ),
                        "same_content": (
                            _same_content(connection, dataset)
                            if dataset["missing_since"] is not None
                            and not dataset["trashed"]
                            and dataset["total_episodes"] is not None
                            else []
                        ),
                    }
                )
        return usage


def _segmentation_usage(
    connection: Any, dataset_id: str, tables: set[str]
) -> list[dict[str, Any]]:
    """Saved segmentation workspaces (episode cameras with objects), batches
    and templates (not put away) of the dataset, per profile. The tables
    exist once the segmentation API has started."""
    counts: dict[str, dict[str, Any]] = {}
    queries = (
        (
            "workspaces",
            "segmentation_workspaces",
            """
            SELECT profile_id, COUNT(*) AS count FROM segmentation_workspaces
            WHERE dataset_id = ? AND objects_json NOT IN ('', '[]')
            GROUP BY profile_id
            """,
        ),
        (
            "batches",
            "segmentation_batches",
            """
            SELECT profile_id, COUNT(*) AS count FROM segmentation_batches
            WHERE dataset_id = ? GROUP BY profile_id
            """,
        ),
        (
            "templates",
            "segmentation_templates",
            """
            SELECT profile_id, COUNT(*) AS count FROM segmentation_templates
            WHERE archived_at IS NULL
              AND json_extract(snapshot_json, '$.dataset_id') = ?
            GROUP BY profile_id
            """,
        ),
    )
    for key, table, query in queries:
        if table not in tables:
            continue
        for row in connection.execute(query, (dataset_id,)):
            entry = counts.setdefault(
                row["profile_id"],
                {
                    "profile_id": row["profile_id"],
                    "workspaces": 0,
                    "batches": 0,
                    "templates": 0,
                },
            )
            entry[key] = row["count"]
    for entry in counts.values():
        profile = connection.execute(
            "SELECT name FROM profiles WHERE id = ?", (entry["profile_id"],)
        ).fetchone()
        entry["profile_name"] = profile["name"] if profile else None
    return sorted(counts.values(), key=lambda item: item["profile_name"] or "")


def _work_by_version(
    connection: Any, dataset_id: str, fingerprint: str
) -> dict[str, dict[str, int]]:
    """Flags, annotations and recipes are kept per metadata fingerprint
    (meta/info.json): after info.json changes, earlier ones stay in the
    registry but are no longer shown with the dataset."""
    result = {
        "current_version": {"flags": 0, "annotations": 0, "recipes": 0},
        "previous_versions": {"flags": 0, "annotations": 0, "recipes": 0},
    }
    queries = {
        "flags": "SELECT dataset_fingerprint = ? AS current, COUNT(*) AS count "
        "FROM episode_flags WHERE dataset_id = ? GROUP BY 1",
        "annotations": "SELECT dataset_fingerprint = ? AS current, COUNT(*) AS count "
        "FROM episode_annotations WHERE dataset_id = ? "
        "AND (atoms_json NOT IN ('', '[]') OR task_override IS NOT NULL) GROUP BY 1",
        "recipes": "SELECT dataset_fingerprint = ? AS current, COUNT(*) AS count "
        "FROM curation_recipes WHERE dataset_id = ? AND archived_at IS NULL GROUP BY 1",
    }
    for key, query in queries.items():
        for row in connection.execute(query, (fingerprint, dataset_id)):
            version = "current_version" if row["current"] else "previous_versions"
            result[version][key] = row["count"]
    return result


def _same_content(connection: Any, dataset: Any) -> list[dict[str, Any]]:
    """Available datasets with the missing one's fingerprint and episode
    count (for example its folder moved on the NAS); only suggested."""
    rows = connection.execute(
        """
        SELECT id, COALESCE(display_name, name) AS name, storage_area, relative_path
        FROM datasets
        WHERE id != ? AND fingerprint = ? AND total_episodes = ?
          AND missing_since IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
          )
        ORDER BY storage_area, relative_path LIMIT 5
        """,
        (dataset["id"], dataset["fingerprint"], dataset["total_episodes"]),
    ).fetchall()
    return [dict(row) for row in rows]


def _upsert_dataset(
    connection: Any, record: dict[str, Any], *, scan_generation: int, now: str
) -> None:
    """Insert or refresh one scanned dataset row. A trashed row keeps its
    path; a row from a newer scan is not overwritten by an older one."""
    connection.execute(
        """
        INSERT INTO datasets(
            id, storage_area, relative_path, name, codebase_version,
            readiness, robot_type, total_episodes, total_frames,
            total_tasks, fps, fingerprint, info_mtime_ns, info_size,
            scan_error, first_seen_at, last_seen_at, missing_since,
            last_scan_generation, total_bytes, file_count, root_device,
            root_inode, tree_directories_json, file_check_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(storage_area, relative_path) DO UPDATE SET
            name = excluded.name,
            codebase_version = excluded.codebase_version,
            readiness = excluded.readiness,
            robot_type = excluded.robot_type,
            total_episodes = excluded.total_episodes,
            total_frames = excluded.total_frames,
            total_tasks = excluded.total_tasks,
            fps = excluded.fps,
            fingerprint = excluded.fingerprint,
            info_mtime_ns = excluded.info_mtime_ns,
            info_size = excluded.info_size,
            scan_error = excluded.scan_error,
            last_seen_at = excluded.last_seen_at,
            last_scan_generation = excluded.last_scan_generation,
            missing_since = NULL,
            total_bytes = excluded.total_bytes,
            file_count = excluded.file_count,
            root_device = excluded.root_device,
            root_inode = excluded.root_inode,
            tree_directories_json = excluded.tree_directories_json,
            file_check_json = excluded.file_check_json
        WHERE excluded.last_scan_generation >= datasets.last_scan_generation
          AND NOT EXISTS (
              SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id
          )
        """,
        (
            str(uuid.uuid4()),
            record["storage_area"],
            record["relative_path"],
            record["name"],
            record["codebase_version"],
            record["readiness"],
            record["robot_type"],
            record["total_episodes"],
            record["total_frames"],
            record["total_tasks"],
            record["fps"],
            record["fingerprint"],
            record["info_mtime_ns"],
            record["info_size"],
            record["scan_error"],
            now,
            now,
            scan_generation,
            # Records built before these columns existed carry none of them.
            record.get("total_bytes"),
            record.get("file_count"),
            record.get("root_device"),
            record.get("root_inode"),
            record.get("tree_directories_json"),
            record.get("file_check_json"),
        ),
    )


def _dataset_filters(
    *,
    storage_area: str | None,
    readiness: str | None,
    include_missing: bool,
    missing_only: bool,
    query: str | None,
) -> tuple[str, list[Any]]:
    """WHERE clause shared by the dataset list and its counts (trashed rows
    are never listed; missing rows only on request)."""
    clauses: list[str] = []
    parameters: list[Any] = []
    if storage_area:
        clauses.append("storage_area = ?")
        parameters.append(storage_area)
    if readiness:
        clauses.append("readiness = ?")
        parameters.append(readiness)
    if missing_only:
        clauses.append("missing_since IS NOT NULL")
    elif not include_missing:
        clauses.append("missing_since IS NULL")
    if query:
        clauses.append(
            "(COALESCE(display_name,name) LIKE ? ESCAPE '\\' OR relative_path LIKE ? ESCAPE '\\' OR robot_type LIKE ? ESCAPE '\\')"
        )
        pattern = (
            "%"
            + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            + "%"
        )
        parameters.extend((pattern, pattern, pattern))
    clauses.append(
        "NOT EXISTS (SELECT 1 FROM dataset_trash t WHERE t.dataset_id = datasets.id)"
    )
    return f"WHERE {' AND '.join(clauses)}", parameters
