"""Curation job: turn a recipe snapshot into published derived datasets."""

from __future__ import annotations

import hashlib
import shutil
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from datasetui.config import Settings
from datasetui.curation.writer import (
    curation_processing,
    metadata_lengths,
    relative_whole_copy,
    write_dataset,
)
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import (
    decode_json_object,
    read_json,
    read_regular_bytes,
    safe_child,
    safe_dataset_root,
)
from datasetui.dataset_io.publish import (
    assert_source_unchanged,
    publish_outputs,
    register_published_outputs,
    source_tree_identity,
    tree_manifest,
    write_run_manifest,
)
from datasetui.dataset_io.source import DatasetSource
from datasetui.datasets import inspect_dataset, MAX_INFO_BYTES
from datasetui.job_progress import (
    DATASET_WRITE_STEPS,
    JobProgressReporter,
    WeightedProgress,
    report_progress,
)
from datasetui.official.sources import official_subset_shared_copy, private_sources
from datasetui.staging_space import (
    release_before_publishing,
    release_staging_space,
    reserve_staging_space,
    tree_bytes,
)
from datasetui.transform_errors import CurationTransformError


CURATION_PROCESSING_POLICY = "official-preferred-source-relative-v2"

# An output that write_dataset copies byte for byte for a Relative profile:
# the protected source copy, the Relative profile, recomputed numeric and
# sampled RGB statistics (two passes, the RGB one the longer), the structure
# check and publishing (rough shares, like DATASET_WRITE_STEPS).
RELATIVE_COPY_STEPS: tuple[tuple[str, float], ...] = (
    ("preparing", 30),
    ("relative_action_statistics", 10),
    ("statistics", 5),
    ("visual_statistics", 20),
    ("validate", 3),
    ("publish", 32),
)
# A Relative profile on an output write_dataset writes itself (a subset or a
# trim) is computed from the episodes it has read, before writing them.
RELATIVE_PROFILE_STEP: tuple[str, float] = ("relative_action_statistics", 10)
# An output the pinned LeRobot split_dataset writes (a v3.0 subset without trim,
# annotations or Relative): the protected source copy (measured in bytes), the
# split itself (no progress of its own: an unmeasured step, no remaining time
# guessed), the structure check and publishing (rough shares).
OFFICIAL_SUBSET_STEPS: tuple[tuple[str, float], ...] = (
    ("preparing", 40),
    ("write", 45),
    ("validate", 3),
    ("publish", 12),
)


