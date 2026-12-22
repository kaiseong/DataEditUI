"""Relative scratch checked before any copy and the read-only Trim
preview."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_processing_progress import _register
from test_transforms import _settings, _write_v21
from test_validation_conversion import _write_v3

from datasetui.api import create_router
from datasetui.curation.trim import preview_trim, trim_bounds
from datasetui.curation.writer import write_dataset
from datasetui.database import Database
from datasetui.dataset_io.source import DatasetSource
from datasetui.queueing import RecordingDispatcher
from datasetui.relative.actions import compute_relative_action_profile, scratch_bytes
from datasetui.transform_errors import CurationTransformError

RELATIVE = {"enabled": True, "dimensions": ["joint_0"], "chunk_size": 3}
# Two 10-frame episodes, one action dimension, chunk 3: 2 x 8 chunks x 3 x 8 B.
NEEDED = 2 * 8 * 3 * 8


def _source(root: Path) -> DatasetSource:
    return DatasetSource(root, json.loads((root / "meta/info.json").read_text()))


def test_the_estimate_is_what_the_profile_checks(tmp_path, monkeypatch):
    root = tmp_path / "source"
    _write_v21(root)
    source = _source(root)
    assert scratch_bytes(source.info, [10, 10], RELATIVE) == NEEDED
    assert scratch_bytes(source.info, [10, 2], RELATIVE) == NEEDED // 2
    monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", str(NEEDED - 1))
    episodes = [source.episode(index)[0] for index in (0, 1)]
    with pytest.raises(CurationTransformError, match=f"{NEEDED} > {NEEDED - 1}"):
        compute_relative_action_profile(source.info, episodes, RELATIVE)


def test_job_refuses_before_copying_or_reading_the_source(tmp_path, monkeypatch):
    import datasetui.official.sources as sources

    root = tmp_path / "source"
    _write_v21(root)
    source = _source(root)

    def must_not_run(*args, **kwargs):
        raise AssertionError("the scratch check comes first")

    monkeypatch.setattr(sources, "private_sources", must_not_run)
    monkeypatch.setattr(DatasetSource, "episode", must_not_run)
    # The whole-dataset copy path, then a subset (half the chunks).
    for indices, limit in (([0, 1], NEEDED - 1), ([1], NEEDED // 2 - 1)):
        monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", str(limit))
        with pytest.raises(CurationTransformError, match="scratch limit"):
            write_dataset(
                source=source,
                destination=tmp_path / f"out-{len(indices)}",
                source_indices=indices,
                trim_config={"enabled": False},
                annotations={},
                relative_action=RELATIVE,
            )


@pytest.fixture
def api(tmp_path):
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/source")
    _write_v3(settings.nas_root / "raw/lab/shared")
    database = Database(settings.database_path)
    database.initialize()
    dispatcher = RecordingDispatcher()
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    client = TestClient(app)
    client.dispatcher = dispatcher
    return client, database, settings


def _dataset(database, settings, relative_path: str) -> dict:
    _register(database, settings, relative_path)
    return next(
        item
        for item in database.list_datasets()
        if item["relative_path"] == relative_path
    )


def _run(client, database, dataset, relative, *, trim=None) -> tuple[int, dict]:
    name = f"Scratch {len(database.list_profiles())}"
    profile = client.post("/api/v1/profiles", json={"name": name}).json()
    recipe = client.post(
        f"/api/v1/datasets/{dataset['id']}/recipes",
        json={
            "profile_id": profile["id"],
            "name": name,
            "selection_mode": "all",
            "relative_action": relative,
            **({"trim_config": trim} if trim else {}),
        },
    )
    assert recipe.status_code == 201, recipe.text
    response = client.post(
        f"/api/v1/recipes/{recipe.json()['id']}/runs",
        json={
            "profile_id": profile["id"],
            "output_name": "relative",
            "idempotency_key": f"relative-run-{name}",
        },
    )
    return response.status_code, response.json()


def test_run_is_refused_when_the_profile_cannot_fit(api, monkeypatch):
    client, database, settings = api
    dataset = _dataset(database, settings, "lab/source")
    monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", str(NEEDED - 1))
    status, body = _run(client, database, dataset, RELATIVE)
    assert status == 422
    # The same sizes and labels as the estimate in the UI (formatBytes).
    assert f"임시 공간 {NEEDED} B가 필요해 한도 {NEEDED - 1} B를" in body["detail"]
    assert client.dispatcher.enqueued == []
    # The refusal comes from a dry run: no snapshot is left without a run.
    with database.connect() as connection:
        assert connection.execute(
            "SELECT COUNT(*) FROM curation_recipe_snapshots"
        ).fetchone()[0] == 0
        assert connection.execute(
            "SELECT COUNT(*) FROM curation_annotation_snapshots"
        ).fetchone()[0] == 0


def test_refusal_sizes_read_like_the_ui():
    from datasetui.api.curation import _size

    # formatBytes: 1024-based, one decimal below 100, "GB" labels.
    assert _size(0) == "0 B"
    assert _size(1023) == "1,023 B"
    assert _size(1536) == "1.5 KB"
    assert _size(3 * 1024**3) == "3.0 GB"
    assert _size(150 * 1024**3) == "150 GB"
    assert _size(2048 * 1024**4) == "2,048 TB"


def test_run_starts_when_it_fits_or_lengths_are_known_only_after_trim(
    api, monkeypatch
):
    client, database, settings = api
    dataset = _dataset(database, settings, "lab/source")
    monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", str(NEEDED))
    status, _ = _run(client, database, dataset, RELATIVE)
    assert status == 202
    monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", str(NEEDED - 1))
    status, _ = _run(
        client,
        database,
        dataset,
        RELATIVE,
        trim={"enabled": True, "method": "legacy_motion"},
    )
    assert status in {200, 202}


def test_scratch_inputs_for_the_chunk_estimate(api, monkeypatch):
    client, database, settings = api
    dataset = _dataset(database, settings, "lab/source")
    monkeypatch.setenv("DATASETUI_RELATIVE_MAX_SCRATCH_BYTES", "12345")
    response = client.get(f"/api/v1/datasets/{dataset['id']}/relative-scratch")
    assert response.status_code == 200
    assert response.json() == {
        "limit_bytes": 12345,
        "episode_lengths": {"0": 10, "1": 10},
    }


LEGACY = {
    "enabled": True,
    "method": "legacy_motion",
    "threshold": 0.1,
    "hold_time_s": 0.1,
    "margin_s": 0,
    "dimensions": ["joint_0"],
    "episode_overrides": {"1": {"start_frame": 2, "end_frame": 8}},
}
STATIONARY = {"enabled": True, "method": "stationary", "margin_s": 0}


@pytest.mark.parametrize(
    ("relative_path", "config"),
    [("lab/source", LEGACY), ("lab/shared", STATIONARY)],
)
def test_trim_preview_matches_the_run(api, relative_path, config):
    client, database, settings = api
    dataset = _dataset(database, settings, relative_path)
    response = client.post(
        f"/api/v1/datasets/{dataset['id']}/trim-preview",
        json={"trim_config": config, "episode_indices": [1, 0, 7]},
    )
    assert response.status_code == 200, response.text
    rows = response.json()["episodes"]
    assert [row["episode_index"] for row in rows] == [1, 0, 7]
    assert rows[2]["error"] and rows[2]["start_frame"] is None

    source = _source(settings.nas_root / "raw" / relative_path)
    stored = json.loads(json.dumps(config))
    for row in rows[:2]:
        data, _ = source.episode(row["episode_index"])
        start, end, method = trim_bounds(
            data, source.info, source.fps, stored, row["episode_index"]
        )
        assert (row["start_frame"], row["end_frame"], row["method"]) == (
            start,
            end,
            method,
        )
        assert row["length"] == len(data) and row["error"] is None


def test_trim_preview_reads_only_trim_columns_and_reports_errors(tmp_path, monkeypatch):
    import datasetui.dataset_io.tables as tables

    root = tmp_path / "shared"
    _write_v3(root)
    source = _source(root)
    requested = []
    original = tables.read_parquet

    def recording(path, *, columns=None):
        requested.append(columns)
        return original(path, columns=columns)

    monkeypatch.setattr(tables, "read_parquet", recording)
    rows = preview_trim(
        source,
        {"enabled": True, "method": "stationary", "margin_s": 0, "state_epsilon": 100},
        [0, 1],
    )
    # Both episodes share one data file: it is read once, two columns only.
    assert requested == [["observation.state", "episode_index"]]
    assert all("remove all frames" in row["error"] for row in rows)


@pytest.mark.parametrize(
    ("failure", "message"),
    [
        (OSError(5, "Input/output error"), "could not be read"),
        (KeyError("episode_index"), "Missing field"),
    ],
)
def test_a_read_failure_stays_on_its_preview_row(tmp_path, monkeypatch, failure, message):
    import datasetui.dataset_io.tables as tables

    root = tmp_path / "source"
    _write_v21(root)
    source = _source(root)
    original = tables.read_parquet

    def first_file_fails(path, *, columns=None):
        if "episode_000000" in str(path):
            raise failure
        return original(path, columns=columns)

    monkeypatch.setattr(tables, "read_parquet", first_file_fails)
    rows = preview_trim(source, STATIONARY, [0, 1])
    # A failure on one episode's file does not fail the whole preview.
    assert message in rows[0]["error"] and "start_frame" not in rows[0]
    assert rows[1].get("error") is None and rows[1]["length"] == 10


def test_a_v3_file_without_episode_index_is_a_row_error(tmp_path, monkeypatch):
    import datasetui.dataset_io.tables as tables

    root = tmp_path / "shared"
    _write_v3(root)
    source = _source(root)
    original = tables.read_parquet

    def without_episode_index(path, *, columns=None):
        return original(path, columns=columns).drop(columns=["episode_index"])

    monkeypatch.setattr(tables, "read_parquet", without_episode_index)
    rows = preview_trim(source, STATIONARY, [0, 1])
    assert [row["error"] for row in rows] == ["Data file has no episode_index column"] * 2
