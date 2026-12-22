"""Annotations in only some episodes still make a dataset that passes its checks."""

import json

import pandas as pd
import pytest

from test_trim_source_codec import _source

from datasetui.curation import writer
from datasetui.dataset_io.source import DatasetSource
from datasetui.validation.run import validate_dataset_root


def _atom(style, content):
    return {
        "role": "user" if style == "interjection" else "assistant",
        "content": content,
        "style": style,
        "timestamp": 0.2,
        "camera": None,
        "tool_calls": None,
    }


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_every_episode_gets_the_annotation_columns_info_declares(
    tmp_path, monkeypatch, version
):
    monkeypatch.delenv("DATASETUI_PROCESSOR_ENGINE", raising=False)
    root = tmp_path / "source"
    _source(root, version)
    source = DatasetSource(root, json.loads((root / "meta/info.json").read_text()))
    destination = tmp_path / "annotated"
    writer.write_dataset(
        source=source,
        destination=destination,
        source_indices=[0, 1],
        trim_config={},
        annotations={
            0: {"task_override": None, "atoms": [_atom("subtask", "grasp the cup")]},
            1: {
                "task_override": None,
                "atoms": [
                    _atom("subtask", "place the cup"),
                    _atom("interjection", "move more slowly"),
                ],
            },
        },
        legacy_statistics=False,
    )

    names = {"language_persistent", "language_events"}
    info = json.loads((destination / "meta/info.json").read_text())
    assert names <= set(info["features"])
    data = pd.concat(
        pd.read_parquet(path) for path in sorted((destination / "data").rglob("*.parquet"))
    )
    for path in (destination / "data").rglob("*.parquet"):
        assert names <= set(pd.read_parquet(path).columns), path.name
    first = data[data["episode_index"] == 0]
    assert [len(rows) for rows in first["language_events"]] == [0] * 10
    assert sum(len(rows) for rows in data["language_events"]) == 1
    result = validate_dataset_root(destination, mode="full")
    assert result["passed"], result["issues"]


def test_an_episode_without_any_annotation_gets_empty_lists(tmp_path, monkeypatch):
    monkeypatch.delenv("DATASETUI_PROCESSOR_ENGINE", raising=False)
    root = tmp_path / "source"
    _source(root, "v3.0")
    source = DatasetSource(root, json.loads((root / "meta/info.json").read_text()))
    destination = tmp_path / "annotated"
    writer.write_dataset(
        source=source,
        destination=destination,
        source_indices=[0, 1],
        trim_config={},
        annotations={
            1: {"task_override": None, "atoms": [_atom("subtask", "place the cup")]}
        },
    )
    # Equal columns: both episodes fit in one file.
    (path,) = (destination / "data").rglob("*.parquet")
    data = pd.read_parquet(path)
    counts = data.groupby("episode_index")["language_persistent"].agg(
        lambda rows: sum(len(row) for row in rows)
    )
    assert counts.tolist() == [0, 10]
    result = validate_dataset_root(destination, mode="full")
    assert result["passed"], result["issues"]