def materialize_curation_recipe(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
) -> dict[str, Any]:
    progress = JobProgressReporter(
        database,
        job_id=job_id,
        worker_id=worker_id,
        output_name=payload["output_name"],
    )
    report_progress(
        progress,
        stage="preparing",
        completed=0,
        total=1,
        unit="items",
        current_item="원본 데이터셋 확인",
        force=True,
    )
    snapshot = database.get_curation_snapshot(payload["snapshot_id"])
    if (
        snapshot["missing_since"] is not None
        or snapshot["readiness"] != "ready"
        or snapshot["fingerprint"] != snapshot["dataset_fingerprint"]
    ):
        raise RecipeRevisionMismatchError(snapshot["dataset_id"])

    source_root = safe_dataset_root(
        settings.nas_root,
        snapshot["storage_area"],
        snapshot["relative_path"],
    )
    source_identity = source_tree_identity(source_root)
    raw_info = read_regular_bytes(
        source_root / "meta" / "info.json", max_bytes=MAX_INFO_BYTES
    )
    if hashlib.sha256(raw_info).hexdigest() != snapshot["dataset_fingerprint"]:
        raise RecipeRevisionMismatchError(snapshot["dataset_id"])
    info = decode_json_object(raw_info)
    version = info.get("codebase_version")
    if version not in {"v2.0", "v2.1", "v3.0"}:
        raise CurationTransformError("Unsupported source dataset version")
    report_progress(
        progress,
        stage="preparing",
        completed=1,
        total=1,
        unit="items",
        current_item="원본 데이터셋 확인",
    )

    outputs = _output_selections(snapshot, payload["output_name"], job_id)
    annotations = (
        database.get_curation_snapshot_annotations(snapshot["id"])
        if snapshot["include_annotations"]
        else {}
    )
    from datasetui.statistics.deferred import read_deferred_statistics

    source_statistics_deferred = read_deferred_statistics(source_root)
    processing = curation_processing(
        version, snapshot["trim_config"], annotations, snapshot["relative_action"],
        source_statistics_deferred=source_statistics_deferred,
    )
    source = DatasetSource(source_root, info)
    official = processing.get("official_function") == "split_dataset"
    # The pinned split of a Train/Eval pair works on one protected copy.
    shared_copy = official and len(outputs) > 1 and official_subset_shared_copy()
    progress = WeightedProgress(
        progress,
        _progress_plan(
            outputs,
            lambda output: relative_whole_copy(
                source,
                output["episodes"],
                snapshot["trim_config"],
                annotations,
                snapshot["relative_action"],
                source_statistics_deferred=source_statistics_deferred,
            ),
            relative=bool(snapshot["relative_action"].get("enabled", False)),
            official=official,
            shared_copy=shared_copy,
            source_episodes=_episode_total(info),
        ),
        measured_only=True,
    )
    completed = reuse_published_outputs(
        settings=settings,
        job_id=job_id,
        outputs=outputs,
        processing=processing,
        snapshot=snapshot,
    )
    if completed is not None:
        report_progress(
            progress,
            stage="register",
            completed=0,
            total=1,
            unit="items",
            current_item="라이브러리 갱신",
            force=True,
        )
        register_published_outputs(
            database, settings, [item["relative_path"] for item in completed["outputs"]]
        )
        report_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="기존 출력 재사용",
            force=True,
        )
        return completed

    staging_parent = settings.staging_root / "curation"
    staging_parent.mkdir(parents=True, exist_ok=True)
    staging_root = Path(tempfile.mkdtemp(prefix=f"{job_id}-", dir=staging_parent))
    published: list[dict[str, Any]] = []
    reservation = None
    try:
        # The outputs (all selected episodes, or a train/eval split) together
        # hold at most the source's episodes. LeRobot's split also keeps a copy
        # of the source beside them.
        reservation = reserve_staging_space(
            settings,
            path=staging_root,
            required_bytes=lambda: (2 if official else 1) * tree_bytes(source_root),
        )
        built_outputs: list[tuple[dict[str, Any], dict[str, Any]]] = []
        with ExitStack() as protected:
            shared = None
            if shared_copy:
                # Copied once for both outputs; leaving the block checks the
                # source unchanged since the copy, before anything is published.
                def shared_progress(event: dict[str, Any]) -> None:
                    update = dict(event)
                    item = update.get("current_item")
                    update["current_item"] = (
                        f"Train·Eval 공용 · {item}" if item else "Train·Eval 공용"
                    )
                    progress(update)

                shared = protected.enter_context(
                    private_sources(
                        [source_root], staging_root, on_progress=shared_progress
                    )
                )[0]
            for output_index, output in enumerate(outputs):
                destination = staging_root / output["name"]

                def output_progress(event: dict[str, Any]) -> None:
                    update = dict(event)
                    item = update.get("current_item")
                    update["current_item"] = (
                        f"{output['name']} · {item}" if item else output["name"]
                    )
                    progress(update)

                built = write_dataset(
                    source=source,
                    destination=destination,
                    source_indices=output["episodes"],
                    trim_config=snapshot["trim_config"],
                    annotations=annotations,
                    relative_action=snapshot["relative_action"],
                    video_codec_policy="source",
                    on_progress=output_progress,
                    official_source_copy=shared,
                )
                report_progress(
                    progress,
                    stage="validate",
                    completed=output_index,
                    total=len(outputs),
                    unit="items",
                    current_item=f"{output['name']} 구조 검사",
                    force=True,
                )
                candidate = inspect_dataset(
                    area_root=staging_root,
                    storage_area="derived",
                    relative_path=output["name"],
                )
                if candidate.readiness != "ready":
                    raise CurationTransformError(
                        "Derived dataset failed structural validation"
                    )
                report_progress(
                    progress,
                    stage="validate",
                    completed=output_index + 1,
                    total=len(outputs),
                    unit="items",
                    current_item=f"{output['name']} 구조 검사",
                )
                built_outputs.append((output, built))

        # Every output is built and checked before any is published, and they
        # are published together: a failure leaves no half Train/Eval pair.
        assert_source_unchanged(source_root, source_identity, snapshot["dataset_id"])
        database.assert_job_lease(job_id, worker_id=worker_id)
        release_before_publishing(settings, reservation)
        manifests = publish_outputs(
            database=database,
            settings=settings,
            job_id=job_id,
            worker_id=worker_id,
            outputs=[
                (staging_root / output["name"], output["name"])
                for output, _ in built_outputs
            ],
            on_progress=progress,
        )
        for (output, built), manifest in zip(built_outputs, manifests, strict=True):
            lineage = built["lineage"]
            published.append(
                {
                    "role": output["role"],
                    "name": output["name"],
                    "relative_path": output["name"],
                    "episodes": len(output["episodes"]),
                    "frames": sum(item["output_length"] for item in lineage),
                    "manifest_sha256": manifest["tree_sha256"],
                    "lineage": lineage,
                    "relative_action": built["relative_action"],
                    "processing": built.get("processing", processing),
                    "statistics": built.get(
                        "statistics",
                        {
                            "policy": "exact-global-numeric-sampled-rgb-v1",
                            "source": "full-output-recompute",
                            "fallback": False,
                        },
                    ),
                }
            )

        result = {
            "snapshot_id": snapshot["id"],
            "source_dataset_id": snapshot["dataset_id"],
            "source_fingerprint": snapshot["dataset_fingerprint"],
            "video_codec_policy": "source",
            "processing_policy": CURATION_PROCESSING_POLICY,
            "operation": snapshot["operation"],
            "outputs": published,
            "reused": False,
        }
        write_run_manifest(settings, job_id, result)
        report_progress(
            progress,
            stage="register",
            completed=0,
            total=1,
            unit="items",
            current_item="라이브러리 갱신",
            force=True,
        )
        register_published_outputs(
            database, settings, [item["relative_path"] for item in published]
        )
        report_progress(
            progress,
            stage="register",
            completed=1,
            total=1,
            unit="items",
            current_item="라이브러리 갱신",
        )
        report_progress(
            progress,
            stage="complete",
            completed=1,
            total=1,
            unit="items",
            current_item="데이터셋 처리 완료",
            force=True,
        )
        return result
    finally:
        release_staging_space(reservation)
        shutil.rmtree(staging_root, ignore_errors=True)


