"""Verified file digests survive the process and verified copies."""

from __future__ import annotations

import os
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from datasetui import content_integrity
from datasetui.content_integrity import (
    ContentIntegrityError,
    copy_verified_files,
    dataset_content_manifest,
    digest_store_path,
    file_sha256,
)


def _tree(root: Path) -> Path:
    (root / "meta").mkdir(parents=True)
    (root / "data").mkdir()
    (root / "meta/info.json").write_text('{"fps": 10}', encoding="utf-8")
    (root / "data/a.parquet").write_bytes(b"first" * 100)
    (root / "data/b.parquet").write_bytes(b"second")
    return root


def _new_process(monkeypatch) -> list[Path]:
    """Forget in-process digests and record every file that is read again."""
    content_integrity._FILE_DIGEST_CACHE.clear()
    reads: list[Path] = []
    original = content_integrity.hash_regular_file

    def counted(path):
        reads.append(path)
        return original(path)

    monkeypatch.setattr(content_integrity, "hash_regular_file", counted)
    return reads


def test_store_reuses_digests_in_a_new_process(tmp_path, monkeypatch):
    root = _tree(tmp_path / "ds")
    store = tmp_path / "cache/integrity/file-digests.sqlite3"
    first = dataset_content_manifest(root, reuse_file_digests=True, digest_store=store)
    assert store.is_file()

    reads = _new_process(monkeypatch)
    again = dataset_content_manifest(root, reuse_file_digests=True, digest_store=store)
    assert again == first == dataset_content_manifest(root)
    # Only the explicit full hash above read the files; the store answered the rest.
    assert len(reads) == 3


def test_store_rehashes_a_file_whose_identity_changed(tmp_path, monkeypatch):
    root = _tree(tmp_path / "ds")
    store = tmp_path / "store.sqlite3"
    dataset_content_manifest(root, reuse_file_digests=True, digest_store=store)
    time.sleep(0.05)  # inode timestamps use a coarse clock tick
    target = root / "data/b.parquet"
    stat = target.stat()
    target.write_bytes(b"SECOND")  # same size
    os.utime(target, ns=(stat.st_atime_ns, stat.st_mtime_ns))  # same mtime, new ctime

    reads = _new_process(monkeypatch)
    changed = dataset_content_manifest(root, reuse_file_digests=True, digest_store=store)
    assert reads == [target]
    content_integrity._FILE_DIGEST_CACHE.clear()
    assert changed == dataset_content_manifest(root)


def test_without_a_store_a_new_process_reads_everything(tmp_path, monkeypatch):
    root = _tree(tmp_path / "ds")
    dataset_content_manifest(root, reuse_file_digests=True)
    reads = _new_process(monkeypatch)
    dataset_content_manifest(root, reuse_file_digests=True)
    assert len(reads) == 3


def test_an_unusable_store_only_costs_a_rehash(tmp_path, monkeypatch, caplog):
    root = _tree(tmp_path / "ds")
    broken = tmp_path / "store.sqlite3"
    broken.write_bytes(b"not a database" * 100)
    expected = dataset_content_manifest(root)
    reads = _new_process(monkeypatch)
    with caplog.at_level("WARNING"):
        manifest = dataset_content_manifest(
            root, reuse_file_digests=True, digest_store=broken
        )
    assert manifest == expected
    assert len(reads) == 3
    assert "file digest store" in caplog.text


class _SwitchConnection:
    """Answers the journal-mode statements; the switch fails ``failures`` times."""

    def __init__(self, mode: str, error: str = "database is locked", failures: int = 0):
        self.mode, self.error, self.failures, self.switches = mode, error, failures, 0

    def execute(self, statement: str):
        if statement == "PRAGMA journal_mode = WAL":
            self.switches += 1
            if self.switches <= self.failures:
                raise sqlite3.OperationalError(self.error)
            self.mode = "wal"
        return SimpleNamespace(fetchone=lambda: (self.mode,))


def test_wal_switch_lost_to_another_process_is_retried(monkeypatch):
    """Processes that create the store together race for the switch to WAL and
    SQLite fails the loser at once ("database is locked"); only that is retried."""
    monkeypatch.setattr(content_integrity, "_WAL_SWITCH_DELAYS", (0, 0, 0))
    raced = _SwitchConnection("delete", failures=2)
    content_integrity._use_wal(raced)
    assert (raced.mode, raced.switches) == ("wal", 3)

    already = _SwitchConnection("wal")
    content_integrity._use_wal(already)
    assert already.switches == 0  # WAL stays set in the file

    stuck = _SwitchConnection("delete", failures=10)
    with pytest.raises(sqlite3.OperationalError):
        content_integrity._use_wal(stuck)
    assert stuck.switches == 4

    broken = _SwitchConnection("delete", error="disk I/O error", failures=1)
    with pytest.raises(sqlite3.OperationalError):
        content_integrity._use_wal(broken)
    assert broken.switches == 1


