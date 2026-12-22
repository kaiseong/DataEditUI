from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any

from datasetui.config import Settings
from datasetui.curation.writer import write_dataset
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import (
    read_regular_bytes,
    safe_dataset_root,
    write_json_atomic,
)
from datasetui.dataset_io.publish import (
    assert_source_unchanged,
    publish_output,
    register_published_outputs,
    source_tree_identity,
    tree_manifest,
)
from datasetui.dataset_io.source import DatasetSource
from datasetui.datasets import inspect_dataset, MAX_INFO_BYTES
from datasetui.job_progress import (
    DATASET_WRITE_STEPS,
    JobProgressReporter,
    WeightedProgress,
    report_progress,
)
from datasetui.staging_space import (
    release_staging_space,
    reserve_staging_space,
    tree_bytes,
)
from datasetui.content_integrity import digest_store_path
from datasetui.transform_errors import CurationTransformError
from datasetui.validation.integrity import VALIDATOR_POLICY, validation_content_manifest
from datasetui.validation.run import (
    gate_progress,
    keep_job_export_gate,
    validate_dataset_root,
)


CONVERSION_ENGINE_ID = "datasetui-v3-to-v21-source-codec-exact-stats-v2"
VIDEO_CODEC_POLICY = "source"


def _assert_reusable_manifest(
    result: dict[str, Any], *, record: dict[str, Any], payload: dict[str, Any]
) -> None:
    if result.get("conversion_engine") != CONVERSION_ENGINE_ID:
        raise CurationTransformError(
            "Conversion manifest was produced by a legacy conversion engine; "
            "the existing output was left unchanged"
        )
    if result.get("video_codec_policy") != VIDEO_CODEC_POLICY:
        raise CurationTransformError(
            "Conversion manifest was produced with a legacy video codec policy; "
            "the existing output was left unchanged"
        )
    output = result.get("output")
    if (
        result.get("source_dataset_id") != record["id"]
        or result.get("source_fingerprint") != record["fingerprint"]
        or not isinstance(output, dict)
        or output.get("name") != payload["output_name"]
        or output.get("relative_path") != payload["output_name"]
    ):
        raise CurationTransformError(
            "Conversion manifest conflicts with the requested conversion"
        )


def _recorded_source_gate(
    database: Database,
    settings: Settings,
    record: dict[str, Any],
    source_root: Path,
    progress,
) -> dict[str, Any] | None:
    """The source's recorded passing export gate when the source still has
    the content it checked, or None: the gate runs again."""
    gate = database.export_gate_result(
        dataset_id=record["id"], dataset_fingerprint=record["fingerprint"]
    )
    if (
        not gate
        or gate.get("job_status") != "succeeded"
        or gate.get("passed") is not True
        or gate.get("validator_policy") != VALIDATOR_POLICY
    ):
        return None
    # Digests of files whose identity (device, inode, size, mtime, ctime) is
    # unchanged come from the digest store; every other file is read.
    manifest = validation_content_manifest(
        source_root,
        reuse_file_digests=True,
        digest_store=digest_store_path(settings),
        on_bytes=lambda done, total: report_progress(
            progress,
            stage="validate",
            completed=done,
            total=total,
            unit="bytes",
            current_item="원본 내용 확인 · 기록된 Export Gate 재사용",
        ),
    )
    return gate if manifest == gate.get("content_manifest") else None


# Whole-job progress: source checks and its export gate, writing the v2.1
# output (its structure and export-gate checks are its "validate" step).
CONVERSION_PLAN = (
    ("preparing", 1),
    ("validate", 10),
    *DATASET_WRITE_STEPS,
    ("register", 1),
)


