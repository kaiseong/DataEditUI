"""Merges apply task overrides (and, on request, leave flagged
episodes out); requests that cannot succeed are refused before queueing."""

from __future__ import annotations

import json
import sys
import types
from dataclasses import replace
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_transforms import _settings, _write_v21

from datasetui.api import create_router
from datasetui.database import Database
from datasetui.datasets import inspect_dataset
from datasetui.jobs import _validate_merge_payload
from datasetui.merge.job import merge_datasets
from datasetui.merge.request import bind_episode_edits
from datasetui.queueing import RecordingDispatcher
from datasetui.transform_errors import CurationTransformError, MergeEditsChangedError


def _sources(settings, database: Database, *paths: str) -> list[dict]:
    candidates = [
        inspect_dataset(
            area_root=settings.nas_root / "raw", storage_area="raw", relative_path=path
        ).as_record()
        for path in paths
    ]
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw", records=candidates, scan_generation=generation
    )
    by_path = {item["relative_path"]: item for item in database.list_datasets()}
    return [by_path[path] for path in paths]


def _edited_sources(tmp_path: Path):
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/first")
    _write_v21(settings.nas_root / "raw/lab/second")
    database = Database(settings.database_path)
    database.initialize()
    records = _sources(settings, database, "lab/first", "lab/second")
    profile = database.create_profile("Merge editor")
    database.replace_episode_annotations(
        dataset_id=records[0]["id"],
        profile_id=profile["id"],
        episode_index=1,
        expected_revision=0,
        task_override="place the cup",
        atoms=[],
    )
    database.update_episode_flags(
        dataset_id=records[1]["id"],
        profile_id=profile["id"],
        expected_revision=0,
        changes=[{"episode_index": 0, "flagged": True}],
    )
    return settings, database, records, profile


def _run_merge(settings, database, profile, payload, key="merge-edits"):
    job, _ = database.create_job(
        kind="datasets.merge",
        queue_name="cpu",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key=key,
    )
    database.claim_job(job["id"], worker_id="merge-worker", lease_seconds=120)
    return merge_datasets(
        database=database,
        settings=settings,
        payload=_validate_merge_payload(payload),
        job_id=job["id"],
        worker_id="merge-worker",
    )


def _payload(records, edits=None, name="merged-edits"):
    payload = {
        "sources": [
            {"id": item["id"], "fingerprint": item["fingerprint"]} for item in records
        ],
        "output_name": name,
        "robot_type": "rby1",
    }
    if edits is not None:
        payload["episode_edits"] = edits
    return payload


def test_merge_applies_task_overrides_and_excludes_flagged_on_request(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=True
    )

    result = _run_merge(settings, database, profile, _payload(records, edits))

    output = settings.nas_root / "derived/merged-edits"
    info = json.loads((output / "meta/info.json").read_text(encoding="utf-8"))
    tasks = [
        json.loads(line)
        for line in (output / "meta/tasks.jsonl").read_text().splitlines()
    ]
    episodes = [
        json.loads(line)
        for line in (output / "meta/episodes.jsonl").read_text().splitlines()
    ]
    assert info["total_episodes"] == 3
    assert {task["task"] for task in tasks} == {"pick", "place the cup"}
    assert [episode["tasks"] for episode in episodes] == [
        ["pick"],
        ["place the cup"],
        ["pick"],
    ]
    second = pd.read_parquet(output / "data/chunk-000/episode_000001.parquet")
    by_text = {task["task"]: task["task_index"] for task in tasks}
    assert set(second["task_index"]) == {by_text["place the cup"]}
    lineage = result["output"]["lineage"]
    assert [
        (item["source_dataset_id"], item["source_episode_index"]) for item in lineage
    ] == [
        (records[0]["id"], 0),
        (records[0]["id"], 1),
        (records[1]["id"], 1),
    ]
    assert [item["task_overridden"] for item in lineage] == [False, True, False]
    assert result["episode_edits"] == {
        "exclude_flagged": True,
        "task_overridden_episodes": 1,
        "excluded_flagged_episodes": 1,
    }


