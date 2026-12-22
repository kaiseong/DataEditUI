"""YOLO keep models and the datasets each one was applied to."""

from __future__ import annotations

import sqlite3
from typing import Any

from datasetui.database.schema import utc_now


class KeepModelsMixin:
    """keep_models and keep_model_applications (created by ensure_keep_model_tables)."""

    def list_keep_models(self, *, profile_id: str) -> list[sqlite3.Row]:
        """Keep models of one profile, newest first, with the training job's state."""
        with self.connect() as connection:
            return connection.execute(
                """
                SELECT m.*, j.status AS job_status, j.progress_json, j.error_message
                FROM keep_models m JOIN jobs j ON j.id = m.id
                WHERE m.profile_id = ?
                ORDER BY m.created_at DESC
                """,
                (profile_id,),
            ).fetchall()

    def get_keep_model(self, model_id: str) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM keep_models WHERE id = ?", (model_id,)
            ).fetchone()

    def update_keep_model(self, model_id: str, fields: dict[str, Any]) -> None:
        """Set the named columns of one row; the names are written by the
        training job's code, never taken from a request."""
        assignments = ", ".join(f"{name} = ?" for name in fields)
        with self.connect() as connection:
            connection.execute(
                f"UPDATE keep_models SET {assignments} WHERE id = ?",
                (*fields.values(), model_id),
            )

    def insert_keep_model(
        self,
        *,
        model_id: str,
        profile_id: str,
        name: str,
        base_model_id: str | None,
        base_name: str,
        video_keys_json: str,
        dataset_ids_json: str,
        created_at: str,
        round_number: int,
    ) -> None:
        """The queued row of a new training job; an existing row is kept."""
        with self.connect() as connection:
            connection.execute(
                """
                INSERT OR IGNORE INTO keep_models(
                    id, profile_id, name, base_model_id, base_name, video_keys_json, dataset_ids_json,
                    status, created_at, round
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
                """,
                (
                    model_id,
                    profile_id,
                    name,
                    base_model_id,
                    base_name,
                    video_keys_json,
                    dataset_ids_json,
                    created_at,
                    round_number,
                ),
            )

    def keep_model_batch_item_specs(self, batch_id: str) -> list[sqlite3.Row]:
        """(id, spec_json) of a segmentation batch's items as the batch made
        them: what a training round compares the approved previews against."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT id, spec_json FROM segmentation_batch_items WHERE batch_id = ?",
                (batch_id,),
            ).fetchall()

    def list_keep_model_applications(self, model_id: str) -> list[sqlite3.Row]:
        """Applications of one model, oldest first, with the preparation job's state."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT a.*, j.status AS job_status, j.result_json FROM keep_model_applications a "
                "JOIN jobs j ON j.id = a.id WHERE a.model_id = ? ORDER BY a.created_at",
                (model_id,),
            ).fetchall()

    def keep_model_application_for_idempotency(
        self, profile_id: str, idempotency_key: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT id FROM keep_model_applications WHERE profile_id = ? AND idempotency_key = ?",
                (profile_id, idempotency_key),
            ).fetchone()

    def insert_keep_model_application(
        self,
        *,
        job_id: str,
        model_id: str,
        profile_id: str,
        dataset_id: str,
        template_id: str,
        video_keys_json: str,
        episode_count: int,
        idempotency_key: str,
    ) -> None:
        """Record one application under its preparation job; an existing row is kept."""
        with self.connect() as connection:
            connection.execute(
                """INSERT OR IGNORE INTO keep_model_applications(
                    id, model_id, profile_id, dataset_id, template_id, video_keys_json, episode_count,
                    idempotency_key, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    job_id,
                    model_id,
                    profile_id,
                    dataset_id,
                    template_id,
                    video_keys_json,
                    episode_count,
                    idempotency_key,
                    utc_now(),
                ),
            )
