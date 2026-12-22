"""Train/Eval outputs are built first and published together, with
byte progress for publishing and a plan for the Relative copy."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from test_processing_progress import _capture_progress, _register
from test_transforms import _settings, _write_v21

import datasetui.curation.materialize as materialize
import datasetui.dataset_io.publish as publish
from datasetui.database import Database
from datasetui.job_progress import DATASET_WRITE_STEPS, WeightedProgress
from datasetui.transform_errors import CurationTransformError


def _split_job(tmp_path: Path):
    settings = _settings(tmp_path)
    _write_v21(settings.nas_root / "raw/lab/source")
    database = Database(settings.database_path)
    database.initialize()
    dataset = _register(database, settings, "lab/source")
    profile = database.create_profile("Split publisher")
    recipe = database.create_curation_recipe(
        dataset_id=dataset["id"],
        profile_id=profile["id"],
        name="Split",
        selection_mode="all",
        operation="train_eval_split",
        split_config={"method": "explicit", "eval_episode_indices": [1]},
    )
    snapshot = database.snapshot_curation_recipe(recipe["id"], profile_id=profile["id"])
    payload = {"snapshot_id": snapshot["id"], "output_name": "split"}
    job, _ = database.create_job(
        kind="curation.materialize",
        queue_name="cpu",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="split-publish",
    )
    database.claim_job(job["id"], worker_id="worker", lease_seconds=120)
    return settings, database, payload, job


def _run(settings, database, payload, job):
    return materialize.materialize_curation_recipe(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job["id"],
        worker_id="worker",
    )


def _derived(settings) -> list[str]:
    return sorted(path.name for path in (settings.nas_root / "derived").iterdir())


def test_a_failed_eval_build_publishes_no_train_output(tmp_path, monkeypatch):
    settings, database, payload, job = _split_job(tmp_path)
    original = materialize.write_dataset

    def eval_fails(**kwargs):
        if "_eval--" in kwargs["destination"].name:
            raise CurationTransformError("eval build failed")
        return original(**kwargs)

    monkeypatch.setattr(materialize, "write_dataset", eval_fails)
    with pytest.raises(CurationTransformError, match="eval build failed"):
        _run(settings, database, payload, job)
    assert _derived(settings) == []
    # Nothing was published, so the job never became uncancellable.
    assert database.get_job(job["id"])["cancellation_guarded_at"] is None


def test_a_failed_eval_copy_publishes_no_train_output(tmp_path, monkeypatch):
    settings, database, payload, job = _split_job(tmp_path)
    original = publish.tree_manifest
    checked: list[str] = []

    def eval_copy_differs(root, **kwargs):
        manifest = original(root, **kwargs)
        if root.name.startswith(".incoming-"):
            checked.append(root.name)
            if len(checked) == 2:  # the second output's copy check
                return {**manifest, "tree_sha256": "0" * 64}
        return manifest

    monkeypatch.setattr(publish, "tree_manifest", eval_copy_differs)
    with pytest.raises(CurationTransformError, match="copy verification"):
        _run(settings, database, payload, job)
    assert _derived(settings) == []


@pytest.mark.parametrize("hash_while_copy", [True, False])
def test_split_outputs_are_published_together_with_byte_progress(
    tmp_path, monkeypatch, hash_while_copy
):
    settings, database, payload, job = _split_job(tmp_path)
    settings = replace(settings, publish_hash_while_copy=hash_while_copy)
    events = _capture_progress(database, monkeypatch)
    result = _run(settings, database, payload, job)
    names = [item["name"] for item in result["outputs"]]
    assert _derived(settings) == sorted(names)
    assert [item["role"] for item in result["outputs"]] == ["train", "eval"]

    stages = [event["stage"] for event in events]
    # Both outputs are built and checked before publishing starts.
    assert stages.index("publish") > max(
        index for index, stage in enumerate(stages) if stage == "validate"
    )
    publishing = [
        event
        for event in events
        if event["stage"] == "publish" and event["unit"] == "bytes"
    ]
    staged = sum(
        path.stat().st_size
        for name in names
        for path in (settings.nas_root / "derived" / name).rglob("*")
        if path.is_file()
    )
    # Hashing, copying and checking each count every byte once; hashing
    # while copying leaves two passes.
    passes = 2 if hash_while_copy else 3
    assert {event["total"] for event in publishing} == {passes * staged}
    assert max(event["completed"] for event in publishing) == passes * staged
    assert all(0 <= event["overall"] < 1 for event in publishing)
    assert events[-1]["stage"] == "complete"


def test_relative_copy_plan_weights_the_source_copy():
    outputs = [{"episodes": list(range(200))}]
    copy_plan = materialize._progress_plan(outputs, lambda output: True)
    assert copy_plan[0] == ("preparing", pytest.approx(1 + 30 * 2))
    assert [stage for stage, _ in copy_plan] == [
        "preparing",
        "relative_action_statistics",
        "statistics",
        "visual_statistics",
        "validate",
        "publish",
        "register",
    ]
    seen = []
    progress = WeightedProgress(seen.append, copy_plan, measured_only=True)
    progress({"stage": "preparing", "completed": 50, "total": 100, "unit": "bytes"})
    whole = sum(cost for _, cost in copy_plan)
    assert seen[0]["overall"] == pytest.approx((1 + 60) / 2 / whole)

    split = [{"episodes": [0, 1, 2]}, {"episodes": [3]}]
    plan = materialize._progress_plan(split, lambda output: False)
    publish_cost = dict(DATASET_WRITE_STEPS)["publish"]
    assert [stage for stage, _ in plan].count("publish") == 1
    assert plan[-2] == ("publish", pytest.approx(publish_cost * (3 + 1) / 100))


def test_official_subset_plan_measures_the_source_copy():
    """The official split copies the source first (bytes), then splits without
    progress of its own: the copy moves the bar, the split is unmeasured."""
    outputs = [{"episodes": list(range(50))}]
    plan = materialize._progress_plan(outputs, lambda output: False, official=True)
    assert [stage for stage, _ in plan] == [
        "preparing",
        "write",
        "validate",
        "publish",
        "register",
    ]
    whole = sum(cost for _, cost in plan)
    seen = []
    progress = WeightedProgress(seen.append, plan, measured_only=True)
    progress({"stage": "preparing", "completed": 50, "total": 100, "unit": "bytes"})
    progress({"stage": "preparing", "completed": 100, "total": 100, "unit": "bytes"})
    # The copy is a large share of the work, not the job's 1 % source check.
    assert seen[0]["overall"] == pytest.approx(plan[0][1] / 2 / whole)
    assert seen[1]["overall"] > 0.35
    # The split reports no total: no overall value, so no remaining time is guessed.
    progress({"stage": "write", "completed": 0, "total": 0, "unit": "items"})
    assert "overall" not in seen[2]
    progress({"stage": "validate", "completed": 0, "total": 1, "unit": "items"})
    assert seen[3]["overall"] == pytest.approx((plan[0][1] + plan[1][1]) / whole)

    # Without official outputs the copy fills only the source check's step.
    before = []
    WeightedProgress(
        before.append,
        materialize._progress_plan(outputs, lambda output: False),
        measured_only=True,
    )({"stage": "preparing", "completed": 100, "total": 100, "unit": "bytes"})
    assert before[0]["overall"] < 0.02


def test_each_official_output_plans_a_whole_source_copy():
    """Every official subset output copies the whole source first, so a
    Train/Eval pair plans two copies of the source's size: the Eval copy
    moves the bar as far as the Train copy, not by its share of episodes."""
    outputs = [{"episodes": list(range(180))}, {"episodes": list(range(20))}]
    plan = materialize._progress_plan(
        outputs, lambda output: False, official=True, source_episodes=200
    )
    copies = [cost for stage, cost in plan if stage == "preparing"]
    assert copies == [pytest.approx(1 + 40 * 2), pytest.approx(40 * 2)]
    # The split and publishing still follow each output's episodes.
    assert [cost for stage, cost in plan if stage == "write"] == [
        pytest.approx(45 * 1.8),
        pytest.approx(45 * 0.2),
    ]
    whole = sum(cost for _, cost in plan)
    seen = []
    progress = WeightedProgress(seen.append, plan, measured_only=True)
    for _ in outputs:
        for done in (0, 10):
            progress(
                {"stage": "preparing", "completed": done, "total": 10, "unit": "bytes"}
            )
        progress({"stage": "validate", "completed": 1, "total": 1, "unit": "items"})
    train_copy = seen[1]["overall"] - seen[0]["overall"]
    eval_copy = seen[4]["overall"] - seen[3]["overall"]
    assert eval_copy == pytest.approx(80 / whole)
    assert eval_copy > 0.9 * train_copy
    # Without the source size the Eval copy weighs its own 20 episodes.
    before = materialize._progress_plan(outputs, lambda output: False, official=True)
    assert [cost for stage, cost in before if stage == "preparing"][1] == pytest.approx(8)


def test_the_source_episode_count_comes_from_info():
    assert materialize._episode_total({"total_episodes": 2000}) == 2000
    for value in (None, True, "12", 1.5):
        assert materialize._episode_total({"total_episodes": value}) == 0


def test_official_outputs_sharing_a_copy_plan_it_once():
    """A Train/Eval pair the official split writes from one protected
    copy (DATASETUI_OFFICIAL_SUBSET_SHARED_COPY) plans one copy of the
    source, before the first output; the splits keep their own steps."""
    outputs = [{"episodes": list(range(180))}, {"episodes": list(range(20))}]
    plan = materialize._progress_plan(
        outputs,
        lambda output: False,
        official=True,
        shared_copy=True,
        source_episodes=200,
    )
    assert plan == [
        ("preparing", pytest.approx(1 + 40 * 2)),
        ("write", pytest.approx(45 * 1.8)),
        ("validate", pytest.approx(3 * 1.8)),
        ("write", pytest.approx(45 * 0.2)),
        ("validate", pytest.approx(3 * 0.2)),
        ("publish", pytest.approx(12 * 2)),
        ("register", 1.0),
    ]


def _official_split_job(tmp_path, monkeypatch):
    """A Train/Eval job the plan treats as the pinned official split (the
    v2.1 test source is written by the DatasetUI writer itself)."""
    settings, database, payload, job = _split_job(tmp_path)
    original = materialize.curation_processing
    monkeypatch.setattr(
        materialize,
        "curation_processing",
        lambda *args, **kwargs: {
            **original(*args, **kwargs),
            "official_function": "split_dataset",
        },
    )
    return settings, database, payload, job


def _files(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


@pytest.mark.parametrize("shared", [True, False])
def test_a_train_eval_pair_is_split_from_one_protected_copy(
    tmp_path, monkeypatch, shared
):
    """The official split of a Train/Eval pair works on one protected
    copy of the source, made once; off, each output copies the source."""
    monkeypatch.setenv("DATASETUI_OFFICIAL_SUBSET_SHARED_COPY", "1" if shared else "0")
    settings, database, payload, job = _official_split_job(tmp_path, monkeypatch)
    events = _capture_progress(database, monkeypatch)
    source = settings.nas_root / "raw/lab/source"
    original = materialize.write_dataset
    copies: list[Path | None] = []

    def recording(**kwargs):
        copy = kwargs.pop("official_source_copy")
        copies.append(copy)
        if copy is not None:
            # A private copy of the source's bytes, outside the source.
            assert not copy.resolve().is_relative_to(source.resolve())
            assert _files(copy) == _files(source)
        return original(**kwargs)

    monkeypatch.setattr(materialize, "write_dataset", recording)
    result = _run(settings, database, payload, job)

    assert [item["role"] for item in result["outputs"]] == ["train", "eval"]
    assert len(_derived(settings)) == 2
    copying = [
        event
        for event in events
        if event["stage"] == "preparing" and event["unit"] == "bytes"
    ]
    if shared:
        assert copies[0] is not None and copies == [copies[0], copies[0]]
        # Removed with the job's staging folder.
        assert not copies[0].exists()
        source_bytes = sum(len(value) for value in _files(source).values())
        assert copying and {event["total"] for event in copying} == {source_bytes}
        assert all(
            event["current_item"].startswith("Train·Eval 공용 · ") for event in copying
        )
    else:
        assert copies == [None, None] and not copying


def test_a_source_change_while_the_pair_is_built_publishes_nothing(
    tmp_path, monkeypatch
):
    """The shared copy's source is checked unchanged until both outputs are
    built: a change while Eval is built refuses both."""
    settings, database, payload, job = _official_split_job(tmp_path, monkeypatch)
    source = settings.nas_root / "raw/lab/source"
    original = materialize.write_dataset

    def changing(**kwargs):
        assert kwargs.pop("official_source_copy") is not None
        if "_eval--" in kwargs["destination"].name:
            (source / "notes.txt").write_text("added while Eval was built")
        return original(**kwargs)

    monkeypatch.setattr(materialize, "write_dataset", changing)
    with pytest.raises(
        CurationTransformError, match="Original source changed during processing"
    ):
        _run(settings, database, payload, job)
    assert _derived(settings) == []
