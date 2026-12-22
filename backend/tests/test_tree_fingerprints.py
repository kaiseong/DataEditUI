"""Preview trees are hashed in child processes, several at once
(DATASETUI_HASH_PROCESSES), with the fingerprints of one by one. A tree's
fingerprint does not depend on how its root is named."""

from __future__ import annotations

from pathlib import Path

import pytest

from datasetui.content_integrity import (
    ContentIntegrityError,
    dataset_content_fingerprint,
    dataset_content_manifest,
    hash_processes,
    tree_fingerprints,
)


def _trees(root: Path, count: int = 4) -> list[Path]:
    trees = []
    for number in range(count):
        tree = root / f"preview-{number}"
        for index in range(30):
            path = tree / f"part-{index % 3}" / f"{index:04d}.png"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(bytes([number, index]) * (index + 1))
        trees.append(tree)
    return trees


def test_child_processes_give_the_fingerprints_in_order(tmp_path, monkeypatch):
    trees = _trees(tmp_path)
    expected = [dataset_content_fingerprint(tree) for tree in trees]
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "3")
    assert list(tree_fingerprints(trees)) == expected
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "1")
    assert list(tree_fingerprints(trees, reuse_file_digests=True)) == expected


def test_a_tree_that_fails_in_a_child_is_raised_in_order(tmp_path, monkeypatch):
    trees = _trees(tmp_path)
    (trees[1] / "part-0" / "link.png").symlink_to(trees[0] / "part-0" / "0000.png")
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "2")
    found = tree_fingerprints(trees)
    assert next(found) == dataset_content_fingerprint(trees[0])
    with pytest.raises(ContentIntegrityError, match="unsafe file"):
        next(found)


def test_the_switch_and_a_bad_value(monkeypatch, caplog):
    monkeypatch.delenv("DATASETUI_HASH_PROCESSES", raising=False)
    assert hash_processes() == 6
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "0")
    assert hash_processes() == 1
    monkeypatch.setenv("DATASETUI_HASH_PROCESSES", "many")
    assert hash_processes() == 6
    assert "DATASETUI_HASH_PROCESSES" in caplog.text


# Names whose order as paths differs from their order name by name ("a b",
# "a.b" and "A" sort around "a/"); each file holds its own name.
_NAMED_FILES = ("a b/1", "a/10", "a/9", "a.b/1", "z", "a/sub/x", "A/1", "가/1")
# Its fingerprint, sorted by whole relative paths. Stored fingerprints are
# compared with new ones: the value must never move.
_NAMED_TREE_FINGERPRINT = (
    "197a2f31a53c8c31df7d080719527e5402986637e21bfb1d4a42d4dcf15d0856"
)


def _named_tree(root: Path) -> Path:
    for name in _NAMED_FILES:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(name.encode())
    return root


def test_fingerprint_is_the_same_however_the_root_is_named(tmp_path, monkeypatch):
    tree = _named_tree(tmp_path / "tree")
    absolute = dataset_content_manifest(tree, include_files=True)
    assert absolute["tree_sha256"] == _NAMED_TREE_FINGERPRINT
    assert absolute["file_count"] == len(_NAMED_FILES)
    # Files are hashed in the order of their relative paths.
    assert list(absolute["files"]) == sorted(_NAMED_FILES)

    roots = [(tmp_path, tree), (tmp_path, tree / "a" / "..")]
    # Relative to the folder above, with and without a ".." part.
    roots += [(tmp_path, Path("tree")), (tmp_path, Path("tree/a/.."))]
    # The tree itself as ".": the files' paths do not start with the root's text.
    roots += [(tree, Path(".")), (tree, Path("./a/.."))]
    for working_directory, root in roots:
        monkeypatch.chdir(working_directory)
        manifest = dataset_content_manifest(root, include_files=True)
        assert manifest == absolute, root
        assert dataset_content_fingerprint(root) == _NAMED_TREE_FINGERPRINT, root
        # The repeated check of a preview folder: digests remembered per file.
        for _ in range(2):
            assert (
                dataset_content_fingerprint(root, reuse_file_digests=True)
                == _NAMED_TREE_FINGERPRINT
            ), root
