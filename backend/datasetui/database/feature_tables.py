"""Tables of the segmentation features.

Templates, batches and their items, workspaces and their history, frame
snapshots, preview approvals, source changes, robot body calibrations and YOLO
keep models. The core tables come from schema.MIGRATIONS (run by
Database.initialize); these are created by the features that use them, with
CREATE ... IF NOT EXISTS and column checks: most when the API builds its
routes, the frame snapshots with the first one stored.
"""

from __future__ import annotations

from datasetui.database.schema import utc_now

# The segmentation workflow tables are created here, outside database.schema
# MIGRATIONS (core versions stay under 1000). Each change made here gets the next
# number from 1001 and is recorded in schema_migrations once it exists, so the
# health endpoint's schema_versions shows what a registry DB (or a backup of
# it) holds. Recording only: core migrations never read these numbers.
SEGMENTATION_SCHEMA_VERSIONS = (
    1001,  # segmentation_templates, segmentation_batches, segmentation_batch_items
    1002,  # segmentation_batches.source_registry_fingerprint
    1003,  # segmentation_batches.stopped_at
    1004,  # segmentation_batches.recovery_failures, recovery_retry_at
    1005,  # segmentation_batches.group_id, group_index; segmentation_batch_items.edited_at
    1006,  # segmentation_workspace_history (written by segmentation.workspace)
    1007,  # index segmentation_batch_items(preview_id)
    1008,  # segmentation_source_files, segmentation_source_changes
)

# What content checks found about each source version; rows are only
# added or marked resolved (segmentation.source_changes).
SOURCE_CHANGE_TABLES = """
CREATE TABLE IF NOT EXISTS segmentation_source_files (
    dataset_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    files_json TEXT NOT NULL, recorded_at TEXT NOT NULL,
    PRIMARY KEY (dataset_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS segmentation_source_changes (
    dataset_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    actual_fingerprint TEXT NOT NULL, changes_json TEXT NOT NULL,
    detected_at TEXT NOT NULL, resolved_at TEXT,
    PRIMARY KEY (dataset_id, fingerprint)
);
"""

# The exact frames a client was shown, by token (segmentation.frames, catalog).
FRAME_SNAPSHOT_TABLE = """
CREATE TABLE IF NOT EXISTS segmentation_frame_snapshots (
    token TEXT PRIMARY KEY,
    dataset_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    refs_json TEXT NOT NULL,
    created_at TEXT NOT NULL
)
"""