def relative_scratch_needs(settings: Settings, snapshot: dict[str, Any]) -> list[int]:
    """Scratch bytes each output's Relative profile will need, from the
    source's recorded episode lengths, before a job starts. Empty when
    Relative is off or the lengths are known only after trimming (or are
    not recorded): the job checks those once it has them."""
    from datasetui.relative.actions import scratch_bytes

    relative = snapshot["relative_action"]
    if not relative.get("enabled", False) or snapshot["trim_config"].get(
        "enabled", False
    ):
        return []
    root = safe_dataset_root(
        settings.nas_root, snapshot["storage_area"], snapshot["relative_path"]
    )
    info = decode_json_object(
        read_regular_bytes(root / "meta" / "info.json", max_bytes=MAX_INFO_BYTES)
    )
    source = DatasetSource(root, info)
    needs = []
    for output in _output_selections(snapshot, "scratch", "check"):
        lengths = metadata_lengths(source, output["episodes"])
        if lengths is None:
            return []
        needs.append(scratch_bytes(info, lengths, relative))
    return needs


def _progress_plan(
    outputs,
    copies_source,
    *,
    relative: bool = False,
    official: bool = False,
    shared_copy: bool = False,
    source_episodes: int = 0,
) -> list[tuple[str, float]]:
    """Whole-job plan: each output's build steps weighted by its episodes
    (RELATIVE_COPY_STEPS when ``copies_source(output)``, OFFICIAL_SUBSET_STEPS
    when the official split writes it (``official``), else DATASET_WRITE_STEPS
    with the Relative profile after reading when ``relative``), then publishing
    every output together and registering them. In the first two, the
    protected source copy copies the whole source for every output (a
    Train/Eval pair copies it twice), so it is weighted by the source's
    episodes (``source_episodes``), not the output's; with ``shared_copy``
    the official outputs share one copy, made before the first of them."""
    plan: list[tuple[str, float]] = [("preparing", 1.0)]
    publish = 0.0
    copied = False
    for output in outputs:
        scale = max(1, len(output["episodes"])) / 100
        copy_scale = scale
        if copies_source(output):
            steps = RELATIVE_COPY_STEPS
            copy_scale = max(scale, source_episodes / 100)
        elif official:
            steps = OFFICIAL_SUBSET_STEPS
            copy_scale = max(scale, source_episodes / 100)
            if shared_copy and copied:
                steps = tuple(step for step in steps if step[0] != "preparing")
            copied = True
        elif relative:
            read, *rest = DATASET_WRITE_STEPS  # "read" comes first
            steps = (read, RELATIVE_PROFILE_STEP, *rest)
        else:
            steps = DATASET_WRITE_STEPS
        for stage, cost in steps:
            weight = cost * (copy_scale if stage == "preparing" else scale)
            if stage == "publish":
                publish += weight
            elif stage == plan[-1][0]:
                # The protected source copy reports "preparing" like the job's
                # own source check: one step, or its bytes would fill only that.
                plan[-1] = (stage, plan[-1][1] + weight)
            else:
                plan.append((stage, weight))
    return [*plan, ("publish", publish), ("register", 1.0)]


