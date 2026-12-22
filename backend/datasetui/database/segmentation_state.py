"""Segmentation workspaces, frame snapshots, preview approvals and source changes."""

from __future__ import annotations

import json
import sqlite3
import uuid
from collections.abc import Callable
from typing import Any

from datasetui.database.feature_tables import FRAME_SNAPSHOT_TABLE
from datasetui.database.schema import utc_now


class SegmentationStateMixin:
    """Segmentation workspaces, frame snapshots, preview approvals and source changes."""

    # Workspaces (segmentation.workspace)

    def get_segmentation_workspace(
        self, profile_id: str, dataset_id: str, episode_index: int, video_key: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                """SELECT * FROM segmentation_workspaces WHERE
                profile_id=? AND dataset_id=? AND episode_index=? AND video_key=?""",
                (profile_id, dataset_id, episode_index, video_key),
            ).fetchone()

    def get_segmentation_workspace_objects(
        self, profile_id: str, dataset_id: str, episode_index: int, video_key: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT objects_json FROM segmentation_workspaces WHERE "
                "profile_id=? AND dataset_id=? AND episode_index=? AND video_key=?",
                (profile_id, dataset_id, episode_index, video_key),
            ).fetchone()

    @staticmethod
    def _segmentation_workspace_approvals(
        connection: sqlite3.Connection,
        profile_id: str,
        dataset_id: str,
        episode_index: int,
        video_key: str,
    ) -> tuple[set[str], list[sqlite3.Row], list[sqlite3.Row]]:
        """The table names, and the approvals of the profile's previews and
        batch items of one episode camera, each with its preview's request."""
        tables = {
            r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        approvals, items = [], []
        if "segmentation_approvals" in tables:
            # From the approvals (a small table) to their previews by primary key.
            approvals = connection.execute(
                """SELECT a.preview_id, a.recipe_hash,
                a.artifact_fingerprint, a.token_hash, j.payload_json
                FROM segmentation_approvals AS a JOIN jobs AS j ON j.id = a.preview_id
                WHERE a.profile_id=? AND j.profile_id=?
                  AND json_extract(j.payload_json,'$.spec.dataset_id')=?
                  AND json_extract(j.payload_json,'$.spec.episode_index')=?
                  AND json_extract(j.payload_json,'$.spec.video_key')=?""",
                (profile_id, profile_id, dataset_id, episode_index, video_key),
            ).fetchall()
        if "segmentation_batch_items" in tables:
            items = connection.execute(
                """SELECT i.id, i.batch_id, i.preview_id,
                i.approved_recipe_hash, i.approved_artifact_fingerprint, i.approved_token_hash,
                i.approved_at, j.payload_json
                FROM segmentation_batch_items AS i
                JOIN segmentation_batches AS b ON b.id = i.batch_id
                LEFT JOIN jobs AS j ON j.id = i.preview_id
                WHERE b.profile_id=? AND b.dataset_id=? AND i.episode_index=? AND i.video_key=?
                  AND (i.approved_at IS NOT NULL OR i.approved_token_hash IS NOT NULL
                       OR i.approved_recipe_hash IS NOT NULL
                       OR i.approved_artifact_fingerprint IS NOT NULL)""",
                (profile_id, dataset_id, episode_index, video_key),
            ).fetchall()
        return tables, approvals, items

    def segmentation_workspace_approvals(
        self,
        profile_id: str,
        dataset_id: str,
        episode_index: int,
        video_key: str,
        *,
        preview_id: str | None,
    ) -> tuple[list[sqlite3.Row], list[sqlite3.Row], sqlite3.Row | None]:
        """The approvals of one episode camera (previews, batch items) and,
        with ``preview_id``, that preview's request when the profile owns it."""
        with self.connect() as connection:
            _, approvals, items = self._segmentation_workspace_approvals(
                connection, profile_id, dataset_id, episode_index, video_key
            )
            preview = None
            if preview_id is not None:
                preview = connection.execute(
                    "SELECT payload_json FROM jobs WHERE id=? AND profile_id=? AND kind='segmentation.preview'",
                    (preview_id, profile_id),
                ).fetchone()
        return approvals, items, preview

    def save_segmentation_workspace(
        self,
        profile_id: str,
        dataset_id: str,
        episode_index: int,
        video_key: str,
        *,
        revision: int,
        metadata_revision: str,
        objects_json: str,
        check_saved: Callable[[sqlite3.Row | None], None],
        revoke: Callable[
            [list[sqlite3.Row], list[sqlite3.Row]],
            tuple[list[sqlite3.Row], list[sqlite3.Row], list[dict[str, Any]]],
        ],
    ) -> tuple[list[sqlite3.Row], list[sqlite3.Row]]:
        """Save one episode camera's objects as ``revision`` in one transaction.

        ``check_saved`` gets the saved row (None when nothing is saved) and
        raises to refuse the save. ``revoke`` gets the approvals of the episode
        camera (previews, batch items) and returns the ones this save revokes
        with their history record. Those approvals are deleted, their items
        marked edited, and the replaced objects and revoked approvals are added
        to the history. Returns the revoked preview approvals and batch items.
        """
        key = (profile_id, dataset_id, episode_index, video_key)
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                """SELECT * FROM segmentation_workspaces WHERE
                profile_id=? AND dataset_id=? AND episode_index=? AND video_key=?""",
                key,
            ).fetchone()
            check_saved(row)
            tables, approvals, items = self._segmentation_workspace_approvals(connection, *key)
            approvals, items, revoked = revoke(approvals, items)
            now = utc_now()
            if approvals:
                connection.executemany(
                    "DELETE FROM segmentation_approvals WHERE preview_id=? AND profile_id=?",
                    [(item["preview_id"], profile_id) for item in approvals],
                )
            if items:
                connection.executemany(
                    """UPDATE segmentation_batch_items SET approved_recipe_hash=NULL,
                    approved_artifact_fingerprint=NULL, approved_token_hash=NULL, approved_at=NULL,
                    edited_at=? WHERE id=?""",
                    [(now, item["id"]) for item in items],
                )
            replaced = row is not None and (
                row["objects_json"] != objects_json or row["metadata_revision"] != metadata_revision
            )
            if "segmentation_workspace_history" in tables and (replaced or revoked):
                # The objects being replaced and the approvals this save revokes
                # are kept, never only overwritten or deleted.
                connection.execute(
                    """INSERT INTO segmentation_workspace_history(profile_id,dataset_id,episode_index,
                    video_key,revision,metadata_revision,objects_json,updated_at,replaced_at,
                    replaced_by_revision,revoked_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                    (*key, row["revision"] if row else 0, row["metadata_revision"] if row else None,
                     row["objects_json"] if row else "[]", row["updated_at"] if row else None,
                     now, revision, json.dumps(revoked, ensure_ascii=False)),
                )
            connection.execute(
                """INSERT INTO segmentation_workspaces VALUES (?,?,?,?,?,?,?,?)
                ON CONFLICT(profile_id,dataset_id,episode_index,video_key) DO UPDATE SET
                revision=excluded.revision, metadata_revision=excluded.metadata_revision,
                objects_json=excluded.objects_json, updated_at=excluded.updated_at""",
                (*key, revision, metadata_revision, objects_json, now),
            )
        return approvals, items

    # Frame snapshots (segmentation.frames, segmentation.catalog)

    def insert_segmentation_frame_snapshot(
        self, token: str, dataset_id: str, fingerprint: str, refs_json: str
    ) -> None:
        with self.connect() as connection:
            connection.execute(FRAME_SNAPSHOT_TABLE)
            connection.execute(
                """
                INSERT INTO segmentation_frame_snapshots(
                    token, dataset_id, fingerprint, refs_json, created_at
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (token, dataset_id, fingerprint, refs_json, utc_now()),
            )

    def get_segmentation_frame_snapshot(self, token: str, dataset_id: str) -> sqlite3.Row | None:
        with self.connect() as connection:
            connection.execute(FRAME_SNAPSHOT_TABLE)
            return connection.execute(
                """
                SELECT fingerprint, refs_json
                FROM segmentation_frame_snapshots
                WHERE token = ? AND dataset_id = ?
                """,
                (token, dataset_id),
            ).fetchone()

    def get_segmentation_frame_snapshot_refs(
        self, token: str, dataset_id: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            connection.execute(FRAME_SNAPSHOT_TABLE)
            return connection.execute(
                "SELECT refs_json FROM segmentation_frame_snapshots WHERE token=? AND dataset_id=?",
                (token, dataset_id),
            ).fetchone()

    def segmentation_selection_token(self, dataset_id: str, refs_json: str) -> str:
        """The frame token of one selection (snapshots without a fingerprint)."""
        with self.connect() as connection:
            connection.execute(FRAME_SNAPSHOT_TABLE)
            # The same episode, camera and verified file digests: reuse the token
            # an earlier selection stored instead of adding a row per selection.
            existing = connection.execute(
                "SELECT token FROM segmentation_frame_snapshots "
                "WHERE dataset_id=? AND fingerprint='' AND refs_json=? LIMIT 1",
                (dataset_id, refs_json),
            ).fetchone()
            token = existing["token"] if existing is not None else str(uuid.uuid4())
            if existing is None:
                connection.execute(
                    "INSERT INTO segmentation_frame_snapshots VALUES (?, ?, ?, ?, ?)",
                    (token, dataset_id, "", refs_json, utc_now()),
                )
        return token

    def list_segmentation_selection_refs(
        self, dataset_id: str, metadata_revision: str
    ) -> list[sqlite3.Row]:
        """The references of the dataset's selections that name
        ``metadata_revision``, newest first."""
        with self.connect() as connection:
            connection.execute(FRAME_SNAPSHOT_TABLE)
            return connection.execute(
                "SELECT refs_json FROM segmentation_frame_snapshots "
                "WHERE dataset_id=? AND fingerprint='' AND refs_json LIKE ? "
                "ORDER BY created_at DESC",
                (dataset_id, f"%{metadata_revision}%"),
            ).fetchall()

    # Preview approvals (api.segmentation, segmentation.preview)

    def get_segmentation_approval(self, preview_id: str, profile_id: str) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT * FROM segmentation_approvals WHERE preview_id = ? AND profile_id = ?",
                (preview_id, profile_id),
            ).fetchone()

    def get_segmentation_approval_hashes(
        self, preview_id: str, profile_id: str
    ) -> sqlite3.Row | None:
        with self.connect() as connection:
            return connection.execute(
                "SELECT recipe_hash, artifact_fingerprint FROM segmentation_approvals "
                "WHERE preview_id=? AND profile_id=?",
                (preview_id, profile_id),
            ).fetchone()

    def upsert_segmentation_approval(
        self,
        preview_id: str,
        profile_id: str,
        recipe_hash: str,
        artifact_fingerprint: str,
        token_hash: str,
    ) -> None:
        with self.connect() as connection:
            connection.execute(
                """INSERT INTO segmentation_approvals
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(preview_id, profile_id)
                DO UPDATE SET recipe_hash=excluded.recipe_hash,
                artifact_fingerprint=excluded.artifact_fingerprint,
                token_hash=excluded.token_hash""",
                (preview_id, profile_id, recipe_hash, artifact_fingerprint, token_hash),
            )

    # Source changes (segmentation.source_changes)

    def record_segmentation_source_verified(
        self,
        dataset_id: str,
        fingerprint: str,
        *,
        keep_files: bool,
        files_json: Callable[[], str],
    ) -> None:
        """Keep the file digests of a version that verified (``files_json``,
        read only when ``keep_files`` and none are recorded yet) and resolve a
        change recorded for it."""
        with self.connect() as connection:
            known, unresolved = connection.execute(
                """SELECT
                    EXISTS(SELECT 1 FROM segmentation_source_files
                           WHERE dataset_id=? AND fingerprint=?),
                    EXISTS(SELECT 1 FROM segmentation_source_changes
                           WHERE dataset_id=? AND fingerprint=? AND resolved_at IS NULL)""",
                (dataset_id, fingerprint, dataset_id, fingerprint),
            ).fetchone()
            if keep_files and not known:
                connection.execute(
                    "INSERT OR IGNORE INTO segmentation_source_files"
                    "(dataset_id,fingerprint,files_json,recorded_at) VALUES(?,?,?,?)",
                    (dataset_id, fingerprint, files_json(), utc_now()),
                )
            if unresolved:
                connection.execute(
                    "UPDATE segmentation_source_changes SET resolved_at=? "
                    "WHERE dataset_id=? AND fingerprint=? AND resolved_at IS NULL",
                    (utc_now(), dataset_id, fingerprint),
                )

    def segmentation_source_change_baseline(
        self, dataset_id: str, fingerprint: str, actual_fingerprint: str
    ) -> tuple[bool, sqlite3.Row | None]:
        """Whether the version's unresolved change already has this outcome
        and, when it does not, the version's recorded file digests."""
        with self.connect() as connection:
            existing = connection.execute(
                "SELECT actual_fingerprint FROM segmentation_source_changes "
                "WHERE dataset_id=? AND fingerprint=? AND resolved_at IS NULL",
                (dataset_id, fingerprint),
            ).fetchone()
            if existing is not None and existing["actual_fingerprint"] == actual_fingerprint:
                return True, None
            recorded = connection.execute(
                "SELECT files_json FROM segmentation_source_files "
                "WHERE dataset_id=? AND fingerprint=?",
                (dataset_id, fingerprint),
            ).fetchone()
        return False, recorded

    def record_segmentation_source_change(
        self, dataset_id: str, fingerprint: str, actual_fingerprint: str, changes_json: str
    ) -> None:
        with self.connect() as connection:
            connection.execute(
                "INSERT OR REPLACE INTO segmentation_source_changes"
                "(dataset_id,fingerprint,actual_fingerprint,changes_json,detected_at,resolved_at) "
                "VALUES(?,?,?,?,?,NULL)",
                (dataset_id, fingerprint, actual_fingerprint, changes_json, utc_now()),
            )

    def get_segmentation_source_change(
        self, dataset_id: str, fingerprint: str
    ) -> sqlite3.Row | None:
        """The unresolved change of a source version."""
        with self.connect() as connection:
            return connection.execute(
                "SELECT changes_json, detected_at FROM segmentation_source_changes "
                "WHERE dataset_id=? AND fingerprint=? AND resolved_at IS NULL",
                (dataset_id, fingerprint),
            ).fetchone()

    # Export plan (segmentation.export)

    def list_segmentation_preview_views(self, preview_ids: list[str]) -> list[sqlite3.Row]:
        """The dataset, episode, camera and frame count of each preview job."""
        rows: list[sqlite3.Row] = []
        with self.connect() as connection:
            for start in range(0, len(preview_ids), 500):
                chunk = preview_ids[start : start + 500]
                rows.extend(
                    connection.execute(
                        f"""SELECT json_extract(payload_json, '$.spec.dataset_id') AS dataset_id,
                               json_extract(payload_json, '$.spec.episode_index') AS episode,
                               json_extract(payload_json, '$.spec.video_key') AS camera,
                               json_extract(result_json, '$.frame_count') AS frames
                        FROM jobs WHERE id IN ({",".join("?" for _ in chunk)})""",
                        chunk,
                    )
                )
        return rows