def test_overrides_apply_by_default_and_flags_stay_without_the_option(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=False
    )
    assert edits is not None and edits["exclude_flagged"] is False

    result = _run_merge(settings, database, profile, _payload(records, edits))

    assert result["output"]["episodes"] == 4
    assert result["episode_edits"]["task_overridden_episodes"] == 1
    assert result["episode_edits"]["excluded_flagged_episodes"] == 0


def test_merge_without_edits_keeps_the_old_payload_shape(tmp_path):
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/first")
    _write_v21(settings.nas_root / "raw/lab/second")
    database = Database(settings.database_path)
    database.initialize()
    records = _sources(settings, database, "lab/first", "lab/second")
    profile = database.create_profile("Plain merge")
    assert (
        bind_episode_edits(
            database, profile_id=profile["id"], records=records, exclude_flagged=False
        )
        is None
    )


def test_edits_changed_after_the_request_refuse_the_job(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=False
    )
    database.replace_episode_annotations(
        dataset_id=records[0]["id"],
        profile_id=profile["id"],
        episode_index=1,
        expected_revision=1,
        task_override="another task",
        atoms=[],
    )
    # Its own error code: the screen says to request the merge again.
    with pytest.raises(MergeEditsChangedError, match="changed after the merge"):
        _run_merge(settings, database, profile, _payload(records, edits))
    assert not (settings.nas_root / "derived/merged-edits").exists()


def test_switch_off_binds_no_task_overrides_but_flags_still_apply(tmp_path):
    """DATASETUI_MERGE_APPLY_TASK_OVERRIDES=0: merges keep the sources' tasks;
    leaving flagged episodes out still works."""
    settings, database, records, profile = _edited_sources(tmp_path)
    assert (
        bind_episode_edits(
            database,
            profile_id=profile["id"],
            records=records,
            exclude_flagged=False,
            apply_task_overrides=False,
        )
        is None
    )
    edits = bind_episode_edits(
        database,
        profile_id=profile["id"],
        records=records,
        exclude_flagged=True,
        apply_task_overrides=False,
    )
    assert edits is not None and edits["apply_task_overrides"] is False
    assert [item["task_overrides_sha256"] for item in edits["sources"]] == [None, None]
    payload = _payload(records, edits)
    assert _validate_merge_payload(payload)["episode_edits"] == edits

    result = _run_merge(settings, database, profile, payload)

    output = settings.nas_root / "derived/merged-edits"
    episodes = [
        json.loads(line)
        for line in (output / "meta/episodes.jsonl").read_text().splitlines()
    ]
    assert [episode["tasks"] for episode in episodes] == [["pick"]] * 3
    assert result["episode_edits"]["task_overridden_episodes"] == 0
    assert result["episode_edits"]["excluded_flagged_episodes"] == 1


def test_switch_payload_accepts_only_false_without_override_digests(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    bound = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=True
    )
    assert bound is not None and "apply_task_overrides" not in bound
    for edits in (
        {**bound, "apply_task_overrides": True},
        # Off never comes with an override digest.
        {**bound, "apply_task_overrides": False},
    ):
        with pytest.raises(ValueError):
            _validate_merge_payload(_payload(records, edits))


def _episode_stats_line(episode: int) -> str:
    """LeRobot v2.1 statistics of one _write_v21 episode."""

    def stat(values) -> dict:
        array = np.asarray(list(values), dtype=np.float64)
        return {
            "min": [float(array.min())],
            "max": [float(array.max())],
            "mean": [float(array.mean())],
            "std": [float(array.std())],
            "count": [len(array)],
        }

    values = [0, 0, 0, 1, 2, 3, 3, 3, 3, 3]
    stats = {
        "action": stat(values),
        "observation.state": stat(values),
        "timestamp": stat(np.arange(10) / 10),
        "frame_index": stat(range(10)),
        "episode_index": stat([episode] * 10),
        "index": stat(range(episode * 10, episode * 10 + 10)),
        "task_index": stat([0] * 10),
    }
    return json.dumps({"episode_index": episode, "stats": stats})


