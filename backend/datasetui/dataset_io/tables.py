"""Parquet I/O, task rows and language-annotation column types."""

from __future__ import annotations

import json
import math
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, BinaryIO

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from datasetui.dataset_io.files import require_regular_file
from datasetui.transform_errors import CurationTransformError


LANGUAGE_PERSISTENT = "language_persistent"


LANGUAGE_EVENTS = "language_events"


def task_rows_from_frame(frame: pd.DataFrame) -> list[dict[str, Any]]:
    """Preserve v3 task text stored either as a column or a string index."""
    rows = frame.to_dict("records")
    description_column = next(
        (name for name in ("task", "name") if name in frame.columns), None
    )
    if description_column is not None:
        return rows
    for row, description in zip(rows, frame.index, strict=True):
        row["task"] = description if isinstance(description, str) else None
    return rows


def language_column_types(
    episodes: list[tuple[pd.DataFrame, dict[str, Any], int, int]],
) -> dict[str, pa.DataType]:
    tool_call_type = pa.struct(
        [
            pa.field("type", pa.string()),
            pa.field(
                "function",
                pa.struct(
                    [
                        pa.field("name", pa.string()),
                        pa.field(
                            "arguments", pa.struct([pa.field("text", pa.string())])
                        ),
                    ]
                ),
            ),
        ]
    )
    common = [
        pa.field("role", pa.string(), nullable=False),
        pa.field("content", pa.string()),
        pa.field("style", pa.string()),
    ]
    persistent_type = pa.list_(
        pa.struct(
            [
                *common,
                pa.field("timestamp", pa.float32(), nullable=False),
                pa.field("camera", pa.string()),
                pa.field("tool_calls", pa.list_(tool_call_type)),
            ]
        )
    )
    event_type = pa.list_(
        pa.struct(
            [
                *common,
                pa.field("camera", pa.string()),
                pa.field("tool_calls", pa.list_(tool_call_type)),
            ]
        )
    )
    present = {
        name
        for data, _, _, _ in episodes
        for name in (LANGUAGE_PERSISTENT, LANGUAGE_EVENTS)
        if name in data.columns
    }
    return {
        name: persistent_type if name == LANGUAGE_PERSISTENT else event_type
        for name in present
    }


def write_parquet(
    data: pd.DataFrame, path: Path, language_types: dict[str, pa.DataType]
) -> None:
    pq.write_table(parquet_table(data, language_types), path)


def parquet_table(
    data: pd.DataFrame, language_types: dict[str, pa.DataType]
) -> pa.Table:
    """``data`` as write_parquet stores it: the source's Arrow column types
    restored and the language columns in their annotation types."""
    language_columns = [name for name in language_types if name in data.columns]
    ordinary = data.drop(columns=language_columns)
    ordinary.attrs = {}
    table = pa.Table.from_pandas(ordinary, preserve_index=False)
    for name, source_type in data.attrs.get("datasetui_arrow_types", {}).items():
        if name not in table.column_names or name in language_columns:
            continue
        column_index = table.schema.get_field_index(name)
        column = table.column(name)
        if column.type != source_type:
            table = table.set_column(
                column_index, name, column.cast(source_type, safe=True)
            )
    for name in language_columns:
        table = table.append_column(
            name, pa.array(data[name].tolist(), type=language_types[name])
        )
    return table


def episode_task_names(data: pd.DataFrame, tasks: list[dict[str, Any]]) -> list[str]:
    by_index = {row["task_index"]: row["task"] for row in tasks}
    if "task_index" not in data.columns:
        return []
    return [by_index[index] for index in sorted(set(data["task_index"].astype(int)))]


