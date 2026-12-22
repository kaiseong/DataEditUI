"""Whole-batch NumPy conversion for exact numeric statistics."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import datasetui.statistics.exact as exact
from datasetui.transform_errors import CurationTransformError

LENGTHS = [9, 14, 5, 11]


def _features() -> dict:
    scalar = {"shape": [1], "names": None}
    return {
        "action": {"dtype": "float32", "shape": [3], "names": ["a", "b", "c"]},
        "observation.state": {"dtype": "float32", "shape": [3], "names": None},
        "observation.effort": {"dtype": "float16", "shape": [2], "names": None},
        "observation.contact": {"dtype": "bool", "shape": [2], "names": None},
        "next.done": {"dtype": "bool", **scalar},
        "observation.code": {"dtype": "uint8", **scalar},
        "timestamp": {"dtype": "float32", **scalar},
        "frame_index": {"dtype": "int64", **scalar},
        "episode_index": {"dtype": "int64", **scalar},
        "index": {"dtype": "int64", **scalar},
        "task_index": {"dtype": "int64", **scalar},
    }


def _table(rows: list[dict]) -> pa.Table:
    return pa.table(
        {
            "action": pa.array(
                [row["action"] for row in rows], type=pa.list_(pa.float32())
            ),
            "observation.state": pa.array(
                [row["state"] for row in rows], type=pa.list_(pa.float32(), 3)
            ),
            "observation.effort": pa.array(
                [row["effort"] for row in rows], type=pa.list_(pa.float16())
            ),
            "observation.contact": pa.array(
                [row["contact"] for row in rows], type=pa.list_(pa.bool_())
            ),
            "next.done": pa.array([row["done"] for row in rows], type=pa.bool_()),
            "observation.code": pa.array(
                [row["code"] for row in rows], type=pa.uint8()
            ),
            "timestamp": pa.array([row["timestamp"] for row in rows], pa.float32()),
            "frame_index": pa.array([row["frame"] for row in rows], pa.int64()),
            "episode_index": pa.array([row["episode"] for row in rows], pa.int64()),
            "index": pa.array([row["index"] for row in rows], pa.int64()),
            "task_index": pa.array([0] * len(rows), pa.int64()),
        }
    )


def _write(root: Path, mutate=None) -> None:
    rng = np.random.default_rng(7)
    rows = []
    for episode, length in enumerate(LENGTHS):
        for frame in range(length):
            rows.append(
                {
                    "action": rng.normal(size=3).astype(np.float32).tolist(),
                    "state": rng.normal(size=3).astype(np.float32).tolist(),
                    "effort": rng.normal(size=2).astype(np.float16).tolist(),
                    "contact": [bool(frame % 2), bool(frame % 3)],
                    "done": frame == length - 1,
                    "code": int(rng.integers(0, 255)),
                    "timestamp": np.float32(frame / 30),
                    "frame": frame,
                    "episode": episode,
                    "index": len(rows),
                }
            )
    if mutate is not None:
        mutate(rows)
    (root / "meta").mkdir(parents=True)
    (root / "data/chunk-000").mkdir(parents=True)
    info = {
        "codebase_version": "v3.0",
        "total_frames": len(rows),
        "total_episodes": len(LENGTHS),
        "features": _features(),
    }
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    split = 20  # the files split episode 1
    pq.write_table(_table(rows[:split]), root / "data/chunk-000/file-000.parquet")
    pq.write_table(_table(rows[split:]), root / "data/chunk-000/file-001.parquet")


def _run(monkeypatch, vectorized: bool, function, *args, **kwargs) -> str:
    monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", "1" if vectorized else "0")
    return json.dumps(function(*args, **kwargs), sort_keys=True)


@pytest.mark.parametrize("batch_rows", [4096, 6])
def test_vectorized_statistics_are_bit_identical(
    tmp_path: Path, monkeypatch, batch_rows: int
) -> None:
    root = tmp_path / "dataset"
    _write(root)
    monkeypatch.setattr(exact, "BATCH_ROWS", batch_rows)
    for function, args, kwargs in (
        (exact.recompute_numeric_statistics, (root,), {}),
        (exact.recompute_numeric_statistics, (root,), {"episode_indices": [3, 1]}),
        (exact.recompute_numeric_statistics_by_episode, (root, [0, 1, 2, 3]), {}),
        (exact.recompute_numeric_statistics_by_episode, (root, [2]), {}),
    ):
        rows = _run(monkeypatch, False, function, *args, **kwargs)
        assert _run(monkeypatch, True, function, *args, **kwargs) == rows


def test_vectorized_path_does_not_fall_back_for_clean_batches(
    tmp_path: Path, monkeypatch
) -> None:
    root = tmp_path / "dataset"
    _write(root)

    def no_rows(*args, **kwargs):
        raise AssertionError("clean batches convert without the row loop")

    monkeypatch.setattr(exact, "_numeric_rows", no_rows)
    monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", "1")
    exact.recompute_numeric_statistics(root)
    exact.recompute_numeric_statistics(root, episode_indices=[1])


def _nan_in_episode_2(rows):
    rows[24]["action"][1] = float("nan")


def _short_list_in_episode_2(rows):
    rows[25]["action"] = rows[25]["action"][:2]


def _null_in_episode_2(rows):
    rows[26]["action"] = None


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (_nan_in_episode_2, "NaN or infinity"),
        (_short_list_in_episode_2, "shape differs"),
        (_null_in_episode_2, "non-numeric"),
    ],
)
def test_invalid_rows_fail_with_the_same_message(
    tmp_path: Path, monkeypatch, mutate, message: str
) -> None:
    root = tmp_path / "dataset"
    _write(root, mutate)
    errors = []
    for vectorized in (False, True):
        monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", "1" if vectorized else "0")
        with pytest.raises(CurationTransformError, match=message) as failure:
            exact.recompute_numeric_statistics(root)
        errors.append(str(failure.value))
    assert errors[0] == errors[1]
    # Unselected rows are never checked.
    for vectorized in (False, True):
        monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", "1" if vectorized else "0")
        exact.recompute_numeric_statistics(root, episode_indices=[0, 1, 3])


def test_invalid_episode_index_fails_with_the_same_message(
    tmp_path: Path, monkeypatch
) -> None:
    root = tmp_path / "dataset"
    _write(root)
    path = root / "data/chunk-000/file-001.parquet"
    table = pq.read_table(path)
    episodes = table.column("episode_index").to_pylist()
    episodes[3] = None
    pq.write_table(
        table.set_column(
            table.schema.get_field_index("episode_index"),
            "episode_index",
            pa.array(episodes, pa.int64()),
        ),
        path,
    )
    errors = []
    for vectorized in (False, True):
        monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", "1" if vectorized else "0")
        with pytest.raises(CurationTransformError) as failure:
            exact.recompute_numeric_statistics_by_episode(root, [0, 1, 2, 3])
        errors.append(str(failure.value))
    assert errors[0] == errors[1] == "episode_index contains an invalid value"
