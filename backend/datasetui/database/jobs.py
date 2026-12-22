"""Job lifecycle: creation, idempotency, leases, cancellation, events."""

from __future__ import annotations

import json
import re
import sqlite3
import uuid
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any

from datasetui.database.errors import (
    IDEMPOTENCY_CONFLICT_MESSAGE,
    DatasetNotReadyError,
    DatasetTrashConflictError,
    DeliveryInProgressError,
    IdempotencyConflictError,
    JobCancellationConflictError,
    JobLeaseLostError,
    JobNotFoundError,
    JobOwnershipError,
)
from datasetui.database.job_outputs import registered_outputs
from datasetui.database.schema import json_dump, utc_after, utc_now
from datasetui.job_results import summarize_result
from datasetui.queueing import job_queue, same_queue_family

# Deliveries that write to the same kind of target -> the payload fields that
# name the target.
_DELIVERY_TARGETS = {
    ("datasets.export_nas",): ("output_name",),
    ("datasets.upload_hf",): ("repo_name",),
    ("datasets.copy_pc_key", "datasets.copy_pc_password"): (
        "host",
        "port",
        "username",
        "destination",
    ),
}

# Segmentation batch previews use "seg-batch:<batch uuid>:<item uuid>" keys;
# a preview run again after "묶음 중지" appends ":<cancelled job uuid>", and one
# the batch screen makes for an item ("반영", a confirmed candidate) a random
# uuid. Older previews of that screen have keys of their own and belong to the
# batch through the item they are bound to (_preview_batch_id).
BATCH_KEY_PREFIX = "seg-batch:"
_BATCH_PREFIX_LENGTH = len(BATCH_KEY_PREFIX) + 36 + 1


def batch_id_from_key(kind: str, idempotency_key: str) -> str | None:
    if kind != "segmentation.preview" or not idempotency_key.startswith(
        BATCH_KEY_PREFIX
    ):
        return None
    return idempotency_key[len(BATCH_KEY_PREFIX) : _BATCH_PREFIX_LENGTH - 1]


def _batch_key_range(batch_id: str) -> tuple[str, str]:
    """Index range holding every key of one batch (":" sorts just before ";")."""
    return f"{BATCH_KEY_PREFIX}{batch_id}:", f"{BATCH_KEY_PREFIX}{batch_id};"


def _like_pattern(text: str) -> str:
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


# "12", "Episode 12", "ep12", "에피소드 12": the episode a preview or sample shows.
_EPISODE_QUERY = re.compile(r"(?:(?:episode|ep|에피소드)\s*)?(\d{1,7})", re.IGNORECASE)
# A job id, or its first 8 or more characters as a job card shows them.
_JOB_ID_QUERY = re.compile(r"[0-9a-f][0-9a-f-]{7,35}", re.IGNORECASE)


def utc_timestamp(value: str) -> str:
    """An ISO 8601 time as stored in the jobs table (UTC, milliseconds, "Z")."""
    parsed = datetime.fromisoformat(value.strip())
    if parsed.tzinfo is None:
        raise ValueError("timestamp needs a time zone")
    return (
        parsed.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _hf_import_overlaps(
    payload: dict[str, Any], location: sqlite3.Row | None
) -> bool:
    """An HF import writes raw/hf/rainbowrobotics/<name>/: does that folder
    overlap the dataset's (unknown names and locations count as overlapping)."""
    if location is None:
        return True
    if location["storage_area"] != "raw":
        return False
    name = payload.get("dataset_name")
    if not isinstance(name, str) or not name:
        return True
    # casefold: a case-insensitive NAS share treats the two spellings as one.
    target = f"hf/rainbowrobotics/{name}".casefold()
    path = location["relative_path"].casefold()
    return (
        not path
        or path == target
        or path.startswith(f"{target}/")
        or target.startswith(f"{path}/")
    )


def _has_batch_items(connection: sqlite3.Connection) -> bool:
    """Segmentation tables exist once the segmentation API has started."""
    return (
        connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'segmentation_batch_items'"
        ).fetchone()
        is not None
    )


def _preview_batch_sql(alias: str, *, bound: bool) -> str:
    """SQL for the batch the preview ``alias`` belongs to (``_preview_batch_id``):
    the one its "seg-batch:" key names or, with ``bound``, the batch whose item
    is bound to it (the smallest id should there be several); NULL otherwise."""
    by_key = (
        f"CASE WHEN substr({alias}.idempotency_key, 1, {len(BATCH_KEY_PREFIX)}) "
        f"= '{BATCH_KEY_PREFIX}' THEN substr({alias}.idempotency_key, "
        f"{len(BATCH_KEY_PREFIX) + 1}, 36)"
    )
    if not bound:
        return f"{by_key} END"
    return (
        f"{by_key} ELSE (SELECT MIN(b.batch_id) FROM segmentation_batch_items b "
        f"WHERE b.preview_id = {alias}.id) END"
    )


def _preview_batch_id(
    connection: sqlite3.Connection, job_id: str, kind: str, idempotency_key: str
) -> str | None:
    """The batch a preview belongs to: the one its "seg-batch:" key names, or
    else the batch whose item is bound to it (the smallest id should there be
    several). Previews made on the batch screen with keys of their own ("반영",
    a confirmed candidate, an editor correction) belong to it this way."""
    if kind != "segmentation.preview":
        return None
    by_key = batch_id_from_key(kind, idempotency_key)
    if by_key is not None or not _has_batch_items(connection):
        return by_key
    return connection.execute(
        "SELECT MIN(batch_id) FROM segmentation_batch_items WHERE preview_id = ?",
        (job_id,),
    ).fetchone()[0]


def _batch_jobs(
    connection: sqlite3.Connection,
    batch_id: str,
    profile_id: str,
    *,
    replaced: bool,
) -> tuple[str, tuple[str, ...]]:
    """SQL selecting the ids of a batch's previews: the one bound to each item
    (a corrected preview included) and the registered ones ("seg-batch:" key).

    ``replaced=False`` leaves out registered previews whose item is now bound
    to another preview, so counts follow the review list.
    """
    low, high = _batch_key_range(batch_id)
    registered = (
        "SELECT r.id FROM jobs r WHERE r.profile_id = ? "
        "AND r.kind = 'segmentation.preview' "
        "AND r.idempotency_key >= ? AND r.idempotency_key < ?"
    )
    if not _has_batch_items(connection):
        return registered, (profile_id, low, high)
    if not replaced:
        registered += f""" AND NOT EXISTS (
            SELECT 1 FROM segmentation_batch_items i
            WHERE i.id = substr(r.idempotency_key, {_BATCH_PREFIX_LENGTH + 1}, 36)
              AND i.batch_id = ? AND i.preview_id IS NOT NULL AND i.preview_id != r.id)"""
    return (
        "SELECT preview_id FROM segmentation_batch_items "
        f"WHERE batch_id = ? AND preview_id IS NOT NULL UNION {registered}",
        (batch_id, profile_id, low, high, *(() if replaced else (batch_id,))),
    )


def _batch_status(counts: dict[str, int]) -> str | None:
    """One state for a folded batch: active while any preview is, then failed,
    succeeded or cancelled (stopped)."""
    for status in ("running", "queued"):
        if counts.get(status):
            return status
    if counts.get("failed") or counts.get("interrupted"):
        return "failed"
    if counts.get("succeeded"):
        return "succeeded"
    return "cancelled" if counts else None


