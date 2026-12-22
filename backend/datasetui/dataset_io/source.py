"""DatasetSource: a validated view of one LeRobot dataset on disk."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from datasetui.config import _enabled
from datasetui.dataset_io.files import read_json_lines, require_regular_file, safe_child
from datasetui.dataset_io.tables import (
    arrow_frame,
    read_parquet,
    regular_parquet,
    safe_parquet_files,
    task_rows_from_frame,
)
from datasetui.transform_errors import CurationTransformError


def source_row_group_reads() -> bool:
    """DATASETUI_SOURCE_ROW_GROUP_READS (on by default)."""
    return _enabled("DATASETUI_SOURCE_ROW_GROUP_READS")


def episode_ranges(metadata: pq.FileMetaData) -> list[tuple[int, int] | None] | None:
    """Each row group's lowest and highest episode_index from the file footer's
    statistics; None for a group without them (it may hold any episode). None
    for a file without an integer episode_index column: it is read whole."""
    column = next(
        (
            index
            for index in range(metadata.num_columns)
            if metadata.schema.column(index).path == "episode_index"
            and metadata.schema.column(index).physical_type in {"INT32", "INT64"}
        ),
        None,
    )
    if column is None:
        return None
    ranges: list[tuple[int, int] | None] = []
    for group in range(metadata.num_row_groups):
        statistics = metadata.row_group(group).column(column).statistics
        ranges.append(
            (int(statistics.min), int(statistics.max))
            if statistics is not None and statistics.has_min_max
            else None
        )
    return ranges


def _recorded_length(metadata: dict[str, Any]) -> int | None:
    try:
        length = float(metadata["length"])
    except (KeyError, TypeError, ValueError):
        return None
    return int(length) if math.isfinite(length) else None


class DatasetSource:
    def __init__(self, root: Path, info: dict[str, Any]):
        self.root = root
        self.info = info
        self.version = str(info["codebase_version"])
        self.fps = float(info["fps"])
        self.video_keys = [
            key
            for key, value in info.get("features", {}).items()
            if isinstance(value, dict) and value.get("dtype") == "video"
        ]
        if any(
            key in {"", ".", ".."} or "/" in key or "\\" in key
            for key in self.video_keys
        ):
            raise CurationTransformError(
                "Dataset contains an unsafe video feature name"
            )
        self.tasks = self._load_tasks()
        self.episode_metadata = self._load_episode_metadata()
        self._v3_data_cache: tuple[Path, pd.DataFrame] | None = None
        # Row-group reads (DATASETUI_SOURCE_ROW_GROUP_READS): each v3 data
        # file's identity, footer and episode_index range per row group, and
        # the row groups the last episode used (the next one often starts there).
        self._v3_footers: dict[
            Path,
            tuple[
                tuple[int, ...], pq.FileMetaData, list[tuple[int, int] | None] | None
            ],
        ] = {}
        self._v3_groups: tuple[Path, tuple[int, ...], dict[int, pa.Table]] | None = (
            None
        )

    def _load_tasks(self) -> dict[int, str]:
        if self.version == "v3.0":
            path = self.root / "meta" / "tasks.parquet"
            if not path.is_file():
                return {}
            require_regular_file(path)
            frame = read_parquet(path)
            rows = task_rows_from_frame(frame)
            return {
                int(row["task_index"]): str(row.get("task", row.get("name", "")))
                for row in rows
            }
        path = self.root / "meta" / "tasks.jsonl"
        if not path.is_file():
            return {}
        require_regular_file(path)
        return {
            int(row["task_index"]): str(row.get("task", row.get("name", "")))
            for row in read_json_lines(path)
        }

    def _load_episode_metadata(self) -> dict[int, dict[str, Any]]:
        if self.version != "v3.0":
            path = self.root / "meta" / "episodes.jsonl"
            return {
                int(row["episode_index"]): row
                for row in (read_json_lines(path) if path.is_file() else [])
            }
        rows: list[dict[str, Any]] = []
        for path in safe_parquet_files(self.root / "meta" / "episodes"):
            rows.extend(read_parquet(path).to_dict("records"))
        return {int(row["episode_index"]): row for row in rows}

    def data_path(self, episode_index: int, metadata: dict[str, Any]) -> Path:
        """The parquet file holding the episode's rows (shared in v3)."""
        if self.version == "v3.0":
            chunk = int(metadata.get("data/chunk_index", 0))
            file_index = int(metadata.get("data/file_index", 0))
            return self.root / f"data/chunk-{chunk:03d}/file-{file_index:03d}.parquet"
        chunk_size = int(self.info.get("chunks_size", 1000))
        template = self.info.get(
            "data_path",
            "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
        )
        relative = template.format(
            episode_chunk=episode_index // chunk_size,
            episode_index=episode_index,
        )
        return safe_child(self.root, relative)

    def episode(self, episode_index: int) -> tuple[pd.DataFrame, dict[str, Any]]:
        metadata = self.episode_metadata.get(episode_index, {})
        path = self.data_path(episode_index, metadata)
        require_regular_file(path)
        if self.version == "v3.0":
            data = (
                self._v3_row_group_rows(path, episode_index, metadata)
                if source_row_group_reads()
                else None
            )
            if data is None:
                data = self._v3_file_rows(path, episode_index)
        else:
            data = read_parquet(path)
        if data.empty:
            raise CurationTransformError(f"Episode {episode_index} has no frames")
        return data.reset_index(drop=True), metadata

    def _v3_file_rows(self, path: Path, episode_index: int) -> pd.DataFrame:
        """The episode's rows from the whole shared data file (the last file
        read is kept)."""
        if self._v3_data_cache is None or self._v3_data_cache[0] != path:
            self._v3_data_cache = (path, read_parquet(path))
        data = self._v3_data_cache[1]
        return data[data["episode_index"] == episode_index].copy()

    def _v3_row_group_rows(
        self, path: Path, episode_index: int, metadata: dict[str, Any]
    ) -> pd.DataFrame | None:
        """The episode's rows from only the row groups of the shared data file
        whose episode_index statistics hold it (a group without statistics is
        read too). None when the file has no integer episode_index column or
        the rows found differ from the episode's recorded length: the caller
        then reads the whole file."""
        known = self._v3_footers.get(path)
        with regular_parquet(path, None if known is None else known[:2]) as (
            parquet,
            identity,
        ):
            if known is None or known[0] != identity:
                known = (identity, parquet.metadata, episode_ranges(parquet.metadata))
                self._v3_footers[path] = known
            if known[2] is None:
                return None
            kept = (
                self._v3_groups[2]
                if self._v3_groups is not None
                and self._v3_groups[:2] == (path, identity)
                else {}
            )
            groups = {
                group: kept[group] if group in kept else parquet.read_row_group(group)
                for group, span in enumerate(known[2])
                if span is None or span[0] <= episode_index <= span[1]
            }
            table = (
                pa.concat_tables(list(groups.values()))
                if groups
                else parquet.schema_arrow.empty_table()
            )
        self._v3_groups = (path, identity, groups)
        table = table.filter(pc.equal(table["episode_index"], episode_index))
        length = _recorded_length(metadata)
        if length is not None and table.num_rows != length:
            return None
        # One episode's rows: converting them on several threads costs more
        # than it saves.
        return arrow_frame(table, use_threads=False)

    def video_source(
        self, episode_index: int, video_key: str, metadata: dict[str, Any]
    ) -> tuple[Path, int]:
        if self.version == "v3.0":
            chunk = int(metadata.get(f"videos/{video_key}/chunk_index", 0))
            file_index = int(metadata.get(f"videos/{video_key}/file_index", 0))
            start = int(
                round(
                    float(metadata.get(f"videos/{video_key}/from_timestamp", 0))
                    * self.fps
                )
            )
            return (
                safe_child(
                    self.root,
                    f"videos/{video_key}/chunk-{chunk:03d}/file-{file_index:03d}.mp4",
                ),
                start,
            )
        chunk_size = int(self.info.get("chunks_size", 1000))
        template = self.info.get(
            "video_path",
            "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4",
        )
        relative = template.format(
            episode_chunk=episode_index // chunk_size,
            episode_index=episode_index,
            video_key=video_key,
        )
        return safe_child(self.root, relative), 0
