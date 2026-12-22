import json

import pytest

from datasetui.segmentation import preview
from datasetui.segmentation.errors import SegmentationError
from datasetui.segmentation.preview import read_manifest


def write_manifest(root, files: int) -> int:
    manifest = {
        "artifacts": {
            "file_sha256": {f"instances/{index:07d}.png": "0" * 64 for index in range(files)}
        },
        "model": {"candidates": True},
    }
    raw = json.dumps(manifest).encode()
    (root / "manifest.json").write_bytes(raw)
    return len(raw)


def test_a_manifest_over_16_mib_is_read_for_re_renders_and_exports(tmp_path):
    # A long multi-object preview lists this many files: 22 MiB.
    size = write_manifest(tmp_path, 242_862)
    assert size > 16 * 1024 * 1024

    manifest = read_manifest(tmp_path)

    assert len(manifest["artifacts"]["file_sha256"]) == 242_862


def test_a_manifest_over_the_bound_is_still_refused(tmp_path, monkeypatch):
    size = write_manifest(tmp_path, 100)
    monkeypatch.setattr(preview, "MAX_MANIFEST_BYTES", size - 1)

    with pytest.raises(SegmentationError, match="Preview manifest is unavailable"):
        read_manifest(tmp_path)