def cpu_job_counts(database_path) -> tuple[int, int]:
    """(running, queued) jobs of the 'cpu' queue, read from the registry file
    without a Database: the adaptive pool only reads, with a 2 s lock wait."""
    with sqlite3.connect(f"file:{database_path}?mode=ro", uri=True, timeout=2) as db:
        rows = dict(
            db.execute(
                "SELECT status,COUNT(*) FROM jobs WHERE queue_name='cpu' AND status IN ('running','queued') GROUP BY status"
            )
        )
    return rows.get("running", 0), rows.get("queued", 0)


class JobsMixin:
    """Job lifecycle: creation, idempotency, leases, cancellation, events."""

    def create_job(
        self,
        *,
        kind: str,
        queue_name: str,
        profile_id: str,
        payload: dict[str, Any],
        idempotency_key: str,
    ) -> tuple[dict[str, Any], bool]:
        self.get_profile(profile_id)
        existing = self._job_for_idempotency(profile_id, idempotency_key)
        if existing is not None:
            return self._resolve_idempotent_job(
                existing,
                kind=kind,
                queue_name=queue_name,
                payload=payload,
            )

        job_id = str(uuid.uuid4())
        now = utc_now()
        try:
            with self.connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                self._assert_job_creation_allowed(connection, payload, kind=kind)
                connection.execute(
                    """
                    INSERT INTO jobs(
                        id, kind, queue_name, status, profile_id, payload_json,
                        idempotency_key, created_at
                    ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)
                    """,
                    (
                        job_id,
                        kind,
                        queue_name,
                        profile_id,
                        json_dump(payload),
                        idempotency_key,
                        now,
                    ),
                )
                self._append_event(
                    connection,
                    job_id,
                    "queued",
                    {"kind": kind, "queue": queue_name},
                    now=now,
                )
        except sqlite3.IntegrityError as exc:
            if "jobs.profile_id, jobs.idempotency_key" in str(exc):
                existing = self._job_for_idempotency(profile_id, idempotency_key)
                if existing is not None:
                    return self._resolve_idempotent_job(
                        existing,
                        kind=kind,
                        queue_name=queue_name,
                        payload=payload,
                    )
            raise
        return self.get_job(job_id), True

    def create_delivery_with_validation(
        self,
        *,
        kind: str,
        profile_id: str,
        payload: dict[str, Any],
        idempotency_key: str,
    ) -> tuple[dict[str, Any], bool]:
        self.get_profile(profile_id)
        queue_name = job_queue(kind)
        check_queue = job_queue("datasets.delivery_preflight")
        existing = self._job_for_idempotency(profile_id, idempotency_key)
        if existing is not None:
            return self._resolve_idempotent_job(
                existing, kind=kind, queue_name=queue_name, payload=payload
            )
        now = utc_now()
        job_id = str(uuid.uuid4())
        check_payload = {
            key: payload[key]
            for key in ("dataset_id", "fingerprint", "storage_area", "relative_path")
        }
        check_payload["mode"] = "export_gate"
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT id FROM jobs WHERE profile_id = ? AND idempotency_key = ?",
                (profile_id, idempotency_key),
            ).fetchone()
            if existing:
                existing_id = existing["id"]
            else:
                existing_id = None
                self._assert_job_creation_allowed(connection, payload, kind=kind)
                check = connection.execute(
                    """SELECT id FROM jobs WHERE kind = 'datasets.delivery_preflight'
                    AND profile_id = ? AND status IN ('queued','running') AND cancellation_requested_at IS NULL
                    AND payload_json = ? ORDER BY created_at LIMIT 1""",
                    (profile_id, json_dump(check_payload)),
                ).fetchone()
                check_id = check["id"] if check else str(uuid.uuid4())
                if check is None:
                    connection.execute(
                        """INSERT INTO jobs(id,kind,queue_name,status,profile_id,payload_json,idempotency_key,created_at)
                        VALUES (?,'datasets.delivery_preflight',?,'queued',?,?,?,?)""",
                        (
                            check_id,
                            check_queue,
                            profile_id,
                            json_dump(check_payload),
                            f"delivery-check-{check_id}",
                            now,
                        ),
                    )
                    connection.execute(
                        "INSERT INTO validation_runs(job_id,dataset_id,dataset_fingerprint,mode,created_at) VALUES (?,?,?,'export_gate',?)",
                        (check_id, payload["dataset_id"], payload["fingerprint"], now),
                    )
                    self._append_event(
                        connection,
                        check_id,
                        "queued",
                        {"kind": "datasets.delivery_preflight", "queue": check_queue},
                        now=now,
                    )
                ready = -1 if kind == "datasets.copy_pc_password" else 0
                connection.execute(
                    """INSERT INTO jobs(id,kind,queue_name,status,profile_id,payload_json,idempotency_key,created_at,validation_job_id,validation_ready)
                    VALUES (?,?,?,'queued',?,?,?,?,?,?)""",
                    (
                        job_id,
                        kind,
                        queue_name,
                        profile_id,
                        json_dump(payload),
                        idempotency_key,
                        now,
                        check_id,
                        ready,
                    ),
                )
                self._append_event(
                    connection,
                    job_id,
                    "queued",
                    {"kind": kind, "queue": queue_name, "validation_job_id": check_id},
                    now=now,
                )
        if existing_id:
            return self._resolve_idempotent_job(
                self.get_job(existing_id),
                kind=kind,
                queue_name=queue_name,
                payload=payload,
            )
        return self.get_job(job_id), True

    def release_delivery_validation(self, job_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE jobs SET validation_ready = 1 WHERE id = ? AND status = 'queued' AND validation_ready = 0",
                (job_id,),
            )

    def fail_waiting_job(self, job_id: str, code: str, message: str) -> None:
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            changed = connection.execute(
                "UPDATE jobs SET status='failed',error_code=?,error_message=?,finished_at=? WHERE id=? AND status='queued'",
                (code, message, now, job_id),
            ).rowcount
            if changed:
                self._append_event(
                    connection, job_id, "failed", {"error_code": code}, now=now
                )

    def release_delivery_credential_wait(self, job_id: str) -> None:
        """A queued password copy whose password is now stored waits for its
        validation instead (validation_ready -1 -> 0)."""
        with self.connect() as connection:
            connection.execute(
                "UPDATE jobs SET validation_ready=0 WHERE id=? AND status='queued' AND validation_ready=-1",
                (job_id,),
            )

    def queued_password_deliveries(self) -> list[sqlite3.Row]:
        """(id, validation_ready, created_at) of every queued password copy."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id,validation_ready,created_at FROM jobs WHERE kind='datasets.copy_pc_password' AND status='queued'"
            ).fetchall()

    def deliveries_waiting_for_validation(self) -> list[sqlite3.Row]:
        """(id, validation_job_id, validation_ready) of every queued job that
        has a validation job and is not waiting for credentials."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id,validation_job_id,validation_ready FROM jobs WHERE status='queued' AND validation_job_id IS NOT NULL AND validation_ready >= 0"
            ).fetchall()

    def sweep_ended_delivery_jobs(
        self,
    ) -> tuple[list[sqlite3.Row], list[sqlite3.Row], list[sqlite3.Row]]:
        """In one transaction: the ended password copies (id), the active
        preflight checks no active delivery waits for (id) and the trash
        purges whose job ended while 'purging' (dataset_id). Those purge
        reservations become 'failed'; 'reserved' ones of ended jobs are
        removed."""
        with self.connect() as connection:
            terminal = connection.execute(
                "SELECT id FROM jobs WHERE kind='datasets.copy_pc_password' AND status NOT IN ('queued','running')"
            ).fetchall()
            orphan_checks = connection.execute("""SELECT id FROM jobs c WHERE c.kind='datasets.delivery_preflight' AND c.status IN ('queued','running') AND c.cancellation_requested_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.validation_job_id=c.id AND d.status IN ('queued','running'))""").fetchall()
            crashed_purges = connection.execute(
                "SELECT dataset_id FROM dataset_purge_reservations WHERE state='purging' AND job_id IN (SELECT id FROM jobs WHERE status NOT IN ('queued','running'))"
            ).fetchall()
            connection.execute(
                "UPDATE dataset_purge_reservations SET state='failed' WHERE state='purging' AND job_id IN (SELECT id FROM jobs WHERE status NOT IN ('queued','running'))"
            )
            connection.execute(
                "DELETE FROM dataset_purge_reservations WHERE state='reserved' AND job_id IN (SELECT id FROM jobs WHERE status NOT IN ('queued','running'))"
            )
        return terminal, orphan_checks, crashed_purges

    def jobs_awaiting_dispatch_retry(self) -> list[sqlite3.Row]:
        """(id) of the queued, ready jobs whose queue dispatch failed."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id FROM jobs WHERE status='queued' AND validation_ready=1 AND error_code='queue_unavailable'"
            ).fetchall()

    def mark_enqueued(self, job_id: str, rq_job_id: str) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs SET rq_job_id = ?, enqueued_at = ?
                WHERE id = ? AND status = 'queued'
                """,
                (rq_job_id, now, job_id),
            ).rowcount
            if updated != 1:
                raise JobNotFoundError(job_id)
            self._append_event(
                connection,
                job_id,
                "dispatched",
                {"rq_job_id": rq_job_id},
                now=now,
            )
        return self.get_job(job_id)

    def record_dispatch_error(self, job_id: str, message: str) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs SET error_code = 'queue_unavailable', error_message = ?
                WHERE id = ? AND status = 'queued'
                  AND (error_code IS NULL OR error_code != 'queue_unavailable')
                """,
                (message, job_id),
            ).rowcount
            if updated == 1:
                self._append_event(
                    connection,
                    job_id,
                    "dispatch_uncertain",
                    {"error_code": "queue_unavailable"},
                    now=now,
                )
        return self.get_job(job_id)

    def clear_dispatch_error(self, job_id: str) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs SET error_code = NULL, error_message = NULL
                WHERE id = ? AND status = 'queued' AND error_code = 'queue_unavailable'
                """,
                (job_id,),
            ).rowcount
            if updated == 1:
                self._append_event(
                    connection,
                    job_id,
                    "dispatch_recovered",
                    {},
                    now=now,
                )
        return self.get_job(job_id)

    def claim_job(
        self,
        job_id: str,
        *,
        worker_id: str = "manual",
        lease_seconds: int = 120,
    ) -> dict[str, Any] | None:
        now = utc_now()
        lease_expires_at = utc_after(lease_seconds)
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs
                SET status = 'running', started_at = ?,
                    error_code = NULL, error_message = NULL,
                    worker_id = ?, heartbeat_at = ?, lease_expires_at = ?,
                    attempt = attempt + 1, progress_json = NULL
                WHERE id = ? AND status = 'queued' AND validation_ready = 1
                """,
                (now, worker_id, now, lease_expires_at, job_id),
            ).rowcount
            if updated != 1:
                return None
            self._append_event(connection, job_id, "running", {}, now=now)
        return self.get_job(job_id)

    def request_job_cancellation(
        self, job_id: str, *, profile_id: str, only_queued: bool = False
    ) -> dict[str, Any]:
        """Cancel queued work or persist a cooperative running cancellation.

        ``only_queued`` cancels a job only while it waits in its queue: a
        running one is returned as it is, without a cancellation request.
        """

        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                """
                SELECT profile_id, status, cancellation_requested_at,
                       cancellation_guarded_at
                FROM jobs WHERE id = ?
                """,
                (job_id,),
            ).fetchone()
            if row is None:
                raise JobNotFoundError(job_id)
            if row["profile_id"] != profile_id:
                raise JobOwnershipError(job_id)
            if row["status"] == "cancelled":
                pass
            elif row["status"] == "queued":
                connection.execute(
                    """
                    UPDATE jobs
                    SET status = 'cancelled', finished_at = ?,
                        error_code = NULL, error_message = NULL,
                        cancellation_requested_at = ?
                    WHERE id = ? AND status = 'queued'
                    """,
                    (now, now, job_id),
                )
                self._append_event(
                    connection,
                    job_id,
                    "cancelled",
                    {"reason": "cancelled_by_user"},
                    now=now,
                )
            elif row["status"] == "running" and only_queued:
                pass
            elif row["status"] == "running":
                if row["cancellation_guarded_at"] is not None:
                    raise JobCancellationConflictError(
                        job_id, "running", reason="finalizing"
                    )
                if row["cancellation_requested_at"] is None:
                    connection.execute(
                        """
                        UPDATE jobs SET cancellation_requested_at = ?
                        WHERE id = ? AND status = 'running'
                          AND cancellation_guarded_at IS NULL
                          AND cancellation_requested_at IS NULL
                        """,
                        (now, job_id),
                    )
                    self._append_event(
                        connection,
                        job_id,
                        "cancellation_requested",
                        {"reason": "cancelled_by_user"},
                        now=now,
                    )
            else:
                raise JobCancellationConflictError(job_id, row["status"])
        return self.get_job(job_id)

    def cancel_queued_job(self, job_id: str, *, profile_id: str) -> dict[str, Any]:
        return self.request_job_cancellation(job_id, profile_id=profile_id)

    def is_job_cancellation_requested(
        self, job_id: str, *, worker_id: str
    ) -> bool:
        with self.connect() as connection:
            row = connection.execute(
                """
                SELECT cancellation_requested_at FROM jobs
                WHERE id = ? AND status = 'running' AND worker_id = ?
                """,
                (job_id, worker_id),
            ).fetchone()
        return row is not None and row["cancellation_requested_at"] is not None

    def begin_job_finalization(self, job_id: str, *, worker_id: str) -> None:
        from datasetui.job_cancellation import JobCancellationRequested

        now = utc_now()
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs SET cancellation_guarded_at = ?
                WHERE id = ? AND status = 'running' AND worker_id = ?
                  AND lease_expires_at >= ?
                  AND cancellation_requested_at IS NULL
                  AND cancellation_guarded_at IS NULL
                """,
                (now, job_id, worker_id, now),
            ).rowcount
            if updated == 1:
                self._append_event(connection, job_id, "finalizing", {}, now=now)
                return
            row = connection.execute(
                """
                SELECT status, worker_id, lease_expires_at,
                       cancellation_requested_at, cancellation_guarded_at,
                       validation_job_id, validation_ready,
                       (SELECT name FROM profiles WHERE profiles.id = jobs.profile_id) AS profile_name
                FROM jobs WHERE id = ?
                """,
                (job_id,),
            ).fetchone()
            if (
                row is not None
                and row["status"] == "running"
                and row["worker_id"] == worker_id
                and row["lease_expires_at"] is not None
                and row["lease_expires_at"] >= now
                and row["cancellation_requested_at"] is None
                and row["cancellation_guarded_at"] is not None
            ):
                return
            if row is not None and row["cancellation_requested_at"] is not None:
                raise JobCancellationRequested(job_id)
        raise JobLeaseLostError(job_id)

    def complete_job_cancellation(self, job_id: str, *, worker_id: str) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs
                SET status = 'cancelled', finished_at = ?, result_json = NULL,
                    result_summary_json = NULL, error_code = NULL, error_message = NULL,
                    worker_id = NULL, heartbeat_at = NULL, lease_expires_at = NULL
                WHERE id = ? AND status = 'running' AND worker_id = ?
                  AND cancellation_requested_at IS NOT NULL
                  AND cancellation_guarded_at IS NULL
                """,
                (now, job_id, worker_id),
            ).rowcount
            if updated != 1:
                raise JobLeaseLostError(job_id)
            self._append_event(
                connection,
                job_id,
                "cancelled",
                {"reason": "cancelled_by_user"},
                now=now,
            )
        return self.get_job(job_id)

    def heartbeat_job(self, job_id: str, *, worker_id: str, lease_seconds: int) -> bool:
        now = utc_now()
        with self.connect() as connection:
            return (
                connection.execute(
                    """
                    UPDATE jobs SET heartbeat_at = ?, lease_expires_at = ?
                    WHERE id = ? AND status = 'running' AND worker_id = ?
                    """,
                    (now, utc_after(lease_seconds), job_id, worker_id),
                ).rowcount
                == 1
            )

    def requeue_expired_jobs(self, *, max_attempts: int = 0) -> list[str]:
        """Requeue running jobs whose worker stopped renewing the lease.

        ``max_attempts`` > 0 fails a job that already lost its worker on that
        many claims (worker_lost_repeated) instead of starting it over again.
        """
        now = utc_now()
        requeued: list[str] = []
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                """
                SELECT id, kind, attempt, cancellation_requested_at,
                       cancellation_guarded_at FROM jobs
                WHERE status = 'running'
                  AND lease_expires_at IS NOT NULL
                  AND lease_expires_at < ?
                """,
                (now,),
            ).fetchall()
            for row in rows:
                if (
                    row["cancellation_requested_at"] is not None
                    and row["cancellation_guarded_at"] is None
                ):
                    updated = connection.execute(
                        """
                        UPDATE jobs
                        SET status = 'cancelled', finished_at = ?,
                            error_code = NULL, error_message = NULL,
                            worker_id = NULL, heartbeat_at = NULL,
                            lease_expires_at = NULL
                        WHERE id = ? AND status = 'running'
                          AND lease_expires_at < ?
                          AND cancellation_requested_at IS NOT NULL
                          AND cancellation_guarded_at IS NULL
                        """,
                        (now, row["id"], now),
                    ).rowcount
                    if updated == 1:
                        self._append_event(
                            connection,
                            row["id"],
                            "cancelled",
                            {"reason": "worker_lost_after_cancellation"},
                            now=now,
                        )
                    continue
                if row["cancellation_guarded_at"] is not None:
                    updated = connection.execute(
                        """
                        UPDATE jobs
                        SET status = 'interrupted',
                            error_code = 'finalization_outcome_uncertain',
                            error_message = 'Check the output before retrying',
                            finished_at = ?, worker_id = NULL,
                            heartbeat_at = NULL, lease_expires_at = NULL
                        WHERE id = ? AND status = 'running'
                          AND lease_expires_at < ?
                          AND cancellation_guarded_at IS NOT NULL
                        """,
                        (now, row["id"], now),
                    ).rowcount
                    if updated == 1:
                        self._append_event(
                            connection,
                            row["id"],
                            "interrupted",
                            {"error_code": "finalization_outcome_uncertain"},
                            now=now,
                        )
                    continue
                if row["kind"] == "datasets.validate":
                    connection.execute(
                        """UPDATE jobs SET status = 'failed',
                        error_code = 'validation_interrupted',
                        error_message = 'Validation worker stopped; retry manually after checking the cause',
                        finished_at = ?, worker_id = NULL, heartbeat_at = NULL,
                        lease_expires_at = NULL WHERE id = ?""",
                        (now, row["id"]),
                    )
                    self._append_event(
                        connection,
                        row["id"],
                        "failed",
                        {"error_code": "validation_interrupted"},
                        now=now,
                    )
                    continue
                if max_attempts > 0 and row["attempt"] >= max_attempts:
                    # Same failure every time (e.g. out of memory at one step):
                    # stop restarting it from 0 % and keep its last progress.
                    updated = connection.execute(
                        """
                        UPDATE jobs SET status = 'failed',
                            error_code = 'worker_lost_repeated',
                            error_message = ?, finished_at = ?, worker_id = NULL,
                            heartbeat_at = NULL, lease_expires_at = NULL
                        WHERE id = ? AND status = 'running' AND lease_expires_at < ?
                        """,
                        (
                            f"작업자가 {row['attempt']}번 연속으로 응답하지 않아 더 이상 다시 시도하지 않습니다.",
                            now,
                            row["id"],
                            now,
                        ),
                    ).rowcount
                    if updated == 1:
                        self._append_event(
                            connection,
                            row["id"],
                            "failed",
                            {
                                "error_code": "worker_lost_repeated",
                                "attempts": row["attempt"],
                            },
                            now=now,
                        )
                    continue
                updated = connection.execute(
                    """
                    UPDATE jobs
                    SET status = 'queued', error_code = 'worker_lost',
                        error_message = '작업자가 응답하지 않아 자동으로 다시 시도합니다.', finished_at = NULL,
                        started_at = NULL, rq_job_id = NULL,
                        worker_id = NULL, heartbeat_at = NULL, lease_expires_at = NULL,
                        dispatch_generation = dispatch_generation + 1,
                        progress_json = NULL, cancellation_requested_at = NULL,
                        cancellation_guarded_at = NULL
                    WHERE id = ? AND status = 'running' AND lease_expires_at < ?
                    """,
                    (row["id"], now),
                ).rowcount
                if updated == 1:
                    self._append_event(
                        connection,
                        row["id"],
                        "interrupted",
                        {"error_code": "worker_lost"},
                        now=now,
                    )
                    self._append_event(
                        connection,
                        row["id"],
                        "requeued",
                        {},
                        now=now,
                    )
                    requeued.append(row["id"])
        return requeued

    def rq_job_id_for(self, job_id: str) -> str:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT dispatch_generation FROM jobs WHERE id = ?", (job_id,)
            ).fetchone()
        if row is None:
            raise JobNotFoundError(job_id)
        generation = row["dispatch_generation"]
        return (
            f"datasetui-{job_id}"
            if generation == 0
            else f"datasetui-{job_id}-{generation}"
        )

    def assert_job_lease(self, job_id: str, *, worker_id: str) -> None:
        from datasetui.job_cancellation import JobCancellationRequested

        with self.connect() as connection:
            row = connection.execute(
                """
                SELECT cancellation_requested_at FROM jobs
                WHERE id = ? AND status = 'running' AND worker_id = ?
                  AND lease_expires_at >= ?
                """,
                (job_id, worker_id, utc_now()),
            ).fetchone()
        if row is None:
            raise JobLeaseLostError(job_id)
        if row["cancellation_requested_at"] is not None:
            raise JobCancellationRequested(job_id)

    def update_job_progress(
        self, job_id: str, *, worker_id: str, progress: dict[str, Any]
    ) -> None:
        from datasetui.job_cancellation import JobCancellationRequested

        with self.connect() as connection:
            updated = connection.execute(
                """
                UPDATE jobs SET progress_json = ?
                WHERE id = ? AND status = 'running' AND worker_id = ?
                  AND lease_expires_at >= ?
                  AND cancellation_requested_at IS NULL
                """,
                (json_dump(progress), job_id, worker_id, utc_now()),
            ).rowcount
            if updated != 1:
                row = connection.execute(
                    """
                    SELECT cancellation_requested_at FROM jobs
                    WHERE id = ? AND status = 'running' AND worker_id = ?
                    """,
                    (job_id, worker_id),
                ).fetchone()
                if row is not None and row["cancellation_requested_at"] is not None:
                    raise JobCancellationRequested(job_id)
                raise JobLeaseLostError(job_id)

    def succeed_job(
        self,
        job_id: str,
        result: dict[str, Any],
        *,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        return self._finish_job(
            job_id,
            from_statuses=("running",),
            status="succeeded",
            result=result,
            worker_id=worker_id,
        )

    def fail_job(
        self,
        job_id: str,
        code: str,
        message: str,
        *,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        return self._finish_job(
            job_id,
            from_statuses=("running",),
            status="failed",
            error_code=code,
            error_message=message,
            worker_id=worker_id,
        )

    _JOB_COLUMNS = """
        id, kind, queue_name, status, profile_id, payload_json,
        result_json, progress_json, error_code, error_message, idempotency_key,
        rq_job_id, created_at, enqueued_at, started_at, finished_at,
        cancellation_requested_at, cancellation_guarded_at,
        validation_job_id, validation_ready, attempt, acknowledged_at,
        (SELECT name FROM profiles WHERE profiles.id = jobs.profile_id) AS profile_name
    """

    def get_job(self, job_id: str) -> dict[str, Any]:
        with self.connect() as connection:
            row = connection.execute(
                f"SELECT {self._JOB_COLUMNS} FROM jobs WHERE id = ?",
                (job_id,),
            ).fetchone()
        if row is None:
            raise JobNotFoundError(job_id)
        return self._decode_job(row)

    def get_jobs(self, job_ids: list[str]) -> dict[str, dict[str, Any]]:
        """``get_job`` for many ids in one connection; missing ids are left out."""
        jobs: dict[str, dict[str, Any]] = {}
        ids = list(dict.fromkeys(job_ids))
        with self.connect() as connection:
            for start in range(0, len(ids), 500):
                chunk = ids[start : start + 500]
                rows = connection.execute(
                    f"SELECT {self._JOB_COLUMNS} FROM jobs "
                    f"WHERE id IN ({','.join('?' for _ in chunk)})",
                    chunk,
                ).fetchall()
                for row in rows:
                    jobs[row["id"]] = self._decode_job(row)
        return jobs

    def get_job_payload_row(self, job_id: str) -> sqlite3.Row | None:
        """(payload_json) of one job as stored, or None when it does not exist."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT payload_json FROM jobs WHERE id = ?", (job_id,)
            ).fetchone()

    def list_jobs(
        self,
        *,
        profile_id: str | None = None,
        status: str | None = None,
        kind: str | None = None,
        kinds: Sequence[str] = (),
        limit: int = 100,
        active_only: bool = False,
        offset: int = 0,
        before: str | None = None,
        needs_attention: bool = False,
        dataset_id: str | None = None,
        query: str | None = None,
        query_kinds: Sequence[str] = (),
        exclude_kinds: Sequence[str] = (),
        finished_after: str | None = None,
        fold_batches: bool = False,
        summary: bool = False,
        exclude_single_previews: bool = False,
    ) -> list[dict[str, Any]]:
        """Newest first.

        ``before`` (a job id) lists only older jobs, so later pages do not shift
        when new jobs arrive. ``query`` matches names, the dataset, a preview's
        episode or camera, the kind, and a job id or its first 8 or more
        characters (a link to one job); ``query_kinds`` (kinds whose screen
        label holds the search text) also match it. ``kinds`` keeps jobs of any
        of those kinds. ``finished_after`` (ISO 8601) keeps jobs that ended
        since then. ``fold_batches`` keeps one row per segmentation batch (its
        newest matching preview, registered with a batch key or bound to one of
        its items) with ``batch_summary`` counts; that row carries the batch's
        state. ``summary`` reads the compact result stored at completion when
        present. ``exclude_single_previews`` leaves out segmentation previews
        that belong to no batch (an editor's one-episode preview); a batch's
        previews stay.
        """

        def row_filter(alias: str, bound: bool) -> tuple[list[str], list[Any]]:
            """Conditions on one job row; a folded batch applies them to its
            other previews too, so the row standing for it is the newest match.
            ``bound``: the segmentation batch item table exists."""
            found: list[str] = []
            values: list[Any] = []
            if exclude_single_previews:
                found.append(
                    f"NOT ({alias}.kind = 'segmentation.preview' AND "
                    f"({_preview_batch_sql(alias, bound=bound)}) IS NULL)"
                )
            if status:
                found.append(f"{alias}.status = ?")
                values.append(status)
            if active_only:
                found.append(f"{alias}.status IN ('queued', 'running')")
            if needs_attention:
                found.append(
                    f"{alias}.status IN ('failed', 'interrupted') "
                    f"AND {alias}.acknowledged_at IS NULL"
                )
            if kind:
                found.append(f"{alias}.kind = ?")
                values.append(kind)
            if kinds:
                found.append(f"{alias}.kind IN ({','.join('?' for _ in kinds)})")
                values.extend(kinds)
            if exclude_kinds:
                found.append(
                    f"{alias}.kind NOT IN ({','.join('?' for _ in exclude_kinds)})"
                )
                values.extend(exclude_kinds)
            if finished_after:
                found.append(
                    f"COALESCE({alias}.finished_at, {alias}.created_at) >= ?"
                )
                values.append(utc_timestamp(finished_after))
            if dataset_id:
                # Jobs on the dataset: its own id (payload or segmentation
                # spec), a merge source, a curation snapshot of it, or a
                # segmentation export of its previews (one export never mixes
                # datasets, so its first preview tells).
                payload = f"{alias}.payload_json"
                found.append(
                    f"""(json_extract({payload}, '$.dataset_id') = ?
                        OR json_extract({payload}, '$.spec.dataset_id') = ?
                        OR ({alias}.kind = 'datasets.merge' AND EXISTS (
                            SELECT 1 FROM json_each({payload}, '$.sources') source
                            WHERE json_extract(source.value, '$.id') = ?))
                        OR ({alias}.kind = 'curation.materialize'
                            AND json_extract({payload}, '$.snapshot_id') IN (
                                SELECT id FROM curation_recipe_snapshots
                                WHERE dataset_id = ?))
                        OR ({alias}.kind IN ('segmentation.export',
                                             'segmentation.batch_export')
                            AND COALESCE(
                                json_extract({payload}, '$.preview_id'),
                                json_extract({payload}, '$.previews[0].preview_id'),
                                json_extract({payload}, '$.preview_ids[0]')
                            ) IN (
                                SELECT id FROM jobs
                                WHERE kind = 'segmentation.preview'
                                  AND json_extract(payload_json, '$.spec.dataset_id') = ?)))"""
                )
                values.extend((dataset_id,) * 5)
            if query:
                pattern = _like_pattern(query)
                payload = f"{alias}.payload_json"
                matches: list[tuple[str, list[Any]]] = [
                    (f"{alias}.kind LIKE ? ESCAPE '\\'", [pattern])
                ]
                if _JOB_ID_QUERY.fullmatch(query.strip()):
                    # The start of the id only: hex inside any id would
                    # match short words and episode numbers everywhere.
                    matches.append(
                        (f"{alias}.id LIKE ?", [f"{query.strip().lower()}%"])
                    )
                if query_kinds:
                    placeholders = ",".join("?" for _ in query_kinds)
                    matches.append(
                        (f"{alias}.kind IN ({placeholders})", list(query_kinds))
                    )
                matches.extend(
                    (f"json_extract({payload}, '$.{key}') LIKE ? ESCAPE '\\'", [pattern])
                    for key in (
                        "output_name",
                        "dataset_name",
                        "repo_name",
                        "repo_id",
                        "destination",
                        "relative_path",
                        "spec.video_key",
                    )
                )
                matches.append(
                    (
                        f"""COALESCE(json_extract({payload}, '$.dataset_id'),
                                     json_extract({payload}, '$.spec.dataset_id'))
                           IN (SELECT id FROM datasets WHERE name LIKE ? ESCAPE '\\'
                               OR display_name LIKE ? ESCAPE '\\')""",
                        [pattern, pattern],
                    )
                )
                episode = _EPISODE_QUERY.fullmatch(query.strip())
                if episode:
                    matches.append(
                        (
                            f"json_extract({payload}, '$.spec.episode_index') = ?",
                            [int(episode.group(1))],
                        )
                    )
                found.append(f"({' OR '.join(sql for sql, _ in matches)})")
                for _, match_values in matches:
                    values.extend(match_values)
            return found, values

        with self.connect() as connection:
            bound = (fold_batches or exclude_single_previews) and _has_batch_items(
                connection
            )
            clauses, parameters = row_filter("j", bound)
            if profile_id:
                clauses.append("j.profile_id = ?")
                parameters.append(profile_id)
            if fold_batches:
                # A batch's previews: those in its key range and those bound
                # to its items with keys of their own ("반영" makes one per
                # item). Each is left out while a newer one matches as well.
                batch = _preview_batch_sql("j", bound=bound)
                sibling_clauses, sibling_parameters = row_filter("n", bound)
                newer = (
                    "n.kind = 'segmentation.preview' AND (n.created_at > j.created_at "
                    "OR (n.created_at = j.created_at AND n.id > j.id))"
                    + "".join(f" AND {clause}" for clause in sibling_clauses)
                )
                folded = [
                    f"""EXISTS (
                        SELECT 1 FROM jobs n
                        WHERE n.profile_id = j.profile_id
                          AND n.idempotency_key >= '{BATCH_KEY_PREFIX}' || {batch} || ':'
                          AND n.idempotency_key < '{BATCH_KEY_PREFIX}' || {batch} || ';'
                          AND {newer})"""
                ]
                parameters.extend(sibling_parameters)
                if bound:
                    folded.append(
                        f"""EXISTS (
                            SELECT 1 FROM segmentation_batch_items s
                            JOIN jobs n ON n.id = s.preview_id
                            WHERE s.batch_id = {batch}
                              AND n.profile_id = j.profile_id
                              AND {newer})"""
                    )
                    parameters.extend(sibling_parameters)
                clauses.append(
                    f"NOT (j.kind = 'segmentation.preview' AND ({' OR '.join(folded)}))"
                )
            if before:
                cursor = connection.execute(
                    "SELECT created_at, id FROM jobs WHERE id = ?", (before,)
                ).fetchone()
                if cursor is None:
                    raise JobNotFoundError(before)
                clauses.append(
                    "(j.created_at < ? OR (j.created_at = ? AND j.id < ?))"
                )
                parameters.extend(
                    (cursor["created_at"], cursor["created_at"], cursor["id"])
                )
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            result_column = (
                "COALESCE(j.result_summary_json, j.result_json)"
                if summary
                else "j.result_json"
            )
            # Lists leave out preview backgrounds and the preview and approval
            # lists of a batch export (a group's runs to 16,384 of each); the
            # job detail keeps them.
            rows = connection.execute(
                f"""
                SELECT j.id, j.kind, j.queue_name, j.status, j.profile_id,
                       CASE WHEN j.kind IN ('segmentation.preview', 'segmentation.sample')
                            THEN json_remove(j.payload_json, '$.spec.background_base64')
                            WHEN j.kind = 'segmentation.batch_export'
                            THEN json_remove(j.payload_json, '$.preview_ids', '$.approval_hashes')
                            ELSE j.payload_json END AS payload_json,
                       {result_column} AS result_json, j.progress_json,
                       j.error_code, j.error_message, j.idempotency_key,
                       j.rq_job_id, j.created_at, j.enqueued_at, j.started_at, j.finished_at,
                       j.cancellation_requested_at, j.cancellation_guarded_at,
                       j.validation_job_id, j.validation_ready, j.attempt, j.acknowledged_at,
                       (SELECT name FROM profiles WHERE profiles.id = j.profile_id) AS profile_name
                FROM jobs j
                {where}
                ORDER BY j.created_at DESC, j.id DESC
                LIMIT ? OFFSET ?
                """,
                [*parameters, limit, offset],
            ).fetchall()
            jobs = [self._decode_job(row) for row in rows]
            self._attach_dataset_names(connection, jobs)
            if fold_batches:
                self._attach_batch_summaries(connection, jobs)
        if fold_batches and needs_attention:
            # A batch needs a look once it has ended with failures nobody saw;
            # not while it runs, and not for a failure a corrected preview replaced.
            jobs = [
                job
                for job in jobs
                if job.get("batch_summary") is None
                or (
                    job["batch_summary"]["attention"] > 0
                    and job["status"] not in ("queued", "running")
                )
            ]
        return jobs

    @staticmethod
    def _attach_dataset_names(
        connection: sqlite3.Connection, jobs: list[dict[str, Any]]
    ) -> None:
        """Name the dataset a job works on, so validations and previews are findable."""
        wanted: dict[str, list[dict[str, Any]]] = {}
        for job in jobs:
            payload = job["payload"]
            spec = payload.get("spec")
            dataset_id = payload.get("dataset_id") or (
                spec.get("dataset_id") if isinstance(spec, dict) else None
            )
            if isinstance(dataset_id, str):
                wanted.setdefault(dataset_id, []).append(job)
        if not wanted:
            return
        placeholders = ",".join("?" for _ in wanted)
        for row in connection.execute(
            f"SELECT id, COALESCE(display_name, name) AS name FROM datasets WHERE id IN ({placeholders})",
            tuple(wanted),
        ):
            for job in wanted[row["id"]]:
                job["dataset_name"] = row["name"]

    @staticmethod
    def _attach_batch_summaries(
        connection: sqlite3.Connection, jobs: list[dict[str, Any]]
    ) -> None:
        """Counts over the batch's current previews (as in its review list) and
        the batch's state as the row's ``status``: a batch with one preview
        running and the rest queued is running, whatever its newest row is."""
        for job in jobs:
            batch_id = _preview_batch_id(
                connection, job["id"], job["kind"], job["idempotency_key"]
            )
            if batch_id is None:
                continue
            current, values = _batch_jobs(
                connection, batch_id, job["profile_id"], replaced=False
            )
            counts: dict[str, int] = {}
            attention = 0
            for row in connection.execute(
                f"""
                SELECT status, COUNT(*) AS jobs,
                       SUM(acknowledged_at IS NULL) AS unacknowledged
                FROM jobs WHERE id IN ({current})
                GROUP BY status
                """,
                values,
            ):
                counts[row["status"]] = row["jobs"]
                if row["status"] in {"failed", "interrupted"}:
                    attention += row["unacknowledged"]
            state = _batch_status(counts) or job["status"]
            job["status"] = state
            job["batch_summary"] = {
                "batch_id": batch_id,
                "status": state,
                "total": sum(counts.values()),
                "counts": counts,
                "attention": attention,
            }

    def describe_jobs_ahead(
        self, rq_job_ids: list[str], running_queues: list[str]
    ) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
        """Kind and owner of jobs by RQ id, and of the newest running job of each
        queue (what a queued job waits behind)."""
        by_rq: dict[str, dict[str, Any]] = {}
        running: dict[str, dict[str, Any]] = {}
        with self.connect() as connection:
            if rq_job_ids:
                placeholders = ",".join("?" for _ in rq_job_ids)
                for row in connection.execute(
                    f"""
                    SELECT j.rq_job_id, j.kind, j.status, p.name AS profile_name
                    FROM jobs j LEFT JOIN profiles p ON p.id = j.profile_id
                    WHERE j.rq_job_id IN ({placeholders})
                    """,
                    rq_job_ids,
                ):
                    by_rq[row["rq_job_id"]] = {
                        "kind": row["kind"],
                        "status": row["status"],
                        "profile_name": row["profile_name"],
                    }
            if running_queues:
                placeholders = ",".join("?" for _ in running_queues)
                for row in connection.execute(
                    f"""
                    SELECT j.queue_name, j.kind, p.name AS profile_name
                    FROM jobs j LEFT JOIN profiles p ON p.id = j.profile_id
                    WHERE j.status = 'running' AND j.queue_name IN ({placeholders})
                    ORDER BY j.started_at
                    """,
                    running_queues,
                ):
                    running[row["queue_name"]] = {
                        "kind": row["kind"],
                        "status": "running",
                        "profile_name": row["profile_name"],
                    }
        return by_rq, running

    def acknowledge_job(self, job_id: str, *, profile_id: str) -> dict[str, Any]:
        """Mark the owner's failed or interrupted job as seen.

        For a segmentation batch preview every failed preview of that batch is
        marked (corrected and replaced ones included), since the job list shows
        the batch as one row. Other states are left unchanged.
        """
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._acknowledge(connection, job_id, profile_id=profile_id, now=now)
        return self.get_job(job_id)

    def acknowledge_jobs(self, job_ids: Sequence[str], *, profile_id: str) -> int:
        """``acknowledge_job`` for many of the owner's jobs at once ("모두
        확인함"): all or nothing; returns how many failures were marked."""
        now = utc_now()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            return sum(
                self._acknowledge(connection, job_id, profile_id=profile_id, now=now)
                for job_id in dict.fromkeys(job_ids)
            )

    def _acknowledge(
        self, connection: sqlite3.Connection, job_id: str, *, profile_id: str, now: str
    ) -> int:
        row = connection.execute(
            "SELECT profile_id, kind, idempotency_key FROM jobs WHERE id = ?",
            (job_id,),
        ).fetchone()
        if row is None:
            raise JobNotFoundError(job_id)
        if row["profile_id"] != profile_id:
            raise JobOwnershipError(job_id)
        batch_id = _preview_batch_id(
            connection, job_id, row["kind"], row["idempotency_key"]
        )
        ids, values = (
            ("SELECT ?", (job_id,))
            if batch_id is None
            else _batch_jobs(connection, batch_id, profile_id, replaced=True)
        )
        targets = connection.execute(
            f"""SELECT id FROM jobs WHERE id IN ({ids})
            AND status IN ('failed', 'interrupted') AND acknowledged_at IS NULL""",
            values,
        ).fetchall()
        for target in targets:
            connection.execute(
                "UPDATE jobs SET acknowledged_at = ? WHERE id = ?",
                (now, target["id"]),
            )
            self._append_event(connection, target["id"], "acknowledged", {}, now=now)
        return len(targets)

    def list_job_events(self, job_id: str) -> list[dict[str, Any]]:
        self.get_job(job_id)
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT sequence, event_type, payload_json, created_at
                FROM job_events WHERE job_id = ? ORDER BY sequence
                """,
                (job_id,),
            ).fetchall()
        return [
            {
                "sequence": row["sequence"],
                "event_type": row["event_type"],
                "payload": json.loads(row["payload_json"]),
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    @staticmethod
    def _payload_dataset_ids(
        connection: sqlite3.Connection, payload: dict[str, Any]
    ) -> set[str]:
        dataset_ids: set[str] = set()
        if isinstance(payload.get("dataset_id"), str):
            dataset_ids.add(payload["dataset_id"])
        spec = payload.get("spec")
        if isinstance(spec, dict) and isinstance(spec.get("dataset_id"), str):
            dataset_ids.add(spec["dataset_id"])
        preview_ids = []
        if isinstance(payload.get("preview_id"), str):
            preview_ids.append(payload["preview_id"])
        if isinstance(payload.get("preview_ids"), list):
            preview_ids.extend(p for p in payload["preview_ids"] if isinstance(p, str))
        if isinstance(payload.get("previews"), list):
            preview_ids.extend(
                p["preview_id"] for p in payload["previews"]
                if isinstance(p, dict) and isinstance(p.get("preview_id"), str)
            )
        # Resolve only preview jobs, never recursively follow arbitrary payloads.
        for preview_id in set(preview_ids):
            preview = connection.execute(
                "SELECT payload_json FROM jobs WHERE id = ? AND kind = 'segmentation.preview'",
                (preview_id,),
            ).fetchone()
            if preview is not None:
                source_spec = json.loads(preview["payload_json"]).get("spec", {})
                if isinstance(source_spec, dict) and isinstance(source_spec.get("dataset_id"), str):
                    dataset_ids.add(source_spec["dataset_id"])
        sources = payload.get("sources")
        if isinstance(sources, list):
            dataset_ids.update(
                source["id"]
                for source in sources
                if isinstance(source, dict) and isinstance(source.get("id"), str)
            )
        snapshot_id = payload.get("snapshot_id")
        if isinstance(snapshot_id, str):
            snapshot = connection.execute(
                "SELECT dataset_id FROM curation_recipe_snapshots WHERE id = ?",
                (snapshot_id,),
            ).fetchone()
            if snapshot is not None:
                dataset_ids.add(snapshot["dataset_id"])
        return dataset_ids

    @classmethod
    def _active_job_using_dataset(
        cls, connection: sqlite3.Connection, dataset_id: str
    ) -> dict[str, Any] | None:
        """The oldest queued or running job that reads this dataset, or an
        HF import that writes where it lives ({"id", "kind", "status",
        "profile_name"}), or None. A library scan never blocks: it leaves
        trashed rows alone."""
        location = connection.execute(
            "SELECT storage_area, relative_path FROM datasets WHERE id = ?",
            (dataset_id,),
        ).fetchone()
        rows = connection.execute(
            """
            SELECT j.id, j.kind, j.status, j.payload_json, p.name AS profile_name
            FROM jobs j LEFT JOIN profiles p ON p.id = j.profile_id
            WHERE j.status IN ('queued', 'running') ORDER BY j.created_at, j.id
            """
        ).fetchall()
        for row in rows:
            if row["kind"] == "datasets.scan":
                continue
            payload = json.loads(row["payload_json"])
            if (
                row["kind"] == "hf.import"
                and _hf_import_overlaps(payload, location)
            ) or dataset_id in cls._payload_dataset_ids(connection, payload):
                return {
                    "id": row["id"],
                    "kind": row["kind"],
                    "status": row["status"],
                    "profile_name": row["profile_name"],
                }
        return None

    def assert_job_creation_allowed(
        self, payload: dict[str, Any], *, kind: str = ""
    ) -> None:
        """Raise what create_job would raise for ``payload`` now (a trash move
        or restore in progress, a dataset in the trash, ...), for a request
        that saves something of its own before it creates the job."""
        with self.connect() as connection:
            self._assert_job_creation_allowed(connection, payload, kind=kind)

    @classmethod
    def _assert_job_creation_allowed(
        cls, connection: sqlite3.Connection, payload: dict[str, Any], *, kind: str = ""
    ) -> None:
        repo_id = payload.get("repo_id")
        if kind == "datasets.upload_hf":
            repo_id = f"rainbowrobotics/{payload.get('repo_name', '')}"
        if repo_id:
            for row in connection.execute(
                "SELECT kind, payload_json FROM jobs WHERE status IN ('queued','running') AND kind IN ('hf.import','hf.delete','datasets.upload_hf')"
            ):
                existing = json.loads(row["payload_json"])
                existing_repo = (
                    existing.get("repo_id")
                    or f"rainbowrobotics/{existing.get('repo_name', '')}"
                )
                if repo_id == existing_repo and (
                    kind == "hf.delete" or row["kind"] == "hf.delete"
                ):
                    raise IdempotencyConflictError(
                        "이 HF 저장소의 가져오기·업로드·삭제 작업이 이미 대기 또는 실행 중입니다."
                    )
        cls._assert_delivery_not_running(connection, payload, kind=kind)
        if (
            connection.execute(
                "SELECT 1 FROM dataset_trash WHERE state IN ('moving', 'restoring') LIMIT 1"
            ).fetchone()
            is not None
        ):
            # Any dataset's move or restore (a few seconds) holds every new job.
            raise DatasetTrashConflictError("trash_operation_in_progress")
        dataset_ids = cls._payload_dataset_ids(connection, payload)
        if not dataset_ids:
            return
        placeholders = ",".join("?" for _ in dataset_ids)
        if (
            connection.execute(
                f"SELECT 1 FROM dataset_trash WHERE dataset_id IN ({placeholders}) LIMIT 1",
                tuple(dataset_ids),
            ).fetchone()
            is not None
        ):
            raise DatasetNotReadyError(next(iter(dataset_ids)))

    @staticmethod
    def _assert_delivery_not_running(
        connection: sqlite3.Connection, payload: dict[str, Any], *, kind: str
    ) -> None:
        """Refuse a second delivery of the same dataset to the same target
        while one is queued or running: it would only hash and copy the
        dataset again before finding the target taken."""
        family, fields = next(
            (
                (kinds, fields)
                for kinds, fields in _DELIVERY_TARGETS.items()
                if kind in kinds
            ),
            ((), ()),
        )
        if not family:
            return
        placeholders = ",".join("?" for _ in family)
        for row in connection.execute(
            f"""
            SELECT j.id, j.kind, j.status, j.payload_json, p.name AS profile_name
            FROM jobs j JOIN profiles p ON p.id = j.profile_id
            WHERE j.status IN ('queued', 'running')
              AND j.cancellation_requested_at IS NULL
              AND j.kind IN ({placeholders})
            """,
            family,
        ):
            existing = json.loads(row["payload_json"])
            if existing.get("dataset_id") == payload.get("dataset_id") and all(
                existing.get(field) == payload.get(field) for field in fields
            ):
                raise DeliveryInProgressError(
                    {
                        "id": row["id"],
                        "kind": row["kind"],
                        "status": row["status"],
                        "profile_name": row["profile_name"],
                    }
                )

    def _job_for_idempotency(
        self, profile_id: str, idempotency_key: str
    ) -> dict[str, Any] | None:
        with self.connect() as connection:
            row = connection.execute(
                """
                SELECT id FROM jobs
                WHERE profile_id = ? AND idempotency_key = ?
                """,
                (profile_id, idempotency_key),
            ).fetchone()
        return self.get_job(row["id"]) if row else None

    def get_job_for_idempotency(
        self, profile_id: str, idempotency_key: str
    ) -> dict[str, Any] | None:
        return self._job_for_idempotency(profile_id, idempotency_key)

    @staticmethod
    def _resolve_idempotent_job(
        existing: dict[str, Any],
        *,
        kind: str,
        queue_name: str,
        payload: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        if (
            existing["kind"] != kind
            or not same_queue_family(existing["queue_name"], queue_name)
            or existing["payload"] != payload
        ):
            raise IdempotencyConflictError(
                IDEMPOTENCY_CONFLICT_MESSAGE
            )
        return existing, False

    def _finish_job(
        self,
        job_id: str,
        *,
        from_statuses: tuple[str, ...],
        status: str,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        now = utc_now()
        placeholders = ",".join("?" for _ in from_statuses)
        worker_clause = " AND worker_id = ?" if worker_id is not None else ""
        with self.connect() as connection:
            # Hold the registry snapshot through the durable success update.
            connection.execute("BEGIN IMMEDIATE")
            if status == "succeeded" and result is not None:
                job = connection.execute(
                    "SELECT kind FROM jobs WHERE id = ?", (job_id,)
                ).fetchone()
                if job is not None:
                    outputs = registered_outputs(connection, job["kind"], result)
                    if outputs:
                        result = {**result, "registered_outputs": outputs}
            updated = connection.execute(
                f"""
                UPDATE jobs
                SET status = ?, result_json = ?, result_summary_json = ?,
                    error_code = ?, error_message = ?, finished_at = ?
                WHERE id = ? AND status IN ({placeholders}){worker_clause}
                  AND cancellation_requested_at IS NULL
                """,
                (
                    status,
                    json_dump(result) if result is not None else None,
                    json_dump(summarize_result(result)) if result is not None else None,
                    error_code,
                    error_message,
                    now,
                    job_id,
                    *from_statuses,
                    *((worker_id,) if worker_id is not None else ()),
                ),
            ).rowcount
            if updated != 1:
                row = connection.execute(
                    "SELECT cancellation_requested_at FROM jobs WHERE id = ?",
                    (job_id,),
                ).fetchone()
                if row is not None and row["cancellation_requested_at"] is not None:
                    from datasetui.job_cancellation import JobCancellationRequested

                    raise JobCancellationRequested(job_id)
                if worker_id is not None:
                    raise JobLeaseLostError(job_id)
                raise JobNotFoundError(job_id)
            event_payload: dict[str, Any] = {}
            if error_code:
                event_payload["error_code"] = error_code
            self._append_event(connection, job_id, status, event_payload, now=now)
        return self.get_job(job_id)