def test_v21_override_merge_reuses_episode_statistics_with_output_tasks(
    tmp_path, monkeypatch
):
    """A Task override does not force a full statistics recompute on a v2.x
    merge: source episode statistics are aggregated, with task_index
    statistics taken from the output data (the overridden episode carries
    its new task's index)."""
    from datasetui.merge import writer as merge_writer
    from datasetui.official import operations as official_operations

    settings = _settings(tmp_path)
    for name in ("first", "second"):
        root = settings.nas_root / f"raw/lab/{name}"
        _write_v21(root)
        (root / "meta/episodes_stats.jsonl").write_text(
            "".join(_episode_stats_line(index) + "\n" for index in range(2)),
            encoding="utf-8",
        )
    database = Database(settings.database_path)
    database.initialize()
    records = _sources(settings, database, "lab/first", "lab/second")
    profile = database.create_profile("Statistics editor")
    database.replace_episode_annotations(
        dataset_id=records[0]["id"],
        profile_id=profile["id"],
        episode_index=1,
        expected_revision=0,
        task_override="place the cup",
        atoms=[],
    )
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=False
    )
    aggregated: list[dict] = []

    def aggregate_stats(stats_list):
        aggregated.extend(stats_list)
        return {
            feature: {
                name: np.max([stats[feature][name] for stats in stats_list], axis=0)
                for name in ("min", "max")
            }
            for feature in stats_list[0]
        }

    def write_stats(stats, destination):
        (destination / "meta/stats.json").write_text(
            json.dumps(
                {
                    feature: {name: value.tolist() for name, value in values.items()}
                    for feature, values in stats.items()
                }
            ),
            encoding="utf-8",
        )

    # The pinned LeRobot runtime is not installed here; its two calls are
    # stand-ins, the statistics handed to them are DatasetUI's own.
    compute_stats = types.ModuleType("lerobot.datasets.compute_stats")
    compute_stats.aggregate_stats = aggregate_stats
    io_utils = types.ModuleType("lerobot.datasets.io_utils")
    io_utils.write_stats = write_stats
    for name, module in {
        "lerobot": types.ModuleType("lerobot"),
        "lerobot.datasets": types.ModuleType("lerobot.datasets"),
        "lerobot.datasets.compute_stats": compute_stats,
        "lerobot.datasets.io_utils": io_utils,
    }.items():
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(official_operations, "require_runtime", lambda: None)
    monkeypatch.setattr(
        merge_writer,
        "write_stats",
        lambda *args, **kwargs: pytest.fail("must not fully recompute statistics"),
    )

    result = _run_merge(settings, database, profile, _payload(records, edits))

    assert result["statistics"]["source"] == "legacy-episode-statistics"
    output = settings.nas_root / "derived/merged-edits"
    tasks = [
        json.loads(line)
        for line in (output / "meta/tasks.jsonl").read_text().splitlines()
    ]
    by_text = {task["task"]: task["task_index"] for task in tasks}
    assert by_text["place the cup"] != 0
    assert [stats["task_index"]["min"].tolist() for stats in aggregated] == [
        [by_text["pick"]],
        [by_text["place the cup"]],
        [by_text["pick"]],
        [by_text["pick"]],
    ]
    assert [stats["index"]["min"].tolist() for stats in aggregated] == [
        [0],
        [10],
        [20],
        [30],
    ]
    # Every other statistic is the source episode's own.
    assert aggregated[1]["action"]["max"].tolist() == [3.0]
    assert result["episode_edits"]["task_overridden_episodes"] == 1


