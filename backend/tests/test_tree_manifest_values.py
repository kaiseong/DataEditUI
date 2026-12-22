"""The tree hashes share one walker and one line format, and every
hash keeps the order its stored values were written with."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest

from datasetui.content_integrity import (
    ContentIntegrityError,
    TreeDigest,
    dataset_content_manifest,
    fresh_tree_manifest,
)
from datasetui.dataset_io.publish import tree_manifest
from datasetui.hf_errors import HuggingFaceImportValidationError
from datasetui.huggingface import _build_tree_manifest
from datasetui.segmentation.errors import SegmentationError
from datasetui.segmentation.preview import _preview_artifact_manifest
from datasetui.transform_errors import CurationTransformError


def _write(root: Path, files: dict[str, bytes]) -> Path:
    for relative, content in files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    return root


def _tree(root: Path) -> Path:
    # "z.txt" sorts after the directories in a path sort, and meta/ has files
    # and a subdirectory: walk order and path order differ.
    return _write(
        root,
        {
            "z.txt": b"zzz",
            "README.md": b"readme",
            "data/b.bin": bytes(range(256)),
            "data/chunk-000/file-000.parquet": b"parquet",
            "meta/info.json": b'{"a":1}',
            "meta/episodes/chunk-000/file-000.parquet": b"episodes",
            "videos/a/chunk-000/file-000.mp4": b"\x00" * 3000,
        },
    )


def _chain(root: Path) -> Path:
    # One subdirectory per level: os.walk order is the same on any filesystem.
    return _write(
        root,
        {
            "z.txt": b"zzz",
            "README.md": b"readme",
            "meta/info.json": b'{"a":1}',
            "meta/stats.json": b"{}",
            "meta/episodes/chunk-000/file-000.parquet": b"episodes",
        },
    )


def test_stored_values_are_unchanged(tmp_path):
    tree = _tree(tmp_path / "tree")
    (tree / "meta/manifest.json").write_bytes(b"excluded")
    chain = _chain(tmp_path / "chain")

    assert dataset_content_manifest(tree) == {
        "tree_sha256": "0bb0d0476815c508eadb6db4bfd10738ab8f6eaaf8628b3f8f309fc95082c07a",
        "file_count": 8,
        "total_bytes": 3295,
    }
    assert dataset_content_manifest(chain)["tree_sha256"] == (
        "8721f5312ef9c6e3b3c2b55be3de73cb4c374cecc04dc5cc33b01e6e8c3aa410"
    )
    # Output manifests (manifest_sha256 of curation, merge, conversion): walk order.
    assert tree_manifest(tree) == {
        "tree_sha256": "11d33343c022265eae2b32ccc35ac2704b7362603035aca3a7dfe8f7db6f2432",
        "file_count": 8,
        "total_bytes": 3295,
    }
    chain_value = "b1c74a6847f929b2cdac720c6eb9217fe1234343fb1693621f13f407cf97b946"
    assert tree_manifest(chain)["tree_sha256"] == chain_value
    assert _build_tree_manifest(chain) == {
        "tree_sha256": chain_value,
        "file_count": 5,
        "total_bytes": 26,
    }
    preview = _preview_artifact_manifest(tree)
    assert preview["tree_sha256"] == (
        "c5ef9e87706020d6ae14049004320c2de91bf9eeef2e4f2bf8748f3bbc1c15ad"
    )
    assert (preview["file_count"], preview["total_bytes"]) == (7, 3287)
    assert "meta/manifest.json" not in preview["file_sha256"]
    assert preview["file_sha256"]["data/b.bin"] == (
        "40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880"
    )


def test_hugging_face_manifest_keeps_the_directory_order_of_the_filesystem(tmp_path):
    """Revisions stored by older imports were hashed in os.walk order with
    unsorted subdirectories; a reused revision must hash the same."""
    tree = _tree(tmp_path / "tree")
    digest = hashlib.sha256()
    for current, _, files in os.walk(tree):
        for name in sorted(files):
            path = Path(current) / name
            content = path.read_bytes()
            digest.update(
                f"{path.relative_to(tree).as_posix()}\0{len(content)}\0"
                f"{hashlib.sha256(content).hexdigest()}\n".encode()
            )
    assert _build_tree_manifest(tree)["tree_sha256"] == digest.hexdigest()


def test_tree_digest_is_the_line_format_of_every_manifest():
    tree = TreeDigest()
    tree.add("a/b", 3, "f" * 64)
    expected = hashlib.sha256(f"a/b\0{3}\0{'f' * 64}\n".encode()).hexdigest()
    assert tree.manifest() == {"tree_sha256": expected, "file_count": 1, "total_bytes": 3}


def test_every_tree_hash_rejects_the_same_unsafe_entries(tmp_path):
    for name, link in (("file", "linked.bin"), ("directory", "linked")):
        root = _chain(tmp_path / name)
        target = root / ("z.txt" if name == "file" else "meta")
        (root / link).symlink_to(target)
        with pytest.raises(ContentIntegrityError):
            fresh_tree_manifest(root)
        with pytest.raises(ContentIntegrityError):
            dataset_content_manifest(root)
        with pytest.raises(CurationTransformError):
            tree_manifest(root)
        with pytest.raises(HuggingFaceImportValidationError):
            _build_tree_manifest(root)
        with pytest.raises(SegmentationError):
            _preview_artifact_manifest(root)


@pytest.mark.parametrize("order", ["walk", "path"])
def test_copy_tree_with_manifest_matches_a_fresh_manifest_of_the_source(
    tmp_path: Path, order: str
) -> None:
    """Hashing while copying gives the manifest a separate pass gives,
    and copies folders (also empty ones), files and their times."""
    from datasetui.content_integrity import copy_tree_with_manifest

    source = tmp_path / "source"
    (source / "meta").mkdir(parents=True)
    (source / "data/chunk-000").mkdir(parents=True)
    (source / "videos").mkdir()
    (source / "meta/info.json").write_text('{"fps": 30}')
    (source / "data/chunk-000/episode_000000.parquet").write_bytes(b"x" * 70000)
    (source / "README.md").write_text("readme")
    os.utime(source / "README.md", ns=(1_000_000_000, 2_000_000_000))
    seen: list[int] = []

    manifest = copy_tree_with_manifest(
        source, tmp_path / "copy", order=order, on_bytes=seen.append
    )

    assert manifest == fresh_tree_manifest(source, order=order)
    assert fresh_tree_manifest(tmp_path / "copy", order=order) == manifest
    assert (tmp_path / "copy/videos").is_dir()
    assert (tmp_path / "copy/README.md").stat().st_mtime_ns == 2_000_000_000
    assert sum(seen) == manifest["total_bytes"]
    with pytest.raises(FileExistsError):
        copy_tree_with_manifest(source, tmp_path / "copy")


def test_publishing_keeps_the_cause_of_an_unreadable_output(tmp_path, monkeypatch):
    """A file that changed while it was copied is not reported
    as a symlink or an unsafe file."""
    from datasetui.dataset_io import publish

    root = _chain(tmp_path / "unsafe")
    (root / "linked.bin").symlink_to(root / "z.txt")
    with pytest.raises(CurationTransformError, match="unsafe file"):
        tree_manifest(root)

    def changed(*args, **kwargs):
        raise ContentIntegrityError("dataset file changed during copy")

    monkeypatch.setattr(publish, "copy_tree_with_manifest", changed)
    with pytest.raises(CurationTransformError) as failure:
        publish._copy_with_manifest(
            _chain(tmp_path / "changing"), tmp_path / "copy", on_bytes=lambda size: None
        )
    assert "changed during copy" in str(failure.value)
    assert "symlink" not in str(failure.value)