def _episode_total(info: dict[str, Any]) -> int:
    """info.json's total_episodes, 0 when it is not a count."""
    total = info.get("total_episodes")
    if isinstance(total, bool) or not isinstance(total, int):
        return 0
    return max(0, total)


def _output_selections(
    snapshot: dict[str, Any], base_name: str, job_id: str
) -> list[dict[str, Any]]:
    suffix = job_id.split("-", 1)[0]
    selected = list(snapshot["selected_episode_indices"])
    if snapshot["operation"] == "train_eval_split":
        evaluation_set = set(snapshot["eval_episode_indices"])
        train = [index for index in selected if index not in evaluation_set]
        evaluation = [index for index in selected if index in evaluation_set]
        outputs = []
        if train:
            outputs.append(
                {
                    "role": "train",
                    "name": f"{base_name}_train--{suffix}",
                    "episodes": train,
                }
            )
        if evaluation:
            outputs.append(
                {
                    "role": "eval",
                    "name": f"{base_name}_eval--{suffix}",
                    "episodes": evaluation,
                }
            )
        if not outputs:
            raise CurationTransformError("Train/eval selection cannot be empty")
        return outputs
    if not selected:
        raise CurationTransformError("Derived output cannot be empty")
    role = "delete_flagged" if snapshot["operation"] == "delete_flagged" else "subset"
    return [{"role": role, "name": f"{base_name}--{suffix}", "episodes": selected}]


def reuse_published_outputs(
    *,
    settings: Settings,
    job_id: str,
    outputs: list[dict[str, Any]],
    processing: dict,
    snapshot: dict,
) -> dict[str, Any] | None:
    path = settings.nas_root / "manifests" / "curation" / f"{job_id}.json"
    if not path.is_file() or path.is_symlink():
        return None
    result = read_json(path)
    if result.get("video_codec_policy") != "source":
        raise CurationTransformError(
            "Curation manifest was produced with a legacy video codec policy"
        )
    if result.get("processing_policy") != CURATION_PROCESSING_POLICY:
        raise CurationTransformError(
            "Curation manifest uses a previous processing engine; create a new job/output"
        )
    expected = {item["name"] for item in outputs}
    actual = {item.get("name") for item in result.get("outputs", [])}
    if (
        expected != actual
        or len(result.get("outputs", [])) != len(outputs)
        or result.get("snapshot_id") != snapshot["id"]
        or result.get("source_dataset_id") != snapshot["dataset_id"]
        or result.get("source_fingerprint") != snapshot["dataset_fingerprint"]
    ):
        raise CurationTransformError(
            "Curation manifest conflicts with the requested output"
        )
    for item in result["outputs"]:
        if (
            item.get("processing") != processing
            or item.get("relative_path") != item["name"]
        ):
            raise CurationTransformError(
                "Curation manifest engine or output path differs from request"
            )
        root = safe_child(settings.nas_root / "derived", item["relative_path"])
        if not root.is_dir() or root.is_symlink():
            return None
        if tree_manifest(root)["tree_sha256"] != item["manifest_sha256"]:
            raise CurationTransformError("Published derived dataset was modified")
    return {**result, "reused": True}
