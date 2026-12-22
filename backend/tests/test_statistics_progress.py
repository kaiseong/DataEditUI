"""Output statistics report their passes as their own stages, so the
whole-job bar keeps rising through them."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

import datasetui.curation.materialize as materialize
from test_episode_statistics import _write_v21_with_videos
from test_relative_artifacts import _fake_profile

from datasetui.curation.writer import write_dataset
from datasetui.dataset_io.source import DatasetSource
from datasetui.job_progress import DATASET_WRITE_STEPS, WeightedProgress
from datasetui.statistics.visual import (
    recompute_visual_statistics,
    recompute_visual_statistics_with_episodes,
)

STATISTICS_STAGES = ("statistics", "visual_statistics", "episode_statistics")


def _two_camera_dataset(root: Path, episodes: int = 3, frames: int = 40) -> Path:
    """A v2.1 dataset with a front and a wrist camera."""
    _write_v21_with_videos(root, episodes=episodes, frames=frames)
    info = json.loads((root / "meta/info.json").read_text())
    front = "observation.images.front"
    wrist = "observation.images.wrist"
    info["features"][wrist] = info["features"][front]
    (root / "meta/info.json").write_text(json.dumps(info), encoding="utf-8")
    shutil.copytree(root / f"videos/chunk-000/{front}", root / f"videos/chunk-000/{wrist}")
    return root


def _source(root: Path) -> DatasetSource:
    return DatasetSource(root, json.loads((root / "meta/info.json").read_text()))


@pytest.fixture(autouse=True)
def _one_decoder(monkeypatch):
    # One file at a time: a progress event for every sampled frame.
    monkeypatch.setenv("DATASETUI_STATS_DECODE_WORKERS", "1")


@pytest.mark.parametrize("with_episodes", [False, True])
def test_the_rgb_pass_counts_every_camera_toward_one_total(
    tmp_path: Path, with_episodes: bool
) -> None:
    root = _two_camera_dataset(tmp_path / "source")
    events: list[dict] = []
    if with_episodes:
        recompute_visual_statistics_with_episodes(root, on_progress=events.append)
    else:
        recompute_visual_statistics(root, on_progress=events.append)
    # 3 episodes x 40 frames, every frame sampled, for each of 2 cameras.
    assert {event["stage"] for event in events} == {"visual_statistics"}
    assert {event["total"] for event in events} == {2 * 3 * 40}
    completed = [event["completed"] for event in events]
    assert completed == sorted(completed) and completed[-1] == 2 * 3 * 40
    cameras = [event["current_item"].split(" · ")[0] for event in events]
    assert cameras.index("observation.images.wrist") > 0


def _stage_overall(seen: list[dict], stage: str) -> list[float]:
    return [event["overall"] for event in seen if event["stage"] == stage]


def test_the_relative_copy_bar_rises_through_both_statistics_passes(
    tmp_path: Path, monkeypatch
) -> None:
    import datasetui.relative.actions as relative_actions

    monkeypatch.setattr(
        relative_actions, "compute_relative_action_profile", _fake_profile
    )
    source = _source(_two_camera_dataset(tmp_path / "source"))
    plan = materialize._progress_plan(
        [{"episodes": [0, 1, 2]}], lambda output: True, relative=True
    )
    seen: list[dict] = []
    write_dataset(
        source=source,
        destination=tmp_path / "relative",
        source_indices=[0, 1, 2],
        trim_config={"enabled": False},
        annotations={},
        relative_action={"enabled": True, "dimensions": ["a0"], "chunk_size": 3},
        on_progress=WeightedProgress(seen.append, plan, measured_only=True),
    )
    numeric = _stage_overall(seen, "statistics")
    rgb = _stage_overall(seen, "visual_statistics")
    assert numeric[-1] > numeric[0]
    # The RGB pass has a step of its own, after the numeric one.
    assert rgb[-1] > rgb[0] >= numeric[-1]
    overall = [event["overall"] for event in seen if "overall" in event]
    assert overall == sorted(overall) and overall[-1] < 1


def test_a_written_output_bar_rises_through_every_statistics_pass(
    tmp_path: Path,
) -> None:
    source = _source(_two_camera_dataset(tmp_path / "source"))
    plan = materialize._progress_plan([{"episodes": [0, 2]}], lambda output: False)
    seen: list[dict] = []
    write_dataset(
        source=source,
        destination=tmp_path / "subset",
        source_indices=[0, 2],
        trim_config={"enabled": False},
        annotations={},
        legacy_statistics=False,
        on_progress=WeightedProgress(seen.append, plan, measured_only=True),
    )
    # The writer reports its stages in the plan's order...
    reported = list(dict.fromkeys(event["stage"] for event in seen))
    planned = [stage for stage, _ in DATASET_WRITE_STEPS]
    assert reported == [stage for stage in planned if stage in reported]
    assert set(STATISTICS_STAGES) <= set(reported)
    # ...so every statistics pass moves the bar instead of holding it.
    for stage in STATISTICS_STAGES:
        values = _stage_overall(seen, stage)
        assert values[-1] > values[0], stage
    overall = [event["overall"] for event in seen if "overall" in event]
    assert overall == sorted(overall) and overall[-1] < 1


def test_a_relative_profile_on_a_written_output_has_its_own_step() -> None:
    outputs = [{"episodes": list(range(50))}]
    stages = [
        stage for stage, _ in materialize._progress_plan(
            outputs, lambda output: False, relative=True
        )
    ]
    assert stages[:4] == ["preparing", "read", "relative_action_statistics", "write"]
    plain = [
        stage for stage, _ in materialize._progress_plan(outputs, lambda output: False)
    ]
    assert "relative_action_statistics" not in plain