class FeatureTablesMixin:
    """ensure_*: create a feature's tables when they do not exist yet."""

    def ensure_segmentation_workflow_tables(self) -> None:
        with self.connect() as connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS segmentation_templates (
                    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
                    name TEXT NOT NULL, snapshot_json TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
                );
                CREATE TABLE IF NOT EXISTS segmentation_batches (
                    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
                    template_id TEXT NOT NULL REFERENCES segmentation_templates(id),
                    dataset_id TEXT NOT NULL REFERENCES datasets(id), fingerprint TEXT NOT NULL,
                    source_registry_fingerprint TEXT,
                    request_json TEXT NOT NULL, template_snapshot_json TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL,
                    UNIQUE(profile_id, idempotency_key)
                );
                CREATE TABLE IF NOT EXISTS segmentation_batch_items (
                    id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES segmentation_batches(id),
                    ordinal INTEGER NOT NULL, episode_index INTEGER NOT NULL,
                    video_key TEXT NOT NULL, spec_json TEXT NOT NULL,
                    preview_id TEXT REFERENCES jobs(id), dispatch_error TEXT,
                    approved_recipe_hash TEXT, approved_artifact_fingerprint TEXT,
                    approved_token_hash TEXT, approved_at TEXT,
                    UNIQUE(batch_id, episode_index, video_key), UNIQUE(batch_id, ordinal)
                );
            """)
            columns = {
                row["name"]
                for row in connection.execute("PRAGMA table_info(segmentation_batches)")
            }
            if "source_registry_fingerprint" not in columns:
                connection.execute(
                    "ALTER TABLE segmentation_batches ADD COLUMN source_registry_fingerprint TEXT"
                )
            if "stopped_at" not in columns:
                # Set by "묶음 중지": recovery no longer dispatches the batch's
                # remaining items until the owner retries it.
                connection.execute(
                    "ALTER TABLE segmentation_batches ADD COLUMN stopped_at TEXT"
                )
            if "recovery_failures" not in columns:
                # Failed recovery attempts in a row and the time the next one may
                # start; a successful attempt or the owner's retry clears both.
                connection.execute(
                    "ALTER TABLE segmentation_batches ADD COLUMN recovery_failures INTEGER NOT NULL DEFAULT 0"
                )
            if "recovery_retry_at" not in columns:
                connection.execute(
                    "ALTER TABLE segmentation_batches ADD COLUMN recovery_retry_at TEXT"
                )
            if "group_id" not in columns:
                # A prepared selection larger than one batch becomes batches that
                # share the preparing job's id, in episode order (group_index).
                # Batches from before this column stay without a group.
                connection.execute("ALTER TABLE segmentation_batches ADD COLUMN group_id TEXT")
            if "group_index" not in columns:
                connection.execute(
                    "ALTER TABLE segmentation_batches ADD COLUMN group_index INTEGER"
                )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS segmentation_batches_group ON segmentation_batches(group_id)"
            )
            item_columns = {
                row["name"]
                for row in connection.execute("PRAGMA table_info(segmentation_batch_items)")
            }
            if "edited_at" not in item_columns:
                # When the item's review was invalidated (its object or render
                # settings changed) until a new preview is bound or approved, so
                # "수정됨 · 재생성 필요" survives a reload. Existing items stay NULL.
                connection.execute(
                    "ALTER TABLE segmentation_batch_items ADD COLUMN edited_at TEXT"
                )
            # Job lists fold a preview bound to an item into its batch's row.
            connection.execute(
                "CREATE INDEX IF NOT EXISTS segmentation_batch_items_preview "
                "ON segmentation_batch_items(preview_id)"
            )
            # The confirmed objects a workspace save replaced, with the approvals
            # that save revoked; rows are only added (segmentation.workspace).
            connection.execute("""
                CREATE TABLE IF NOT EXISTS segmentation_workspace_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    profile_id TEXT NOT NULL, dataset_id TEXT NOT NULL,
                    episode_index INTEGER NOT NULL, video_key TEXT NOT NULL,
                    revision INTEGER NOT NULL, metadata_revision TEXT,
                    objects_json TEXT NOT NULL, updated_at TEXT,
                    replaced_at TEXT NOT NULL, replaced_by_revision INTEGER NOT NULL,
                    revoked_json TEXT NOT NULL DEFAULT '[]'
                )""")
            connection.execute(
                "CREATE INDEX IF NOT EXISTS segmentation_workspace_history_scope ON "
                "segmentation_workspace_history(profile_id, dataset_id, episode_index, video_key)"
            )
            # What content checks found about each source version; rows
            # are only added or marked resolved (segmentation.source_changes).
            connection.executescript(SOURCE_CHANGE_TABLES)
            recorded_at = utc_now()
            connection.executemany(
                "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                [(version, recorded_at) for version in SEGMENTATION_SCHEMA_VERSIONS],
            )

    def ensure_segmentation_workspace_table(self) -> None:
        with self.connect() as connection:
            connection.execute('''CREATE TABLE IF NOT EXISTS segmentation_workspaces (
                profile_id TEXT NOT NULL REFERENCES profiles(id),
                dataset_id TEXT NOT NULL REFERENCES datasets(id),
                episode_index INTEGER NOT NULL, video_key TEXT NOT NULL,
                revision INTEGER NOT NULL, metadata_revision TEXT NOT NULL,
                objects_json TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY(profile_id,dataset_id,episode_index,video_key))''')

    def ensure_segmentation_approval_table(self) -> None:
        with self.connect() as connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS segmentation_approvals (
                preview_id TEXT NOT NULL REFERENCES jobs(id),
                profile_id TEXT NOT NULL REFERENCES profiles(id),
                recipe_hash TEXT NOT NULL, artifact_fingerprint TEXT NOT NULL,
                token_hash TEXT NOT NULL, PRIMARY KEY(preview_id, profile_id))""")

    def ensure_robot_body_tables(self) -> None:
        with self.connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS robot_body_calibrations (
                    id TEXT PRIMARY KEY REFERENCES jobs(id),
                    profile_id TEXT NOT NULL REFERENCES profiles(id),
                    dataset_id TEXT NOT NULL,
                    dataset_fingerprint TEXT,
                    robot_profile_id TEXT NOT NULL,
                    angles_json TEXT NOT NULL,
                    cameras_json TEXT NOT NULL,
                    status TEXT NOT NULL,
                    scores_json TEXT,
                    record_sha256 TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    finished_at TEXT
                );
                """
            )

    def ensure_keep_model_tables(self) -> None:
        with self.connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS keep_models (
                    id TEXT PRIMARY KEY REFERENCES jobs(id),
                    profile_id TEXT NOT NULL REFERENCES profiles(id),
                    name TEXT NOT NULL,
                    base_model_id TEXT,
                    base_name TEXT,
                    base_sha256 TEXT,
                    video_keys_json TEXT NOT NULL,
                    dataset_ids_json TEXT NOT NULL,
                    status TEXT NOT NULL,
                    summary_json TEXT,
                    metrics_json TEXT,
                    weights_sha256 TEXT,
                    record_sha256 TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    finished_at TEXT,
                    round INTEGER NOT NULL DEFAULT 1
                );
                CREATE INDEX IF NOT EXISTS keep_models_profile ON keep_models(profile_id, created_at);
                CREATE TABLE IF NOT EXISTS keep_model_applications (
                    id TEXT PRIMARY KEY REFERENCES jobs(id),
                    model_id TEXT NOT NULL REFERENCES keep_models(id),
                    profile_id TEXT NOT NULL REFERENCES profiles(id),
                    dataset_id TEXT NOT NULL,
                    template_id TEXT NOT NULL,
                    video_keys_json TEXT NOT NULL,
                    episode_count INTEGER NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(profile_id, idempotency_key)
                );
                CREATE INDEX IF NOT EXISTS keep_model_applications_model ON keep_model_applications(model_id);
                """
            )
