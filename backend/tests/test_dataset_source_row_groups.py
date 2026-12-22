"""v3 episodes are read from the row groups that hold them, not whole files."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import datasetui.dataset_io.source as source_module
from datasetui.dataset_io.source import DatasetSource
from datasetui.dataset_io.tables import read_parquet

LENGTHS = [4, 6, 3, 5, 2]
# Row groups of the data file, as episode lists: one per episode, then two
# episodes sharing a group.
GROUPS = [[0], [1], [2], [3, 4]]


def _rows(episode: int, start: int, episode_type: pa.DataType = pa.int64()) -> pa.Table:
    length = LENGTHS[episode]
    return pa.table(
        {
            "episode_index": pa.array([episode] * length, episode_type),
            "frame_index": pa.array(range(length), pa.int64()),
            "index": pa.array(range(start, start + length), pa.int64()),
            "timestamp": pa.array(np.arange(length) / 10, pa.float32()),
            "action": pa.array(
                [[float(episode), float(frame)] for frame in range(length)],
                pa.list_(pa.float32()),
            ),
        }
    )


def _dataset(
    root: Path, *, statistics: bool = True, episode_type: pa.DataType = pa.int64()
) -> dict:
    info = {"codebase_version": "v3.0", "fps": 10, "features": {}}
    (root / "meta/episodes/chunk-000").mkdir(parents=True)
    (root / "meta/info.json").write_text(json.dumps(info))
    starts = np.concatenate([[0], np.cumsum(LENGTHS)[:-1]])
    pq.write_table(
        pa.table(
            {
                "episode_index": list(range(len(LENGTHS))),
                "length": LENGTHS,
                "data/chunk_index": [0] * len(LENGTHS),
                "data/file_index": [0] * len(LENGTHS),
            }
        ),
        root / "meta/episodes/chunk-000/file-000.parquet",
    )
    data = root / "data/chunk-000/file-000.parquet"
    data.parent.mkdir(parents=True)
    with pq.ParquetWriter(
        data, _rows(0, 0, episode_type).schema, write_statistics=statistics
    ) as writer:
        for episodes in GROUPS:
            writer.write_table(
                pa.concat_tables(
                    [
                        _rows(episode, int(starts[episode]), episode_type)
                        for episode in episodes
                    ]
                ),
                row_group_size=1_000,
            )
    return info


def _whole_file(root: Path, episode: int) -> pd.DataFrame:
    """What episode() must equal: the whole file read, then filtered."""
    data = read_parquet(root / "data/chunk-000/file-000.parquet")
    return data[data["episode_index"] == episode].reset_index(drop=True)


@pytest.fixture
def reads(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    seen: list[int] = []
    read_row_group = pq.ParquetFile.read_row_group

    def recording(self, index, *args, **kwargs):
        seen.append(index)
        return read_row_group(self, index, *args, **kwargs)

    monkeypatch.setattr(pq.ParquetFile, "read_row_group", recording)
    return seen


def test_episodes_match_the_whole_file_read(tmp_path: Path, reads: list[int]) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path))
    for episode in range(len(LENGTHS)):
        data, metadata = source.episode(episode)
        expected = _whole_file(tmp_path, episode)
        pd.testing.assert_frame_equal(data, expected)
        assert data.attrs == expected.attrs
        assert metadata["length"] == LENGTHS[episode]
    # Each row group is read once; episodes 3 and 4 share the last one.
    assert reads == [0, 1, 2, 3]


def test_only_the_groups_holding_the_episode_are_read(
    tmp_path: Path, reads: list[int]
) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path))
    source.episode(4)
    source.episode(1)
    source.episode(3)
    assert reads == [3, 1, 3]


def test_groups_without_statistics_are_all_read(
    tmp_path: Path, reads: list[int]
) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path, statistics=False))
    data, _ = source.episode(2)
    pd.testing.assert_frame_equal(data, _whole_file(tmp_path, 2))
    assert reads == [0, 1, 2, 3]


def test_a_file_without_an_integer_episode_index_is_read_whole(
    tmp_path: Path, reads: list[int]
) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path, episode_type=pa.float64()))
    data, _ = source.episode(3)
    pd.testing.assert_frame_equal(data, _whole_file(tmp_path, 3))
    assert reads == []


def test_a_count_that_disagrees_with_the_episode_reads_the_whole_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path))
    # Statistics that leave out the group holding episode 1.
    monkeypatch.setattr(
        source_module,
        "episode_ranges",
        lambda metadata: [(0, 0), (5, 5), (2, 2), (3, 4)],
    )
    data, _ = source.episode(1)
    pd.testing.assert_frame_equal(data, _whole_file(tmp_path, 1))


def test_switched_off_reads_the_whole_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reads: list[int]
) -> None:
    monkeypatch.setenv("DATASETUI_SOURCE_ROW_GROUP_READS", "0")
    source = DatasetSource(tmp_path, _dataset(tmp_path))
    data, _ = source.episode(3)
    pd.testing.assert_frame_equal(data, _whole_file(tmp_path, 3))
    assert reads == []


def test_a_rewritten_file_is_read_again(tmp_path: Path, reads: list[int]) -> None:
    source = DatasetSource(tmp_path, _dataset(tmp_path))
    source.episode(3)
    path = tmp_path / "data/chunk-000/file-000.parquet"
    table = pq.read_table(path)
    action = pa.array(
        [[value * 10 for value in row] for row in table["action"].to_pylist()],
        pa.list_(pa.float32()),
    )
    pq.write_table(
        table.set_column(table.schema.get_field_index("action"), "action", action),
        path,
    )
    data, _ = source.episode(4)
    assert [list(row) for row in data["action"]] == [[40.0, 0.0], [40.0, 10.0]]
