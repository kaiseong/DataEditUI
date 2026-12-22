"""Segmentation camera templates, batches and their review items."""

from __future__ import annotations

import sqlite3
import uuid
from collections.abc import Sequence

from datasetui.database.errors import IdempotencyConflictError
from datasetui.database.jobs import _batch_key_range
from datasetui.database.schema import utc_now

# The approval rule of segmentation.workflows.get_batch, per item row (i) and
# its preview job (j).
_APPROVED_SQL = """
    i.approved_at IS NOT NULL AND i.approved_token_hash IS NOT NULL
    AND j.status = 'succeeded' AND j.result_json IS NOT NULL
    AND json_extract(j.result_json, '$.recipe_hash') = i.approved_recipe_hash
    AND json_extract(j.result_json, '$.artifact_fingerprint') = i.approved_artifact_fingerprint
    AND NOT coalesce(json_extract(j.result_json, '$.selection_required'), 0)
    AND NOT coalesce(json_extract(j.result_json, '$.review_blocked'), 0)
"""

# Items of batch b whose preview is not registered or not yet sent to the queue.
_UNQUEUED_ITEMS = """SELECT 1 FROM segmentation_batch_items i LEFT JOIN jobs j ON j.id=i.preview_id
    WHERE i.batch_id=b.id
      AND (i.preview_id IS NULL OR (j.status='queued' AND (j.rq_job_id IS NULL OR j.error_code='queue_unavailable')))"""


def _batch_filter(profile_id: str, dataset_id: str | None) -> tuple[str, list[str]]:
    """WHERE clause and values for a profile's batches, of one dataset when given."""
    where, values = "profile_id=?", [profile_id]
    if dataset_id is not None:
        where, values = where + " AND dataset_id=?", [*values, dataset_id]
    return where, values