def test_old_and_malformed_edit_payloads(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    old = _payload(records)
    assert _validate_merge_payload(old) == old
    with pytest.raises(ValueError):
        _validate_merge_payload(
            _payload(
                records,
                {"exclude_flagged": True, "sources": [{"task_overrides_sha256": None}]},
            )
        )


def _write_v3(root: Path) -> None:
    """Two four-frame episodes in the official v3 layout, no videos."""
    (root / "meta/episodes/chunk-000").mkdir(parents=True)
    (root / "data/chunk-000").mkdir(parents=True)
    info = {
        "codebase_version": "v3.0",
        "robot_type": "rby1",
        "total_episodes": 2,
        "total_frames": 8,
        "total_tasks": 1,
        "chunks_size": 1000,
        "fps": 10,
        "splits": {"train": "0:2"},
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "features": {
            "action": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
            "observation.state": {
                "dtype": "float32",
                "shape": [2],
                "names": ["j0", "j1"],
            },
            "timestamp": {"dtype": "float32", "shape": [1], "names": None},
            "frame_index": {"dtype": "int64", "shape": [1], "names": None},
            "episode_index": {"dtype": "int64", "shape": [1], "names": None},
            "index": {"dtype": "int64", "shape": [1], "names": None},
            "task_index": {"dtype": "int64", "shape": [1], "names": None},
        },
    }
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    pd.DataFrame([{"task_index": 0, "task": "pick"}]).set_index("task").to_parquet(
        root / "meta/tasks.parquet"
    )
    pd.DataFrame(
        [
            {
                "episode_index": index,
                "tasks": ["pick"],
                "length": 4,
                "data/chunk_index": 0,
                "data/file_index": 0,
                "meta/episodes/chunk_index": 0,
                "meta/episodes/file_index": 0,
                "dataset_from_index": index * 4,
                "dataset_to_index": index * 4 + 4,
            }
            for index in range(2)
        ]
    ).to_parquet(root / "meta/episodes/chunk-000/file-000.parquet")
    pd.DataFrame(
        {
            "action": [np.asarray([v, -v], dtype=np.float32) for v in range(8)],
            "observation.state": [
                np.asarray([v, -v], dtype=np.float32) for v in range(8)
            ],
            "timestamp": np.asarray([0, 0.1, 0.2, 0.3] * 2, dtype=np.float32),
            "frame_index": [0, 1, 2, 3] * 2,
            "episode_index": [0] * 4 + [1] * 4,
            "index": range(8),
            "task_index": 0,
        }
    ).to_parquet(root / "data/chunk-000/file-000.parquet", index=False)


def test_v3_edited_merge_rewrites_tasks_and_episode_offsets(tmp_path):
    settings = _settings(tmp_path)
    _write_v3(settings.nas_root / "raw/lab/first")
    _write_v3(settings.nas_root / "raw/lab/second")
    database = Database(settings.database_path)
    database.initialize()
    records = _sources(settings, database, "lab/first", "lab/second")
    profile = database.create_profile("V3 editor")
    database.replace_episode_annotations(
        dataset_id=records[0]["id"],
        profile_id=profile["id"],
        episode_index=1,
        expected_revision=0,
        task_override="place the cup",
        atoms=[],
    )
    database.update_episode_flags(
        dataset_id=records[1]["id"],
        profile_id=profile["id"],
        expected_revision=0,
        changes=[{"episode_index": 0, "flagged": True}],
    )
    edits = bind_episode_edits(
        database, profile_id=profile["id"], records=records, exclude_flagged=True
    )

    result = _run_merge(
        settings, database, profile, _payload(records, edits, name="merged-v3")
    )

    output = settings.nas_root / "derived/merged-v3"
    tasks = pd.read_parquet(output / "meta/tasks.parquet").reset_index()
    by_index = dict(zip(tasks["task_index"], tasks["task"], strict=True))
    episodes = pd.read_parquet(output / "meta/episodes/chunk-000/file-000.parquet")
    assert [list(item) for item in episodes["tasks"]] == [
        ["pick"],
        ["place the cup"],
        ["pick"],
    ]
    assert list(episodes["dataset_from_index"]) == [0, 4, 8]
    data = pd.concat(
        pd.read_parquet(path) for path in sorted((output / "data").rglob("*.parquet"))
    )
    assert [by_index[value] for value in data["task_index"][::4]] == [
        "pick",
        "place the cup",
        "pick",
    ]
    assert list(data["index"]) == list(range(12))
    assert result["episode_edits"]["excluded_flagged_episodes"] == 1


def _client(settings, database):
    app = FastAPI()
    app.include_router(
        create_router(database, RecordingDispatcher(), settings=settings)
    )
    return TestClient(app)


def test_merge_preview_shows_edits_problems_and_common_robot_type(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    (settings.nas_root / "derived/taken").mkdir()
    client = _client(settings, database)

    response = client.post(
        "/api/v1/datasets/merge/preview",
        json={
            "profile_id": profile["id"],
            "dataset_ids": [item["id"] for item in records],
            "output_name": "taken",
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["robot_type"] == "rby1"
    assert [
        (item["task_overrides"], item["override_tasks"], item["flagged"])
        for item in body["sources"]
    ] == [(1, ["place the cup"], 0), (0, [], 1)]
    assert len(body["problems"]) == 1 and "taken" in body["problems"][0]
    assert body["task_overrides_applied"] is True


def test_switch_off_preview_and_request_say_overrides_are_not_applied(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    client = _client(replace(settings, merge_apply_task_overrides=False), database)
    ids = [item["id"] for item in records]

    preview = client.post(
        "/api/v1/datasets/merge/preview",
        json={"profile_id": profile["id"], "dataset_ids": ids},
    )
    assert preview.status_code == 200
    assert preview.json()["task_overrides_applied"] is False
    # The screen still shows the override it will not apply.
    assert preview.json()["sources"][0]["task_overrides"] == 1

    request = {
        "profile_id": profile["id"],
        "dataset_ids": ids,
        "output_name": "merged-plain",
        "robot_type": "rby1",
        "idempotency_key": "merge-plain",
    }
    plain = client.post("/api/v1/datasets/merge", json=request)
    assert plain.status_code == 202
    assert "episode_edits" not in plain.json()["payload"]
    flagged = client.post(
        "/api/v1/datasets/merge",
        json={
            **request,
            "output_name": "merged-flags",
            "idempotency_key": "merge-flags",
            "exclude_flagged": True,
        },
    )
    assert flagged.status_code == 202
    edits = flagged.json()["payload"]["episode_edits"]
    assert edits["apply_task_overrides"] is False
    assert edits["exclude_flagged"] is True


def test_merge_request_refuses_known_failures_but_replays_its_job(tmp_path):
    settings, database, records, profile = _edited_sources(tmp_path)
    client = _client(settings, database)
    request = {
        "profile_id": profile["id"],
        "dataset_ids": [item["id"] for item in records],
        "output_name": "merged-request",
        "robot_type": "rby1",
        "idempotency_key": "merge-request",
    }

    created = client.post("/api/v1/datasets/merge", json=request)
    assert created.status_code == 202
    job = created.json()
    assert job["payload"]["episode_edits"]["exclude_flagged"] is False

    # The output now exists: a new request is refused, the same one replays.
    (settings.nas_root / "derived/merged-request").mkdir()
    replay = client.post("/api/v1/datasets/merge", json=request)
    assert replay.status_code == 200
    assert replay.json()["id"] == job["id"]
    refused = client.post(
        "/api/v1/datasets/merge", json={**request, "idempotency_key": "other"}
    )
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "merge_incompatible"
    assert "merged-request" in refused.json()["detail"]["message"]
    toggled = client.post(
        "/api/v1/datasets/merge", json={**request, "exclude_flagged": True}
    )
    assert toggled.status_code == 409

    info_path = settings.nas_root / "raw/lab/second/meta/info.json"
    info = json.loads(info_path.read_text(encoding="utf-8"))
    info["fps"] = 30
    info_path.write_text(json.dumps(info), encoding="utf-8")
    incompatible = client.post(
        "/api/v1/datasets/merge",
        json={**request, "output_name": "fresh", "idempotency_key": "fps"},
    )
    assert incompatible.status_code == 409
    assert "FPS" in incompatible.json()["detail"]["message"]
