from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

from datasetui.content_integrity import ContentIntegrityError, dataset_tree_identity


def _tree(root: Path) -> Path:
    (root / "meta").mkdir(parents=True)
    (root / "data").mkdir()
    (root / "meta/info.json").write_text("{}", encoding="utf-8")
    (root / "data/a.parquet").write_bytes(b"first")
    return root


def test_tree_identity_is_stable_for_an_untouched_tree(tmp_path: Path) -> None:
    root = _tree(tmp_path / "ds")
    assert dataset_tree_identity(root) == dataset_tree_identity(root)


@pytest.mark.parametrize("change", ["rewrite", "add", "remove", "replace"])
def test_tree_identity_detects_any_file_change(tmp_path: Path, change: str) -> None:
    root = _tree(tmp_path / "ds")
    before = dataset_tree_identity(root)
    time.sleep(0.05)  # inode timestamps use a coarse clock tick
    target = root / "data/a.parquet"
    if change == "rewrite":
        stat = target.stat()
        target.write_bytes(b"other")  # same size
        os.utime(target, ns=(stat.st_atime_ns, stat.st_mtime_ns))  # same mtime
    elif change == "add":
        (root / "data/b.parquet").write_bytes(b"new")
    elif change == "remove":
        target.unlink()
    else:
        replacement = root / "data/tmp"
        replacement.write_bytes(b"first")
        replacement.replace(target)
    assert dataset_tree_identity(root) != before


def test_tree_identity_rejects_symlinks(tmp_path: Path) -> None:
    root = _tree(tmp_path / "ds")
    (root / "data/link.parquet").symlink_to(tmp_path / "elsewhere")
    with pytest.raises(ContentIntegrityError):
        dataset_tree_identity(root)


def test_a_renamed_tree_reuses_digests_only_for_unchanged_files(tmp_path, monkeypatch):
    """Digests read before a rename are reused for the same device,
    inode, size, mtime and ctime; a file changed since is read again."""
    from datasetui import content_integrity

    staging = tmp_path / "staging"
    (staging / "a").mkdir(parents=True)
    (staging / "a" / "x.bin").write_bytes(b"x" * 10)
    (staging / "y.bin").write_bytes(b"y" * 10)
    content_integrity.fresh_tree_manifest(staging, order="path", remember=True)
    final = tmp_path / "final"
    staging.rename(final)
    time.sleep(0.05)  # inode timestamps use a coarse clock tick
    (final / "y.bin").write_bytes(b"z" * 10)  # same size, written after it was read
    (final / "manifest.json").write_text("{}")
    reads = []
    real_hash = content_integrity.hash_regular_file
    monkeypatch.setattr(
        content_integrity, "hash_regular_file", lambda path: reads.append(path.name) or real_hash(path)
    )
    moved = content_integrity.dataset_content_fingerprint(
        final, reuse_file_digests=True, moved_from=staging
    )
    assert sorted(reads) == ["manifest.json", "y.bin"]
    assert moved == content_integrity.dataset_content_fingerprint(final)
