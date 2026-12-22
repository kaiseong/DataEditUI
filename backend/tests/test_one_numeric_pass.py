"""Output statistics read the data once for the dataset's and the episodes'
numeric statistics: DATASETUI_STATS_ONE_NUMERIC_PASS."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from test_episode_statistics import _write_v21_with_videos
from test_validation_conversion import _add_shared_v3_video, _write_v3
from test_vectorized_statistics import LENGTHS, _write

import datasetui.statistics.exact as exact
from datasetui.statistics.output import write_output_statistics
from datasetui.transform_errors import CurationTransformError


def _json(value) -> str:
    return json.dumps(value, sort_keys=True)


@pytest.mark.parametrize("vectorized", ["1", "0"])
@pytest.mark.parametrize("batch_rows", [4096, 6])
@pytest.mark.parametrize("episodes", [[0, 1, 2, 3], [3, 1]])
def test_one_read_equals_the_two_passes_bit_for_bit(
    tmp_path: Path, monkeypatch, vectorized: str, batch_rows: int, episodes
) -> None:
    root = tmp_path / "dataset"
    _write(root)  # two files, the second starting inside episode 1
    monkeypatch.setenv("DATASETUI_STATS_VECTORIZED", vectorized)
    monkeypatch.setattr(exact, "BATCH_ROWS", batch_rows)
    overall, by_episode = exact.recompute_numeric_statistics_with_episodes(
        root, episodes
    )
    # [3, 1]: the rows of episodes 0 and 2 still count for the dataset.
    assert _json(overall) == _json(exact.recompute_numeric_statistics(root))
    assert _json(by_episode) == _json(
        exact.recompute_numeric_statistics_by_episode(root, episodes)
    )
    assert overall["action"]["count"] == [sum(LENGTHS)]


def test_signed_zeros_give_the_same_quantiles(tmp_path: Path) -> None:
    """The dataset's quantiles come from rows ordered by episode, not by file
    as in the dataset pass; order statistics of 0.0 and -0.0 give the same
    bits all the same."""

    def zeros(rows):
        for number, row in enumerate(rows):
            sign = -1.0 if number % 3 else 1.0
            row["action"] = [sign * 0.0, -sign * 0.0, float(number % 2)]

    root = tmp_path / "dataset"
    _write(root, zeros)
    episodes = list(range(len(LENGTHS)))
    overall, by_episode = exact.recompute_numeric_statistics_with_episodes(
        root, episodes
    )
    assert _json(overall) == _json(exact.recompute_numeric_statistics(root))
    assert _json(by_episode) == _json(
        exact.recompute_numeric_statistics_by_episode(root, episodes)
    )


def _files(root: Path) -> dict[str, str]:
    return {
        path.relative_to(root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


def _v3_with_video(root: Path) -> None:
    _write_v3(root)
    _add_shared_v3_video(root)


@pytest.mark.parametrize("write", [_write_v21_with_videos, _v3_with_video])
def test_output_statistics_files_are_identical_either_way(
    tmp_path: Path, monkeypatch, write
) -> None:
    monkeypatch.setattr(exact, "BATCH_ROWS", 3)  # batches cut the episodes
    outputs = {}
    for one_pass in ("1", "0"):
        root = tmp_path / f"pass-{one_pass}"
        write(root)
        monkeypatch.setenv("DATASETUI_STATS_ONE_NUMERIC_PASS", one_pass)
        write_output_statistics(root)
        outputs[one_pass] = _files(root)
    assert outputs["1"] == outputs["0"]
    assert "meta/stats.json" in outputs["1"]


def test_each_numeric_column_is_read_once(tmp_path: Path, monkeypatch) -> None:
    original = exact.open_parquet
    data_reads: list[Path] = []

    def counted(path):
        if "data" in Path(path).parts:
            data_reads.append(Path(path))
        return original(path)

    monkeypatch.setattr(exact, "open_parquet", counted)
    reads = {}
    for one_pass in ("1", "0"):
        root = tmp_path / f"pass-{one_pass}"
        _write_v3(root)
        data_reads.clear()
        monkeypatch.setenv("DATASETUI_STATS_ONE_NUMERIC_PASS", one_pass)
        write_output_statistics(root)
        reads[one_pass] = len(data_reads)
    features = len(json.loads((root / "meta/info.json").read_text())["features"])
    files = len(list((root / "data").rglob("*.parquet")))
    # The episode_index count, then each feature's column once instead of twice.
    assert reads["1"] == files + features * files
    assert reads["0"] == files + 2 * features * files


def test_a_bad_value_fails_with_the_same_message(tmp_path: Path, monkeypatch) -> None:
    errors = []
    for one_pass in ("1", "0"):
        root = tmp_path / f"pass-{one_pass}"
        _write_v3(root)
        path = root / "data/chunk-000/file-000.parquet"
        table = pq.read_table(path)
        actions = table.column("action").to_pylist()
        actions[6] = [float("nan")]
        index = table.schema.get_field_index("action")
        pq.write_table(
            table.set_column(
                index,
                table.schema.field(index),
                pa.array(actions, type=table.schema.field(index).type),
            ),
            path,
        )
        monkeypatch.setenv("DATASETUI_STATS_ONE_NUMERIC_PASS", one_pass)
        with pytest.raises(CurationTransformError, match="NaN or infinity") as failure:
            write_output_statistics(root)
        errors.append(str(failure.value))
    assert errors[0] == errors[1]