def test_store_keeps_at_most_its_limit_least_recently_used_first(tmp_path, monkeypatch):
    monkeypatch.setattr(content_integrity, "_DIGEST_STORE_LIMIT", 4)
    store = tmp_path / "store.sqlite3"
    old = _tree(tmp_path / "old")
    dataset_content_manifest(old, reuse_file_digests=True, digest_store=store)
    time.sleep(0.01)
    new = _tree(tmp_path / "new")
    dataset_content_manifest(new, reuse_file_digests=True, digest_store=store)
    with sqlite3.connect(store) as connection:
        paths = [row[0] for row in connection.execute("SELECT path FROM file_digests")]
    assert len(paths) == 4
    assert sum(path.startswith(str(new) + os.sep) for path in paths) == 3


def test_store_rows_belong_to_their_root_only(tmp_path, monkeypatch):
    store = tmp_path / "store.sqlite3"
    first = _tree(tmp_path / "ds")
    # A sibling whose name extends the first root's name must not match its rows.
    second = _tree(tmp_path / "ds2")
    dataset_content_manifest(first, reuse_file_digests=True, digest_store=store)
    reads = _new_process(monkeypatch)
    dataset_content_manifest(second, reuse_file_digests=True, digest_store=store)
    assert len(reads) == 3


def test_settings_switch_the_store(tmp_path, monkeypatch):
    from datasetui.config import Settings

    monkeypatch.setenv("DATASETUI_CACHE_ROOT", str(tmp_path / "cache"))
    monkeypatch.delenv("DATASETUI_FILE_DIGEST_CACHE", raising=False)
    settings = Settings.from_env()
    assert settings.file_digest_cache is True
    assert digest_store_path(settings) == tmp_path / "cache/integrity/file-digests.sqlite3"
    monkeypatch.setenv("DATASETUI_FILE_DIGEST_CACHE", "off")
    assert digest_store_path(Settings.from_env()) is None
    assert digest_store_path(SimpleNamespace(cache_root=tmp_path)) is None


def test_load_source_reuses_digests_of_an_earlier_job(tmp_path, monkeypatch):
    from test_segmentation import _registered

    from datasetui.segmentation.source import load_source

    settings, database, _, dataset = _registered(tmp_path)
    load_source(database, settings, dataset["id"], dataset["fingerprint"])
    reads = _new_process(monkeypatch)
    _, source = load_source(database, settings, dataset["id"], dataset["fingerprint"])
    assert source.segmentation_fingerprint == dataset["fingerprint"]
    assert reads == []


def test_file_sha256_reuses_the_verified_digest(tmp_path, monkeypatch):
    root = _tree(tmp_path / "ds")
    manifest = dataset_content_manifest(root, reuse_file_digests=True, include_files=True)
    monkeypatch.setattr(
        content_integrity,
        "hash_regular_file",
        lambda path: pytest.fail("verified digest must be reused"),
    )
    assert file_sha256(root / "data/a.parquet") == manifest["files"]["data/a.parquet"][1]


def test_verified_copy_needs_no_second_read(tmp_path, monkeypatch):
    root = _tree(tmp_path / "ds")
    manifest = dataset_content_manifest(root, include_files=True)
    assert set(manifest["files"]) == {"meta/info.json", "data/a.parquet", "data/b.parquet"}
    progress: list[tuple[int, int]] = []
    copy = tmp_path / "copy"
    copy_verified_files(
        root,
        copy,
        manifest["files"],
        on_bytes=lambda done, total: progress.append((done, total)),
    )
    assert progress[-1] == (manifest["total_bytes"], manifest["total_bytes"])
    for relative in manifest["files"]:
        assert (copy / relative).read_bytes() == (root / relative).read_bytes()
        assert (copy / relative).stat().st_mtime_ns == (root / relative).stat().st_mtime_ns
    monkeypatch.setattr(
        content_integrity,
        "hash_regular_file",
        lambda path: pytest.fail("the copy was hashed while it was written"),
    )
    copied = dataset_content_manifest(copy, reuse_file_digests=True)
    assert copied["tree_sha256"] == manifest["tree_sha256"]


def test_verified_copy_fails_on_bytes_that_differ_from_the_manifest(tmp_path):
    root = _tree(tmp_path / "ds")
    manifest = dataset_content_manifest(root, include_files=True)
    (root / "data/b.parquet").write_bytes(b"SECOND")
    with pytest.raises(ContentIntegrityError, match="verified digest"):
        copy_verified_files(root, tmp_path / "copy", manifest["files"])
    with pytest.raises(ContentIntegrityError, match="unsafe"):
        copy_verified_files(root, tmp_path / "other", {"../x": (1, "0" * 64)})
