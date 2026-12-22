"""Merges DatasetUI's writer has to make: annotated v3.0 datasets, and
float32 with float64 timestamps when episodes are left out."""

import json
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from test_merge_episode_edits import _payload, _run_merge, _sources
from test_transforms import _settings, _write_v21
from test_trim_source_codec import _source

from datasetui.curation import writer
from datasetui.database import Database
from datasetui.dataset_io.source import DatasetSource
from datasetui.merge import job as merge_job
from datasetui.merge.request import bind_episode_edits
from datasetui.transform_errors import CurationTransformError
from datasetui.validation.run import validate_dataset_root


def _registry(settings):
    database = Database(settings.database_path)
    database.initialize()
    return database, database.create_profile("Merge user")


def _dataset(root: Path) -> DatasetSource:
    return DatasetSource(root, json.loads((root / "meta/info.json").read_text()))


def _atom(content: str | None, *, style=None, says: str | None = None) -> dict:
    call = {"type": "function", "function": {"name": "say", "arguments": {"text": says}}}
    return {
        "role": "assistant",
        "content": content,
        "style": style,
        "timestamp": 0.2,
        "camera": None,
        "tool_calls": None if says is None else [call],
    }


def _annotated(settings, tmp_path: Path, name: str, version: str, atoms) -> Path:
    """``raw/lab/<name>``: two episodes, each with ``atoms``."""
    _source(tmp_path / f"{name}_plain", version)
    root = settings.nas_root / "raw/lab" / name
    writer.write_dataset(
        source=_dataset(tmp_path / f"{name}_plain"),
        destination=root,
        source_indices=[0, 1],
        trim_config={},
        annotations={i: {"task_override": None, "atoms": atoms} for i in (0, 1)},
    )
    return root


def _data_files(root: Path) -> list[pd.DataFrame]:
    return [pd.read_parquet(path) for path in sorted((root / "data").rglob("*.parquet"))]


def _speech_as_json_text(root: Path, change=lambda text: text) -> None:
    """Store the tool calls the way LeRobot does: each as JSON text."""
    call = pa.list_(pa.string())
    for path in (root / "data").rglob("*.parquet"):
        table = pq.read_table(path)
        index = table.schema.get_field_index("language_events")
        event = table.schema.field(index).type.value_type
        fields = [f.with_type(call) if f.name == "tool_calls" else f for f in event]
        rows = [
            [
                {**row, "tool_calls": [change(json.dumps(item)) for item in row["tool_calls"]]}
                for row in frame
            ]
            for frame in table.column(index).to_pylist()
        ]
        column = pa.array(rows, type=pa.list_(pa.struct(fields)))
        pq.write_table(table.set_column(index, "language_events", column), path)


def test_annotated_v30_datasets_do_not_go_through_lerobot(tmp_path, monkeypatch):
    settings = _settings(tmp_path)
    for name, text in (("first", "grasp the cup"), ("second", "place the cup")):
        _annotated(settings, tmp_path, name, "v3.0", [_atom(text, style="subtask")])
    database, profile = _registry(settings)
    records = _sources(settings, database, "lab/first", "lab/second")
    # The CPU worker's engine, for the merge job's choice only: writing
    # tasks.parquet with it on needs LeRobot itself.
    monkeypatch.setattr(merge_job, "enabled", lambda: True)
    monkeypatch.setattr(
        merge_job, "write_official_merge", lambda **_: pytest.fail("LeRobot's merge ran")
    )

    _run_merge(settings, database, profile, _payload(records, name="annotated"))

    output = settings.nas_root / "derived/annotated"
    data = pd.concat(_data_files(output))
    texts = data.groupby("episode_index")["language_persistent"].agg(
        lambda rows: {atom["content"] for row in rows for atom in row}
    )
    assert texts.tolist() == [
        {"grasp the cup"}, {"grasp the cup"}, {"place the cup"}, {"place the cup"}
    ]
    result = validate_dataset_root(output, mode="full")
    assert result["passed"], result["issues"]


def _said(root: Path) -> list[str]:
    return [
        call["function"]["arguments"]["text"]
        for data in _data_files(root)
        for frame in data["language_events"]
        for row in frame
        for call in row["tool_calls"]
    ]