@contextmanager
def _regular_stream(path: Path) -> Iterator[tuple[BinaryIO, os.stat_result]]:
    """``path`` open for reading with its status; symlinks and anything but a
    regular file are refused."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except OSError as exc:
        raise CurationTransformError("Dataset file is unavailable") from exc
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            raise CurationTransformError("Dataset contains an unsafe file entry")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            yield stream, metadata
    finally:
        os.close(descriptor)


def arrow_frame(table: pa.Table, *, use_threads: bool = True) -> pd.DataFrame:
    """``table`` as a DataFrame that keeps its Arrow column types for
    parquet_table."""
    frame = table.to_pandas(use_threads=use_threads)
    # LeRobot stores a tool call (speech) as JSON text, DatasetUI as a struct.
    for name in (LANGUAGE_PERSISTENT, LANGUAGE_EVENTS):
        for rows in frame.get(name, ()):
            for row in () if rows is None else rows:
                if isinstance(row, dict) and row.get("tool_calls") is not None:
                    row["tool_calls"] = [
                        json.loads(call) if isinstance(call, str) else call
                        for call in row["tool_calls"]
                    ]
    frame.attrs["datasetui_arrow_types"] = {
        field.name: field.type for field in table.schema
    }
    return frame


def read_parquet(path: Path, *, columns: list[str] | None = None) -> pd.DataFrame:
    """A regular parquet file as a DataFrame; ``columns`` reads only those of
    them the file has."""
    with _regular_stream(path) as (stream, _status):
        if columns is not None:
            present = set(pq.read_schema(stream).names)
            stream.seek(0)
            columns = [name for name in columns if name in present]
        return arrow_frame(pq.read_table(stream, columns=columns))


@contextmanager
def regular_parquet(
    path: Path, known: tuple[tuple[int, ...], pq.FileMetaData] | None = None
) -> Iterator[tuple[pq.ParquetFile, tuple[int, ...]]]:
    """A regular parquet file open for reading parts of it (refused like
    read_parquet), with its identity: device, inode, size and mtime_ns.
    ``known``, the identity and footer of an earlier read, saves reading the
    footer again while the identity is unchanged."""
    with _regular_stream(path) as (stream, status):
        identity = (status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns)
        footer = known[1] if known is not None and known[0] == identity else None
        yield pq.ParquetFile(stream, metadata=footer), identity


def safe_parquet_files(root: Path) -> list[Path]:
    if root.is_symlink() or not root.is_dir():
        raise CurationTransformError("Dataset episode metadata is unavailable")
    files: list[Path] = []
    for current, directories, names in os.walk(root, followlinks=False):
        current_path = Path(current)
        for name in directories:
            if (current_path / name).is_symlink():
                raise CurationTransformError(
                    "Dataset contains an unsafe directory entry"
                )
        for name in names:
            if not name.endswith(".parquet"):
                continue
            path = current_path / name
            require_regular_file(path)
            files.append(path)
    return sorted(files)


def compression_policy(parquet: pq.ParquetFile) -> Any:
    codecs_by_path: dict[str, set[str]] = {}
    for row_group in range(parquet.metadata.num_row_groups):
        metadata = parquet.metadata.row_group(row_group)
        for column in range(metadata.num_columns):
            chunk = metadata.column(column)
            codecs_by_path.setdefault(chunk.path_in_schema, set()).add(
                chunk.compression.lower()
            )
    if not codecs_by_path:
        raise CurationTransformError(
            "Merged output contains no Parquet columns to repair"
        )
    if any(len(codecs) != 1 for codecs in codecs_by_path.values()):
        raise CurationTransformError(
            "Merged output changes Parquet compression between row groups"
        )
    resolved = {
        path: _compression_name(next(iter(codecs)))
        for path, codecs in codecs_by_path.items()
    }
    unique = set(resolved.values())
    if len(unique) == 1:
        return next(iter(unique))
    return resolved


def _compression_name(name: str) -> str | None:
    if name == "uncompressed":
        return None
    return name


def values_equal(left: Any, right: Any) -> bool:
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            values_equal(left_item, right_item)
            for left_item, right_item in zip(left, right, strict=True)
        )
    if isinstance(left, float) and isinstance(right, float):
        return left == right or (math.isnan(left) and math.isnan(right))
    return left == right
