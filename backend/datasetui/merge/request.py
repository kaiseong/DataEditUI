"""What a merge request can check and bind before its job is queued.

Request-time checks read only each source's meta/info.json and the output
folder. Episode edits: each source's task overrides and Flags
of the requesting profile, bound to the request by digest so the job applies
exactly what the merge screen showed. DATASETUI_MERGE_APPLY_TASK_OVERRIDES=0
binds no task overrides (merges keep the sources' tasks).
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from datasetui.config import Settings
from datasetui.database import Database
from datasetui.dataset_io.files import read_regular_bytes, safe_dataset_root
from datasetui.datasets import MAX_INFO_BYTES
from datasetui.transform_errors import (
    CurationTransformError,
    MergeCompatibilityError,
    MergeEditsChangedError,
)

_COMPATIBILITY_REASONS = {
    "Merge requires the same dataset version": "데이터셋 형식(codebase_version)이 첫 원본과 다릅니다",
    "Merge requires the same FPS": "FPS가 첫 원본과 다릅니다",
    "Merge requires identical feature keys, dtypes, shapes, names, and cameras": (
        "feature 키·dtype·shape·이름·카메라가 첫 원본과 다릅니다"
    ),
}


def source_infos(
    settings: Settings, records: list[dict[str, Any]]
) -> list[dict[str, Any] | None]:
    """Each source's meta/info.json, or None when it cannot be read."""
    infos: list[dict[str, Any] | None] = []
    for record in records:
        try:
            root = safe_dataset_root(
                settings.nas_root, record["storage_area"], record["relative_path"]
            )
            value = json.loads(
                read_regular_bytes(root / "meta/info.json", max_bytes=MAX_INFO_BYTES)
            )
        except (OSError, ValueError, CurationTransformError):
            value = None
        infos.append(value if isinstance(value, dict) else None)
    return infos


def merge_request_problems(
    settings: Settings,
    records: list[dict[str, Any]],
    infos: list[dict[str, Any] | None],
    output_name: str | None,
) -> list[str]:
    """Reasons the merge job would fail before writing anything, in Korean.

    Uses the job's own comparison with float32/float64 timestamps allowed
    (the official engine accepts them); the job still checks strictly when
    its engine needs it. Whether a different robot_type is refused depends on
    the CPU workers' engine, which the API does not know: the job checks it
    before copying anything. A source whose info.json cannot be read here is
    left to the job, which reports its own error.
    """
    from datasetui.merge.job import _compatible_info

    problems = []
    readable = [
        (record, info)
        for record, info in zip(records, infos, strict=True)
        if info is not None
    ]
    for record, info in readable[1:]:
        try:
            _compatible_info([readable[0][1], info], normalize_timestamp=True)
        except MergeCompatibilityError as exc:
            reason = _COMPATIBILITY_REASONS.get(str(exc), str(exc))
            problems.append(f"{record['name']}: {reason}")
    output = (
        settings.nas_root / "derived" / output_name
        if output_name and ".." not in output_name and "/" not in output_name
        else None
    )
    if output is not None and (output.exists() or output.is_symlink()):
        problems.append(
            f"출력 이름 {output_name}은 이미 있는 데이터셋(derived/{output_name})이 씁니다. "
            "다른 이름을 입력하세요"
        )
    return problems


def common_robot_type(infos: list[dict[str, Any] | None]) -> str | None:
    """The robot_type every source declares, or None when they differ."""
    if any(info is None for info in infos):
        return None
    values = {info.get("robot_type") for info in infos if info is not None}
    value = values.pop() if len(values) == 1 else None
    return value if isinstance(value, str) and value else None


def _task_overrides(
    database: Database, *, dataset_id: str, profile_id: str
) -> dict[int, str]:
    # Curation applies a non-empty task_override the same way.
    return {
        index: annotation["task_override"]
        for index, annotation in database.list_episode_annotations(
            dataset_id=dataset_id, profile_id=profile_id
        ).items()
        if annotation["task_override"]
    }


def _overrides_sha256(overrides: dict[int, str]) -> str:
    return hashlib.sha256(
        json.dumps(sorted(overrides.items()), ensure_ascii=False).encode()
    ).hexdigest()


def episode_edit_summary(
    database: Database, *, profile_id: str, records: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Per source: the profile's task overrides and Flags that a merge would
    apply (overrides) or could exclude (Flags)."""
    summary = []
    for record in records:
        overrides = _task_overrides(
            database, dataset_id=record["id"], profile_id=profile_id
        )
        flags = database.get_episode_flags(
            dataset_id=record["id"], profile_id=profile_id
        )
        summary.append(
            {
                "dataset_id": record["id"],
                "task_overrides": len(overrides),
                "override_tasks": sorted(set(overrides.values()))[:3],
                "override_task_count": len(set(overrides.values())),
                "flagged": len(flags["episode_indices"]),
                "total_episodes": record.get("total_episodes"),
            }
        )
    return summary


def bind_episode_edits(
    database: Database,
    *,
    profile_id: str,
    records: list[dict[str, Any]],
    exclude_flagged: bool,
    apply_task_overrides: bool = True,
) -> dict[str, Any] | None:
    """The payload's ``episode_edits``, or None when the merge applies
    nothing (the payload then keeps its old shape). Without
    ``apply_task_overrides`` no override is bound and the payload says so."""
    sources = []
    for record in records:
        overrides = (
            _task_overrides(database, dataset_id=record["id"], profile_id=profile_id)
            if apply_task_overrides
            else {}
        )
        flag_revision = None
        if exclude_flagged:
            flag_revision = database.get_episode_flags(
                dataset_id=record["id"], profile_id=profile_id
            )["revision"]
        sources.append(
            {
                "task_overrides_sha256": (
                    _overrides_sha256(overrides) if overrides else None
                ),
                "flag_revision": flag_revision,
            }
        )
    if not exclude_flagged and not any(
        item["task_overrides_sha256"] for item in sources
    ):
        return None
    edits: dict[str, Any] = {"exclude_flagged": exclude_flagged, "sources": sources}
    if not apply_task_overrides:
        edits["apply_task_overrides"] = False
    return edits


def load_episode_edits(
    database: Database,
    *,
    profile_id: str,
    records: list[dict[str, Any]],
    edits: dict[str, Any],
) -> tuple[list[dict[int, str]], list[set[int]]]:
    """The task overrides and excluded episodes the request bound, read
    again for the job; anything changed since the request refuses the job
    (MergeEditsChangedError: requesting again binds the current ones)."""
    apply_task_overrides = edits.get("apply_task_overrides", True)
    overrides_by_source: list[dict[int, str]] = []
    excluded_by_source: list[set[int]] = []
    for record, bound in zip(records, edits["sources"], strict=True):
        overrides = (
            _task_overrides(database, dataset_id=record["id"], profile_id=profile_id)
            if apply_task_overrides
            else {}
        )
        if (_overrides_sha256(overrides) if overrides else None) != bound[
            "task_overrides_sha256"
        ]:
            raise MergeEditsChangedError(
                f"Task overrides of {record['name']} changed after the merge was "
                "requested; request the merge again"
            )
        excluded: set[int] = set()
        if edits["exclude_flagged"]:
            flags = database.get_episode_flags(
                dataset_id=record["id"], profile_id=profile_id
            )
            if flags["revision"] != bound["flag_revision"]:
                raise MergeEditsChangedError(
                    f"Flags of {record['name']} changed after the merge was "
                    "requested; request the merge again"
                )
            excluded = set(flags["episode_indices"])
        overrides_by_source.append(overrides)
        excluded_by_source.append(excluded)
    return overrides_by_source, excluded_by_source
