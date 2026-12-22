"""What content checks found about a source version.

A source version is a dataset with one whole-content fingerprint, the value
batches, previews and exports are bound to. Requests never hash a source, so
a batch cannot tell by itself that its version's videos or parquet files
changed (the registry fingerprint covers meta/info.json only). The checks
that hash it (load_source, in jobs) record here what they found:

- ``segmentation_source_files``: the file digests of a version that verified,
  once per version, so a later change can be listed file by file (unless
  DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS=0);
- ``segmentation_source_changes``: a version whose files no longer match it,
  with the files that differ (when its digests were recorded) and the
  episode inputs that read them, until a check finds the version again.

Rows are only added or marked resolved, never deleted. A record that cannot
be read or written is logged and never changes what the check decided.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable, Iterable, Mapping
from typing import Any

from datasetui.database import Database
from datasetui.dataset_io.source import DatasetSource


LOG = logging.getLogger(__name__)

# Paths kept per kind (changed, added, removed); the counts are always exact.
MAX_LISTED_PATHS = 100


def _compact(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def record_verified(
    database: Database,
    dataset_id: str,
    fingerprint: str,
    files: Mapping[str, tuple[int, str]],
    *,
    keep_files: bool,
) -> None:
    """A check found ``fingerprint``: keep its file digests (first time only,
    when ``keep_files``: DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS) and
    resolve a change recorded for it (its files were put back)."""
    try:
        database.record_segmentation_source_verified(
            dataset_id,
            fingerprint,
            keep_files=keep_files,
            files_json=lambda: _compact({path: digest for path, (_, digest) in files.items()}),
        )
    except sqlite3.Error as exc:
        LOG.warning("could not record the verified source of dataset %s: %s", dataset_id, exc)


def record_mismatch(
    database: Database,
    dataset_id: str,
    expected: str,
    actual: str,
    files: Mapping[str, tuple[int, str]],
    read_source: Callable[[], DatasetSource],
) -> None:
    """A check found ``actual`` where ``expected`` was asked for: record the
    change of ``expected``, with the files that differ from its recorded
    digests and the episode inputs reading them. A change already recorded
    with the same outcome keeps the time it was first found."""
    try:
        already_recorded, recorded = database.segmentation_source_change_baseline(
            dataset_id, expected, actual
        )
        if already_recorded:
            return
        change = describe_change(
            json.loads(recorded["files_json"]) if recorded else None,
            {path: digest for path, (_, digest) in files.items()},
            read_source,
        )
        database.record_segmentation_source_change(
            dataset_id, expected, actual, _compact(change)
        )
    except (sqlite3.Error, ValueError) as exc:
        LOG.warning("could not record the source change of dataset %s: %s", dataset_id, exc)


def describe_change(
    recorded: Mapping[str, str] | None,
    current: Mapping[str, str],
    read_source: Callable[[], DatasetSource],
) -> dict[str, Any]:
    """The difference between a version's recorded digests (path -> sha256)
    and the files found now; ``files_recorded`` is false when the version's
    digests were never recorded (for example with the file records turned off)."""
    if recorded is None:
        return {"files_recorded": False}
    changed = sorted(
        path for path in current.keys() & recorded.keys() if current[path] != recorded[path]
    )
    added = sorted(current.keys() - recorded.keys())
    removed = sorted(recorded.keys() - current.keys())
    inputs: dict[str, list[str]] | None
    episode_count: int | None
    try:
        source = read_source()
        episode_count = int(source.info.get("total_episodes", 0))
        inputs = episode_inputs(source, set(changed) | set(removed), episode_count)
    except Exception as exc:  # the change is still recorded, without episodes
        LOG.warning("could not map the changed files to episodes: %s", exc)
        inputs, episode_count = None, None
    return {
        "files_recorded": True,
        "changed_count": len(changed),
        "added_count": len(added),
        "removed_count": len(removed),
        "changed": changed[:MAX_LISTED_PATHS],
        "added": added[:MAX_LISTED_PATHS],
        "removed": removed[:MAX_LISTED_PATHS],
        "inputs": inputs,
        "episode_count": episode_count,
    }


def episode_inputs(
    source: DatasetSource, paths: set[str], episode_count: int
) -> dict[str, list[str]]:
    """Per episode (as text), its inputs whose file is in ``paths``: "data"
    for the parquet file holding its rows, a video key for its video file.
    Files shared by episodes (v3.0) count for every episode they hold."""
    inputs: dict[str, list[str]] = {}
    if not paths:
        return inputs

    def listed(path) -> bool:
        return path.relative_to(source.root).as_posix() in paths

    for episode in range(episode_count):
        metadata = source.episode_metadata.get(episode, {})
        found = ["data"] if listed(source.data_path(episode, metadata)) else []
        found += [
            key
            for key in source.video_keys
            if listed(source.video_source(episode, key, metadata)[0])
        ]
        if found:
            inputs[str(episode)] = found
    return inputs


def batch_change(
    database: Database,
    dataset_id: str,
    fingerprint: str,
    items: Iterable[Mapping[str, Any]],
) -> dict[str, Any] | None:
    """The unresolved change of a batch's source version, as the batch's
    screen shows it: when it was found, what differs and which of the
    batch's items (episode x camera) read a changed or removed file.
    ``affected_item_ids`` is null when the files are not known; an item whose
    episode is no longer in the source counts as affected."""
    try:
        row = database.get_segmentation_source_change(dataset_id, fingerprint)
        change = json.loads(row["changes_json"]) if row is not None else None
    except (sqlite3.Error, ValueError) as exc:
        LOG.warning("could not read the source change of dataset %s: %s", dataset_id, exc)
        return None
    if not isinstance(change, dict):
        return None
    shown: dict[str, Any] = {
        "detected_at": row["detected_at"],
        "files_recorded": bool(change.get("files_recorded")),
    }
    if not shown["files_recorded"]:
        return shown
    inputs = change.get("inputs")
    episode_count = change.get("episode_count")
    affected = None
    if isinstance(inputs, dict) and isinstance(episode_count, int):
        affected = [
            item["id"]
            for item in items
            if item["episode_index"] >= episode_count
            or {"data", item["video_key"]} & set(inputs.get(str(item["episode_index"]), ()))
        ]
    for kind in ("changed", "added", "removed"):
        shown[f"{kind}_count"] = int(change.get(f"{kind}_count", 0))
        shown[kind] = list(change.get(kind, []))
    shown["affected_item_ids"] = affected
    return shown
