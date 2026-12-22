"""Segmentation table changes are recorded in schema_migrations."""

from __future__ import annotations

from datasetui.database import SEGMENTATION_SCHEMA_VERSIONS, Database
from datasetui.segmentation.workflows import initialize_segmentation_workflows


def test_segmentation_versions_are_recorded_once_beside_the_core_ones(tmp_path):
    database = Database(tmp_path / "datasetui.sqlite3")
    database.initialize()
    core = database.schema_versions()
    assert max(core) < 1000

    initialize_segmentation_workflows(database)
    with database.connect() as connection:
        first = dict(
            connection.execute(
                "SELECT version, applied_at FROM schema_migrations WHERE version >= 1000"
            ).fetchall()
        )
    initialize_segmentation_workflows(database)
    database.initialize()  # core migrations ignore the 1000+ records

    assert database.schema_versions() == core + list(SEGMENTATION_SCHEMA_VERSIONS)
    with database.connect() as connection:
        again = dict(
            connection.execute(
                "SELECT version, applied_at FROM schema_migrations WHERE version >= 1000"
            ).fetchall()
        )
    assert again == first  # recorded once, never rewritten


def test_registry_from_before_the_records_keeps_its_rows(tmp_path):
    """A DB without version records: tables exist, records and column do not."""
    database = Database(tmp_path / "datasetui.sqlite3")
    database.initialize()
    profile = database.create_profile("Segmentation owner")
    with database.connect() as connection:
        connection.executescript(
            """
            CREATE TABLE segmentation_templates (
                id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
                name TEXT NOT NULL, signature_json TEXT NOT NULL,
                snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, UNIQUE(profile_id, name)
            );
            CREATE TABLE segmentation_batches (
                id TEXT PRIMARY KEY, profile_id TEXT NOT NULL,
                template_id TEXT NOT NULL, dataset_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL, request_json TEXT NOT NULL,
                template_snapshot_json TEXT NOT NULL, idempotency_key TEXT NOT NULL,
                created_at TEXT NOT NULL, UNIQUE(profile_id, idempotency_key)
            );
            """
        )
        connection.execute(
            "INSERT INTO segmentation_batches VALUES (?,?,?,?,?,?,?,?,?)",
            (
                "batch-1",
                profile["id"],
                "template-1",
                "dataset-1",
                "fingerprint",
                "{}",
                "{}",
                "key",
                "2026-11-01T00:00:00+00:00",
            ),
        )

    initialize_segmentation_workflows(database)

    with database.connect() as connection:
        row = dict(
            connection.execute(
                "SELECT * FROM segmentation_batches WHERE id='batch-1'"
            ).fetchone()
        )
    assert row["request_json"] == "{}"
    assert row["source_registry_fingerprint"] is None
    # 1004: an existing batch starts with no failed recovery attempt.
    assert (row["recovery_failures"], row["recovery_retry_at"]) == (0, None)
    # 1005: an existing batch belongs to no group; items start unedited.
    assert (row["group_id"], row["group_index"]) == (None, None)
    with database.connect() as connection:
        item_columns = {
            column["name"]
            for column in connection.execute("PRAGMA table_info(segmentation_batch_items)")
        }
        # 1006: the workspace history table exists, empty.
        history = connection.execute(
            "SELECT COUNT(*) FROM segmentation_workspace_history"
        ).fetchone()[0]
        # 1007: job lists find the batch a bound preview belongs to by index.
        item_indexes = {
            index["name"]
            for index in connection.execute("PRAGMA index_list(segmentation_batch_items)")
        }
        # 1008: what content checks found about source versions, empty.
        source_records = [
            connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("segmentation_source_files", "segmentation_source_changes")
        ]
    assert source_records == [0, 0]
    assert "edited_at" in item_columns and history == 0
    assert "segmentation_batch_items_preview" in item_indexes
    assert set(SEGMENTATION_SCHEMA_VERSIONS) <= set(database.schema_versions())