class SegmentationBatchesMixin:
    """Segmentation camera templates, batches and their review items."""

    # Templates

    def get_segmentation_template(
        self, template_id: str, profile_id: str
    ) -> sqlite3.Row | None:
        """The profile's template unless it is archived."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM segmentation_templates WHERE id=? AND profile_id=? AND archived_at IS NULL",
                (template_id, profile_id),
            ).fetchone()

    def list_segmentation_templates(
        self, profile_id: str, *, archived: bool = False
    ) -> list[sqlite3.Row]:
        """The profile's templates (last saved first), or with ``archived`` the
        archived ones (last archived first)."""
        where, order = (
            ("archived_at IS NOT NULL", "archived_at DESC,id")
            if archived
            else ("archived_at IS NULL", "updated_at DESC,id")
        )
        with self.connect() as connection:
            return connection.execute(
                f"SELECT * FROM segmentation_templates WHERE profile_id=? AND {where} ORDER BY {order}",
                (profile_id,),
            ).fetchall()

    def update_segmentation_template(
        self,
        template_id: str,
        profile_id: str,
        *,
        name: str,
        snapshot_json: str,
        now: str,
    ) -> int:
        """Replace a template that is not archived; the number of rows changed."""
        with self.connect() as connection:
            return connection.execute(
                "UPDATE segmentation_templates SET name=?,snapshot_json=?,updated_at=? WHERE id=? AND profile_id=? AND archived_at IS NULL",
                (name, snapshot_json, now, template_id, profile_id),
            ).rowcount

    def insert_segmentation_template(
        self,
        template_id: str,
        profile_id: str,
        *,
        name: str,
        snapshot_json: str,
        now: str,
    ) -> None:
        with self.connect() as connection:
            connection.execute(
                "INSERT INTO segmentation_templates(id,profile_id,name,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                (template_id, profile_id, name, snapshot_json, now, now),
            )

    def archive_segmentation_template(self, template_id: str, profile_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_templates SET archived_at=?,updated_at=? WHERE id=? AND profile_id=?",
                (utc_now(), utc_now(), template_id, profile_id),
            )

    def restore_segmentation_template(self, template_id: str, profile_id: str) -> int:
        """Clear an archived template's archive time; the number of rows changed."""
        with self.connect() as connection:
            return connection.execute(
                "UPDATE segmentation_templates SET archived_at=NULL,updated_at=? "
                "WHERE id=? AND profile_id=? AND archived_at IS NOT NULL",
                (utc_now(), template_id, profile_id),
            ).rowcount

    # Batches and their items

    def get_segmentation_batch(
        self, batch_id: str, profile_id: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM segmentation_batches WHERE id=? AND profile_id=?",
                (batch_id, profile_id),
            ).fetchone()

    def list_segmentation_batch_items(self, batch_id: str) -> list[sqlite3.Row]:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM segmentation_batch_items WHERE batch_id=? ORDER BY ordinal",
                (batch_id,),
            ).fetchall()

    def get_segmentation_batch_item(
        self, item_id: str, batch_id: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM segmentation_batch_items WHERE id=? AND batch_id=?",
                (item_id, batch_id),
            ).fetchone()

    def list_segmentation_preview_summaries(
        self, preview_ids: list[str]
    ) -> list[sqlite3.Row]:
        """Preview jobs in one query, without the request payload and with only
        the result fields the review list and the approval check read. A
        result's signal list (up to one signal per frame) is read only when it
        keeps no counts of it, as results written before the counts do not."""
        placeholders = ",".join("?" for _ in preview_ids)
        with self.connect() as connection:
            return connection.execute(
                f"""
                SELECT id, status, queue_name, error_code, error_message, started_at, finished_at,
                       progress_json, result_json IS NOT NULL AS has_result,
                       json_extract(result_json, '$.recipe_hash') AS recipe_hash,
                       json_extract(result_json, '$.artifact_fingerprint') AS artifact_fingerprint,
                       json_extract(result_json, '$.selection_required') AS selection_required,
                       json_extract(result_json, '$.review_blocked') AS review_blocked,
                       json_extract(result_json, '$.object_coverage') AS object_coverage,
                       json_extract(result_json, '$.review_signal_counts') AS review_signal_counts,
                       CASE WHEN json_type(result_json, '$.review_signal_counts') IS NULL
                            THEN json_extract(result_json, '$.review_signals') END AS review_signals
                FROM jobs WHERE id IN ({placeholders})
                """,
                preview_ids,
            ).fetchall()

    def segmentation_group_counts(
        self, group_id: str, profile_id: str
    ) -> tuple[list[sqlite3.Row], int]:
        """The group's batches in order with item, approval and episode counts,
        and the number of episodes whose every camera item is approved."""
        with self.connect() as connection:
            rows = connection.execute(
                f"""
                SELECT b.id, b.group_index,
                       COUNT(i.id) AS item_count,
                       COALESCE(SUM(CASE WHEN {_APPROVED_SQL} THEN 1 ELSE 0 END), 0) AS approved_count,
                       MIN(i.episode_index) AS episode_min, MAX(i.episode_index) AS episode_max,
                       COUNT(DISTINCT i.episode_index) AS episode_count
                FROM segmentation_batches AS b
                LEFT JOIN segmentation_batch_items AS i ON i.batch_id = b.id
                LEFT JOIN jobs AS j ON j.id = i.preview_id
                WHERE b.profile_id = ? AND b.group_id = ?
                GROUP BY b.id ORDER BY b.group_index, b.created_at, b.id
                """,
                (profile_id, group_id),
            ).fetchall()
            approved_episodes = connection.execute(
                f"""
                SELECT COUNT(*) FROM (
                    SELECT COUNT(*) AS items,
                           SUM(CASE WHEN {_APPROVED_SQL} THEN 1 ELSE 0 END) AS approved
                    FROM segmentation_batches AS b
                    JOIN segmentation_batch_items AS i ON i.batch_id = b.id
                    LEFT JOIN jobs AS j ON j.id = i.preview_id
                    WHERE b.profile_id = ? AND b.group_id = ?
                    GROUP BY i.batch_id, i.episode_index
                    HAVING items = approved
                )
                """,
                (profile_id, group_id),
            ).fetchone()[0]
        return rows, approved_episodes

    def list_segmentation_group_batch_ids(
        self, group_id: str, profile_id: str
    ) -> list[sqlite3.Row]:
        """The ids of the group's batches in episode order."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id FROM segmentation_batches WHERE profile_id=? AND group_id=? "
                "ORDER BY group_index, created_at, id",
                (profile_id, group_id),
            ).fetchall()

    def list_segmentation_batch_ids(
        self,
        profile_id: str,
        *,
        dataset_id: str | None = None,
        limit: int,
        offset: int,
    ) -> list[sqlite3.Row]:
        """The ids of the profile's batches, newest first, of ``dataset_id``
        only when given."""
        where, values = _batch_filter(profile_id, dataset_id)
        with self.connect() as connection:
            return connection.execute(
                f"SELECT id FROM segmentation_batches WHERE {where} ORDER BY created_at DESC,id LIMIT ? OFFSET ?",
                [*values, limit, offset],
            ).fetchall()

    def list_segmentation_batch_overviews(
        self,
        profile_id: str,
        *,
        dataset_id: str | None = None,
        limit: int,
        offset: int,
    ) -> list[sqlite3.Row]:
        """One row per batch of the same page as list_segmentation_batch_ids:
        item, approval and episode counts and every item's preview status
        (``statuses``, a JSON array) instead of the items."""
        where, values = _batch_filter(profile_id, dataset_id)
        with self.connect() as connection:
            return connection.execute(
                f"""
                SELECT b.id, b.dataset_id, b.fingerprint, b.template_id, b.created_at,
                       b.stopped_at, b.group_id, b.group_index,
                       json_extract(b.template_snapshot_json, '$.name') AS template_name,
                       json_extract(b.request_json, '$.video_keys') AS video_keys,
                       (SELECT COUNT(*) FROM segmentation_batches AS g
                        WHERE b.group_id IS NOT NULL AND g.group_id = b.group_id
                          AND g.profile_id = b.profile_id) AS group_size,
                       COUNT(i.id) AS item_count,
                       MIN(i.episode_index) AS episode_min, MAX(i.episode_index) AS episode_max,
                       COUNT(DISTINCT i.episode_index) AS episode_count,
                       COALESCE(SUM(CASE WHEN {_APPROVED_SQL} THEN 1 ELSE 0 END), 0) AS approved_count,
                       json_group_array(COALESCE(j.status, 'pending')) AS statuses
                FROM (
                    SELECT * FROM segmentation_batches WHERE {where}
                    ORDER BY created_at DESC, id LIMIT ? OFFSET ?
                ) AS b
                LEFT JOIN segmentation_batch_items AS i ON i.batch_id = b.id
                LEFT JOIN jobs AS j ON j.id = i.preview_id
                GROUP BY b.id
                ORDER BY b.created_at DESC, b.id
                """,
                [*values, limit, offset],
            ).fetchall()

    def segmentation_batch_coverage(
        self, profile_id: str, dataset_id: str
    ) -> list[sqlite3.Row]:
        """Camera and episode of every item in the profile's batches of the dataset."""
        with self.connect() as connection:
            return connection.execute(
                """
                SELECT DISTINCT i.video_key, i.episode_index
                FROM segmentation_batches AS b
                JOIN segmentation_batch_items AS i ON i.batch_id = b.id
                WHERE b.profile_id = ? AND b.dataset_id = ?
                ORDER BY i.video_key, i.episode_index
                """,
                (profile_id, dataset_id),
            ).fetchall()

    def segmentation_dataset_activity(self, dataset_id: str) -> list[sqlite3.Row]:
        """Every active profile with its template and batch counts for the dataset."""
        with self.connect() as connection:
            return connection.execute(
                """
                SELECT p.id, p.name,
                       (SELECT COUNT(*) FROM segmentation_templates AS t
                        WHERE t.profile_id = p.id AND t.archived_at IS NULL
                          AND json_extract(t.snapshot_json, '$.dataset_id') = ?) AS templates,
                       (SELECT COUNT(*) FROM segmentation_batches AS b
                        WHERE b.profile_id = p.id AND b.dataset_id = ?) AS batches,
                       (SELECT MAX(b.created_at) FROM segmentation_batches AS b
                        WHERE b.profile_id = p.id AND b.dataset_id = ?) AS last_batch_at
                FROM profiles AS p
                WHERE p.archived_at IS NULL
                ORDER BY p.name_key, p.created_at
                """,
                (dataset_id, dataset_id, dataset_id),
            ).fetchall()

    def list_segmentation_batch_export_jobs(
        self, batch_id: str, profile_id: str, *, limit: int
    ) -> list[sqlite3.Row]:
        """The ids of the newest dataset-creation jobs that included the batch
        (alone or as part of its group), newest first."""
        with self.connect() as connection:
            return connection.execute(
                """
                SELECT id FROM jobs
                WHERE profile_id = ? AND kind = 'segmentation.batch_export'
                  AND (json_extract(payload_json, '$.batch_id') = ?
                       OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.batch_ids')
                                  WHERE value = ?))
                ORDER BY created_at DESC, id LIMIT ?
                """,
                (profile_id, batch_id, batch_id, limit),
            ).fetchall()

    def get_segmentation_batch_for_idempotency(
        self, profile_id: str, idempotency_key: str
    ) -> sqlite3.Row | None:
        """Id and request of the batch the profile made with this key."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id,request_json FROM segmentation_batches WHERE profile_id=? AND idempotency_key=?",
                (profile_id, idempotency_key),
            ).fetchone()

    def create_segmentation_batch(
        self,
        *,
        batch_id: str,
        profile_id: str,
        template_id: str,
        dataset_id: str,
        fingerprint: str,
        request_json: str,
        template_snapshot_json: str,
        idempotency_key: str,
        group_id: str | None,
        group_index: int | None,
        items: Sequence[tuple[int, str, str]],
    ) -> str:
        """Store a batch with one item per (episode index, video key, spec
        JSON) of ``items``, in that order, and return its id. A batch the
        profile already made with this key is returned instead when its request
        is the same; another request raises IdempotencyConflictError."""
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT id,request_json FROM segmentation_batches WHERE profile_id=? AND idempotency_key=?",
                (profile_id, idempotency_key),
            ).fetchone()
            if existing:
                if existing["request_json"] != request_json:
                    raise IdempotencyConflictError(idempotency_key)
                return existing["id"]
            connection.execute(
                "INSERT INTO segmentation_batches(id,profile_id,template_id,dataset_id,fingerprint,source_registry_fingerprint,request_json,template_snapshot_json,idempotency_key,created_at,group_id,group_index) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    batch_id,
                    profile_id,
                    template_id,
                    dataset_id,
                    fingerprint,
                    connection.execute(
                        "SELECT fingerprint FROM datasets WHERE id=?",
                        (dataset_id,),
                    ).fetchone()["fingerprint"],
                    request_json,
                    template_snapshot_json,
                    idempotency_key,
                    utc_now(),
                    group_id,
                    group_index,
                ),
            )
            connection.executemany(
                "INSERT INTO segmentation_batch_items(id,batch_id,ordinal,episode_index,video_key,spec_json) VALUES(?,?,?,?,?,?)",
                [
                    (
                        str(uuid.uuid4()),
                        batch_id,
                        index,
                        episode_index,
                        video_key,
                        spec_json,
                    )
                    for index, (episode_index, video_key, spec_json) in enumerate(items)
                ],
            )
        return batch_id

    # Registering the items' previews

    def set_segmentation_batch_dispatch_error(self, batch_id: str, message: str) -> None:
        """Record why the batch's items without a preview were not registered."""
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batch_items SET dispatch_error=? WHERE batch_id=? AND preview_id IS NULL",
                (message, batch_id),
            )

    def set_segmentation_item_dispatch_error(self, item_id: str, message: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batch_items SET dispatch_error=? WHERE id=?",
                (message, item_id),
            )

    def clear_segmentation_item_dispatch_error(self, item_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batch_items SET dispatch_error=NULL WHERE id=?",
                (item_id,),
            )

    def bind_segmentation_item_first_preview(self, item_id: str, preview_id: str) -> None:
        """Bind the preview registered for an item that has none yet."""
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batch_items SET preview_id=? WHERE id=? AND preview_id IS NULL",
                (preview_id, item_id),
            )

    def get_segmentation_item_preview(self, item_id: str) -> sqlite3.Row | None:
        """The item's row with the preview it is bound to now (``preview_id``)."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT preview_id FROM segmentation_batch_items WHERE id=?",
                (item_id,),
            ).fetchone()

    def bind_segmentation_item_preview(self, item_id: str, preview_id: str) -> None:
        """Bind another preview to the item; its approval, registration error
        and edit mark are cleared."""
        with self.connect() as connection:
            connection.execute(
                """UPDATE segmentation_batch_items SET preview_id=?,approved_recipe_hash=NULL,
                approved_artifact_fingerprint=NULL,approved_token_hash=NULL,approved_at=NULL,dispatch_error=NULL,
                edited_at=NULL WHERE id=?""",
                (preview_id, item_id),
            )

    def replace_segmentation_item_preview(
        self, item_id: str, preview_id: str, *, previous_preview_id: str
    ) -> int:
        """bind_segmentation_item_preview while the item is still bound to
        ``previous_preview_id``; the number of rows changed."""
        with self.connect() as connection:
            # Same reset as binding a preview; an unfinished preview had no approval.
            return connection.execute(
                """UPDATE segmentation_batch_items SET preview_id=?,approved_recipe_hash=NULL,
                approved_artifact_fingerprint=NULL,approved_token_hash=NULL,approved_at=NULL,
                dispatch_error=NULL,edited_at=NULL WHERE id=? AND preview_id=?""",
                (preview_id, item_id, previous_preview_id),
            ).rowcount

    # Stopping, resuming and recovery

    def get_segmentation_batch_stop(self, batch_id: str) -> sqlite3.Row | None:
        """The batch's row with the time it was stopped (``stopped_at``)."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT stopped_at FROM segmentation_batches WHERE id=?", (batch_id,)
            ).fetchone()

    def stop_segmentation_batch(self, batch_id: str, profile_id: str) -> list[sqlite3.Row]:
        """Mark the batch stopped and return the ids of its previews that are
        queued or running: the registered ones and the one bound to each item."""
        low, high = _batch_key_range(batch_id)
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batches SET stopped_at=? WHERE id=? AND stopped_at IS NULL",
                (utc_now(), batch_id),
            )
            return connection.execute(
                """
                SELECT id FROM jobs
                WHERE profile_id=? AND kind='segmentation.preview'
                  AND status IN ('queued', 'running')
                  AND ((idempotency_key >= ? AND idempotency_key < ?)
                       OR id IN (SELECT preview_id FROM segmentation_batch_items WHERE batch_id=?))
                """,
                (profile_id, low, high, batch_id),
            ).fetchall()

    def resume_segmentation_batch(self, batch_id: str, profile_id: str) -> None:
        """Clear the batch's stop and its failed recovery attempts."""
        with self.connect() as connection:
            connection.execute(
                "UPDATE segmentation_batches SET stopped_at=NULL,recovery_failures=0,"
                "recovery_retry_at=NULL WHERE id=? AND profile_id=?",
                (batch_id, profile_id),
            )

    def list_segmentation_batches_to_recover(self) -> list[sqlite3.Row]:
        """Up to 20 batches (oldest first) with items left unqueued that are
        not stopped, not waiting for their next recovery attempt and whose
        registry record does not show a changed source."""
        with self.connect() as connection:
            return connection.execute(
                f"""SELECT b.id,b.profile_id FROM segmentation_batches b
                WHERE b.stopped_at IS NULL
                  AND (b.recovery_retry_at IS NULL OR b.recovery_retry_at <= ?)
                  AND NOT EXISTS (SELECT 1 FROM datasets d WHERE d.id=b.dataset_id
                      AND b.source_registry_fingerprint IS NOT NULL
                      AND d.fingerprint != b.source_registry_fingerprint)
                  AND EXISTS ({_UNQUEUED_ITEMS})
                ORDER BY b.created_at LIMIT 20""",
                (utc_now(),),
            ).fetchall()

    def record_segmentation_recovery_attempt(
        self, batch_id: str, retry_at: Sequence[str]
    ) -> None:
        """Clear the failure count once nothing is left to queue; otherwise
        count the failure and set when the next attempt may start: the entry of
        ``retry_at`` at the count stored before this update, or its last entry
        (SQLite evaluates the CASE on the row's value before the update)."""
        # CASE recovery_failures WHEN 0 THEN <first> WHEN 1 THEN <second> ELSE <last> END
        waits = " ".join(f"WHEN {count} THEN ?" for count in range(len(retry_at) - 1))
        with self.connect() as connection:
            unqueued = connection.execute(
                f"SELECT 1 FROM segmentation_batches b WHERE b.id=? AND EXISTS ({_UNQUEUED_ITEMS})",
                (batch_id,),
            ).fetchone()
            if unqueued is None:
                connection.execute(
                    "UPDATE segmentation_batches SET recovery_failures=0,recovery_retry_at=NULL "
                    "WHERE id=? AND (recovery_failures!=0 OR recovery_retry_at IS NOT NULL)",
                    (batch_id,),
                )
                return
            connection.execute(
                "UPDATE segmentation_batches SET recovery_failures=recovery_failures+1,"
                f"recovery_retry_at=CASE recovery_failures {waits} ELSE ? END WHERE id=?",
                (*retry_at, batch_id),
            )

    # Review

    def invalidate_segmentation_item(self, item_id: str) -> None:
        """Clear the item's approval and mark it edited (the first time is kept)."""
        with self.connect() as connection:
            # edited_at keeps "수정됨 · 재생성 필요" until a new preview is bound.
            connection.execute(
                """UPDATE segmentation_batch_items SET approved_recipe_hash=NULL,
                approved_artifact_fingerprint=NULL,approved_token_hash=NULL,approved_at=NULL,
                edited_at=COALESCE(edited_at, ?) WHERE id=?""",
                (utc_now(), item_id),
            )

    def approve_segmentation_item(
        self,
        item_id: str,
        preview_id: str,
        *,
        recipe_hash: str,
        artifact_fingerprint: str,
        token_hash: str,
    ) -> int:
        """Record the approval while the item is still bound to ``preview_id``;
        the number of rows changed."""
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            return connection.execute(
                """UPDATE segmentation_batch_items SET approved_recipe_hash=?,approved_artifact_fingerprint=?,
                approved_token_hash=?,approved_at=?,edited_at=NULL WHERE id=? AND preview_id=?""",
                (
                    recipe_hash,
                    artifact_fingerprint,
                    token_hash,
                    utc_now(),
                    item_id,
                    preview_id,
                ),
            ).rowcount