def convert_dataset_to_v21(
    *,
    database: Database,
    settings: Settings,
    payload: dict[str, Any],
    job_id: str,
    worker_id: str,
) -> dict[str, Any]:
    progress = WeightedProgress(
        JobProgressReporter(
            database,
            job_id=job_id,
            worker_id=worker_id,
            output_name=payload["output_name"],
        ),
        CONVERSION_PLAN,
        measured_only=True,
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
    record = database.get_dataset(payload["dataset_id"])
    if (
        not record["available"]
        or record["readiness"] != "ready"
        or record["fingerprint"] != payload["fingerprint"]
        or record["storage_area"] != payload["storage_area"]
        or record["relative_path"] != payload["relative_path"]
    ):
        raise RecipeRevisionMismatchError(payload["dataset_id"])
    source_root = safe_dataset_root(
        settings.nas_root, record["storage_area"], record["relative_path"]
    )
    source_identity = source_tree_identity(source_root)
    raw = read_regular_bytes(source_root / "meta/info.json", max_bytes=MAX_INFO_BYTES)
    if hashlib.sha256(raw).hexdigest() != payload["fingerprint"]:
        raise RecipeRevisionMismatchError(payload["dataset_id"])
    from datasetui.relative.artifacts import reject_relative_profile

    reject_relative_profile(source_root, operation="v2.1 conversion")
    info = json.loads(raw)
    if info.get("codebase_version") != "v3.0":
        raise CurationTransformError("Only v3.0 datasets can be converted to v2.1")
    language_features = {
        name
        for name, feature in info.get("features", {}).items()
        if name in {"language_persistent", "language_events"}
        or (isinstance(feature, dict) and feature.get("dtype") == "language")
    }
    if language_features:
        raise CurationTransformError(
            "v2.1 conversion does not support rich language or VQA annotations"
        )
    report_progress(
        progress,
        stage="preparing",
        completed=1,
        total=1,
        unit="items",
        current_item="원본 데이터셋 확인",
    )
    # A retry that already published its output does not check the source again.
    manifest_path = settings.nas_root / "manifests/conversion" / f"{job_id}.json"
    if manifest_path.is_file() and not manifest_path.is_symlink():
        result = json.loads(manifest_path.read_text(encoding="utf-8"))
        _assert_reusable_manifest(result, record=record, payload=payload)
        output = settings.nas_root / "derived" / result["output"]["relative_path"]
        if (
            output.is_dir()
            and tree_manifest(output)["tree_sha256"]
            == result["output"]["manifest_sha256"]
        ):
            # A retry after a crash between publishing and registering finds
            # its output here: register it (again) so the library shows it.
            register_published_outputs(
                database, settings, [result["output"]["relative_path"]]
            )
            report_progress(
                progress,
                stage="complete",
                completed=1,
                total=1,
                unit="items",
                current_item="기존 변환 결과 재사용",
                force=True,
            )
            return {**result, "reused": True}

    report_progress(
        progress,
        stage="validate",
        completed=0,
        total=0,
        unit="episodes",
        current_item="원본 Export Gate 검사",
        force=True,
    )
    source_gate = (
        _recorded_source_gate(database, settings, record, source_root, progress)
        if settings.record_job_export_gates
        else None
    )
    if source_gate is None:
        source_gate = validate_dataset_root(
            source_root,
            mode="export_gate",
            fingerprint=payload["fingerprint"],
            on_progress=gate_progress(progress, "원본 Export Gate 검사"),
        )
        if not source_gate["passed"]:
            raise CurationTransformError("Source dataset failed the export gate")
        if settings.record_job_export_gates:
            keep_job_export_gate(
                database,
                source_job_id=job_id,
                dataset_id=record["id"],
                result=source_gate,
            )

    staging_parent = settings.staging_root / "conversion-v21"
    staging_parent.mkdir(parents=True, exist_ok=True)
    staging_root = Path(tempfile.mkdtemp(prefix=f"{job_id}-", dir=staging_parent))
    reservation = None
    try:
        # v2.1 keeps every episode and video of the source.
        reservation = reserve_staging_space(
            settings,
            path=staging_root,
            required_bytes=lambda: tree_bytes(source_root),
        )
        destination = staging_root / payload["output_name"]
        source = DatasetSource(source_root, info)
        built = write_dataset(
            source=source,
            destination=destination,
            source_indices=list(range(int(info["total_episodes"]))),
            trim_config={"enabled": False},
            annotations={},
            output_version="v2.1",
            video_codec_policy=VIDEO_CODEC_POLICY,
            on_progress=progress,
        )
        report_progress(
            progress,
            stage="validate",
            completed=0,
            total=0,
            unit="items",
            current_item="변환 결과 구조 검사",
            force=True,
        )
        candidate = inspect_dataset(
            area_root=staging_root,
            storage_area="derived",
            relative_path=payload["output_name"],
        )
        if candidate.readiness != "ready":
            raise CurationTransformError(
                "Converted dataset failed structural validation"
            )
        output_gate = validate_dataset_root(
            destination,
            mode="export_gate",
            on_progress=gate_progress(progress, "변환 결과 Export Gate 검사"),
        )
        if not output_gate["passed"]:
            raise CurationTransformError("Converted dataset failed the export gate")
        assert_source_unchanged(source_root, source_identity, payload["dataset_id"])
        database.assert_job_lease(job_id, worker_id=worker_id)
        manifest = publish_output(
            database=database,
            settings=settings,
            job_id=job_id,
            worker_id=worker_id,
            staging_path=destination,
            output_name=payload["output_name"],
            on_progress=progress,
        )
        result = {
            "source_dataset_id": record["id"],
            "source_fingerprint": record["fingerprint"],
            "source_version": "v3.0",
            "output_version": "v2.1",
            "conversion_engine": CONVERSION_ENGINE_ID,
            "video_codec_policy": VIDEO_CODEC_POLICY,
            "output": {
                "name": payload["output_name"],
                "relative_path": payload["output_name"],
                "episodes": int(info["total_episodes"]),
                "manifest_sha256": manifest["tree_sha256"],
                "lineage": built["lineage"],
            },
            "validation": output_gate,
            "reused": False,
        }
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        write_json_atomic(manifest_path, {"schema_version": 1, **result})
        report_progress(
            progress,
            stage="register",
            completed=0,
            total=1,
            unit="items",
            current_item="라이브러리 갱신",
            force=True,
        )
        (registered,) = register_published_outputs(
            database, settings, [payload["output_name"]]
        )
        if registered is not None and settings.record_job_export_gates:
            # Deliveries and the validation screen reuse the gate just passed.
            keep_job_export_gate(
                database,
                source_job_id=job_id,
                dataset_id=registered["id"],
                result=output_gate,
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
            current_item="v2.1 변환 완료",
            force=True,
        )
        return result
    finally:
        release_staging_space(reservation)
        shutil.rmtree(staging_root, ignore_errors=True)
