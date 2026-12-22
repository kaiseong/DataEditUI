"""Loading and verifying a registered source dataset for segmentation."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pandas as pd
from PIL import Image

from datasetui.config import Settings
from datasetui.content_integrity import (
    ContentIntegrityError,
    dataset_content_manifest,
    digest_store_path,
)
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import read_regular_bytes, safe_dataset_root
from datasetui.dataset_io.source import DatasetSource
from datasetui.segmentation import source_changes
from datasetui.segmentation.errors import SegmentationError, SourceContentChangedError
from datasetui.segmentation.media import decode_frame, MAX_IMAGE_PIXELS
from datasetui.segmentation.paths import safe_directory_path, safe_regular_path


def require_ready(database: Database, dataset_id: str) -> dict[str, Any]:
    """The registry record of an available, ready dataset; reads no file.

    Requests use it before queueing a job; the job itself verifies the full
    content with load_source before it reads anything.
    """
    record = database.get_dataset(str(dataset_id))
    if not record["available"] or record["readiness"] != "ready":
        raise RecipeRevisionMismatchError(str(dataset_id))
    return record


def load_source(
    database: Database,
    settings: Settings,
    dataset_id: str,
    fingerprint: str | None = None,
    *,
    verify_content: bool = True,
    on_bytes: Callable[[int, int], None] | None = None,
) -> tuple[Path, DatasetSource]:
    record = require_ready(database, dataset_id)
    # Segmentation approvals bind the full content, independently of the
    # registry fingerprint, which covers only meta/info.json.
    expected = fingerprint
    root = safe_dataset_root(
        settings.nas_root, record["storage_area"], record["relative_path"]
    )
    if verify_content:
        try:
            # The digest store lets a fresh job process (RQ forks one per job)
            # skip files whose identity is unchanged since an earlier check.
            manifest = dataset_content_manifest(
                root,
                reuse_file_digests=True,
                on_bytes=on_bytes,
                digest_store=digest_store_path(settings),
                include_files=True,
            )
        except ContentIntegrityError as exc:
            raise RecipeRevisionMismatchError(str(dataset_id)) from exc
        actual = str(manifest["tree_sha256"])
        # What was found is kept for the batches of the version: its
        # files once, or how its files changed. Recording never decides.
        if expected is not None and actual != expected:
            source_changes.record_mismatch(
                database,
                str(dataset_id),
                expected,
                actual,
                manifest["files"],
                lambda: _read_source(root),
            )
            raise SourceContentChangedError(str(dataset_id))
        source_changes.record_verified(
            database,
            str(dataset_id),
            actual,
            manifest["files"],
            keep_files=bool(
                getattr(settings, "segmentation_source_file_records", False)
            ),
        )
    try:
        source = _read_source(root)
        if verify_content:
            source.segmentation_fingerprint = actual
    except Exception as exc:
        raise SegmentationError("Dataset source could not be loaded") from exc
    return root, source


def _read_source(root: Path) -> DatasetSource:
    info_path = safe_regular_path(root, root / "meta/info.json")
    safe_directory_path(root, root / "data")
    info = json.loads(read_regular_bytes(info_path, max_bytes=2 * 1024 * 1024))
    if not isinstance(info, dict):
        raise ValueError
    return DatasetSource(root, info)


def dataset_scope(
    database: Database, settings: Settings, dataset_id: str
) -> dict[str, Any]:
    _, source = load_source(database, settings, dataset_id)
    episodes = []
    for episode_index in range(int(source.info["total_episodes"])):
        data, _ = source.episode(episode_index)
        episodes.append({"episode_index": episode_index, "length": len(data)})
    return {
        "fingerprint": source.segmentation_fingerprint,
        "video_keys": list(source.video_keys),
        "episodes": episodes,
    }


def source_frame(
    database: Database,
    settings: Settings,
    dataset_id: str,
    episode_index: int,
    video_key: str,
    frame_index: int,
) -> bytes:
    root, source = load_source(database, settings, dataset_id, verify_content=False)
    data, metadata = _episode(source, episode_index)
    validate_video_selection(source, video_key, frame_index, len(data))
    path, start = source.video_source(episode_index, video_key, metadata)
    path = safe_regular_path(root, path)
    frame = decode_frame(path, start + frame_index)
    if frame.shape[0] * frame.shape[1] > MAX_IMAGE_PIXELS:
        raise SegmentationError("Video frame exceeds the image pixel limit")
    image = Image.fromarray(frame, mode="RGB")
    from io import BytesIO

    output = BytesIO()
    image.save(output, format="PNG", compress_level=6)
    return output.getvalue()


def _episode(
    source: DatasetSource, episode_index: int
) -> tuple[pd.DataFrame, dict[str, Any]]:
    total = int(source.info.get("total_episodes", 0))
    if episode_index < 0 or episode_index >= total:
        raise SegmentationError("Episode is outside the dataset")
    return source.episode(episode_index)


def validate_video_selection(
    source: DatasetSource, video_key: str, frame_index: int, frame_count: int
) -> None:
    if video_key not in source.video_keys:
        raise SegmentationError("Video key is not available")
    if frame_index < 0 or frame_index >= frame_count:
        raise SegmentationError("Frame is outside the episode")