def test_speech_that_lerobot_stored_is_kept(tmp_path):
    settings = _settings(tmp_path)
    _annotated(settings, tmp_path, "first", "v3.0", [_atom(None, says="on my way")])
    picked = _annotated(settings, tmp_path, "second", "v3.0", [_atom(None, says="done")])
    _speech_as_json_text(picked)
    database, profile = _registry(settings)
    records = _sources(settings, database, "lab/first", "lab/second")

    _run_merge(settings, database, profile, _payload(records, name="speech"))

    output = settings.nas_root / "derived/speech"
    assert _said(output) == ["on my way", "on my way", "done", "done"]
    result = validate_dataset_root(output, mode="full")
    assert result["passed"], result["issues"]
    # Curation reads the same rows.
    curated = tmp_path / "curated"
    writer.write_dataset(
        source=_dataset(picked),
        destination=curated,
        source_indices=[1],
        trim_config={},
        annotations={},
    )
    assert _said(curated) == ["done"]


def test_a_tool_call_the_columns_cannot_hold_is_refused(tmp_path):
    settings = _settings(tmp_path)
    for name in ("first", "second"):
        root = _annotated(settings, tmp_path, name, "v3.0", [_atom(None, says="done")])
    _speech_as_json_text(root, lambda text: text.replace('"text": "done"', '"force": 7'))
    database, profile = _registry(settings)
    records = _sources(settings, database, "lab/first", "lab/second")

    with pytest.raises(CurationTransformError, match="annotation payload is invalid"):
        _run_merge(settings, database, profile, _payload(records, name="grasp"))
    assert not (settings.nas_root / "derived/grasp").exists()


@pytest.mark.parametrize("exclude_flagged", [False, True])
def test_episodes_without_a_declared_annotation_column_get_empty_lists(
    tmp_path, exclude_flagged
):
    settings = _settings(tmp_path)
    atoms = [_atom("grasp the cup", style="subtask"), _atom(None, says="done")]
    for name in ("first", "second"):
        root = _annotated(settings, tmp_path, name, "v2.1", atoms)
        path = root / "data/chunk-000/episode_000000.parquet"
        pq.write_table(pq.read_table(path).drop_columns(["language_events"]), path)
        # Aggregating episode statistics needs LeRobot itself.
        (root / "meta/episodes_stats.jsonl").unlink()
    database, profile = _registry(settings)
    records = _sources(settings, database, "lab/first", "lab/second")
    edits = None
    if exclude_flagged:
        # Only the episodes without the column are left.
        for record in records:
            database.update_episode_flags(
                dataset_id=record["id"],
                profile_id=profile["id"],
                expected_revision=0,
                changes=[{"episode_index": 1, "flagged": True}],
            )
        edits = bind_episode_edits(
            database, profile_id=profile["id"], records=records, exclude_flagged=True
        )

    _run_merge(settings, database, profile, _payload(records, edits, name="partial"))

    output = settings.nas_root / "derived/partial"
    events = [sum(map(len, data["language_events"])) for data in _data_files(output)]
    assert events == ([0, 0] if exclude_flagged else [0, 1, 0, 1])
    result = validate_dataset_root(output, mode="full")
    assert result["passed"], result["issues"]


@pytest.mark.parametrize("wide", ["first", "second"])
def test_flag_exclusion_aligns_float32_and_float64_timestamps(tmp_path, wide):
    settings = _settings(tmp_path)
    for name in ("first", "second"):
        _write_v21(settings.nas_root / "raw/lab" / name)
    root = settings.nas_root / "raw/lab" / wide
    info = json.loads((root / "meta/info.json").read_text())
    info["features"]["timestamp"]["dtype"] = "float64"
    (root / "meta/info.json").write_text(json.dumps(info))
    for path in (root / "data").rglob("*.parquet"):
        table = pq.read_table(path)
        index = table.schema.get_field_index("timestamp")
        column = table.column("timestamp").cast(pa.float64())
        pq.write_table(table.set_column(index, "timestamp", column), path)
    database, profile = _registry(settings)
    records = _sources(settings, database, "lab/first", "lab/second")
    database.update_episode_flags(
        dataset_id=records[1]["id"],
        profile_id=profile["id"],
        expected_revision=0,
        changes=[{"episode_index": 0, "flagged": True}],
    )
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=True
    )

    _run_merge(settings, database, profile, _payload(records, edits, name="mixed"))

    output = settings.nas_root / "derived/mixed"
    info = json.loads((output / "meta/info.json").read_text())
    assert (info["total_episodes"], info["features"]["timestamp"]["dtype"]) == (3, "float64")
    kinds = {
        pq.read_schema(path).field("timestamp").type
        for path in (output / "data").rglob("*.parquet")
    }
    assert kinds == {pa.float64()}
    result = validate_dataset_root(output, mode="full")
    assert result["passed"], result["issues"]
