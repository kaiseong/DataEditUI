"""Camera templates and episode x camera batches with durable review."""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from datetime import datetime, timedelta, timezone
from functools import partial
from uuid import uuid4

from datasetui.config import Settings
from datasetui.database import (
    Database,
    IdempotencyConflictError,
    RecipeRevisionMismatchError,
    utc_now,
)
from datasetui.delivery.workflow import dispatch_registered_job
from datasetui.job_progress import ProgressCallback, report_progress
from datasetui.queueing import QueueDispatcher, job_queue
from datasetui.segmentation import source_changes
from datasetui.segmentation.contract import ENGINE_SOURCES, SegmentationSpec
from datasetui.segmentation.errors import (
    KEEP_APPLY_KEY_PREFIX,
    frame_limit_refusal,
    keep_apply_frame_limit_refusal,
)
from datasetui.transform_errors import RequestRefusedError
from datasetui.segmentation.workflow_contract import (
    BatchCreate,
    BatchExportPayload,
    TemplateSave,
)


LOG = logging.getLogger(__name__)


MAX_BATCH_SPEC_BYTES = 8 * 1024 * 1024

# Server recovery tries a batch whose items could not all be queued again after
# 5 s, then 1 min, then every 10 min, until an attempt succeeds or the owner
# retries the batch.
RECOVERY_BACKOFF_SECONDS = (5, 60, 600)


def _json(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def initialize_segmentation_workflows(database: Database) -> None:
    database.ensure_segmentation_workflow_tables()


def _template(row) -> dict:
    return {
        **json.loads(row["snapshot_json"]),
        "id": row["id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "archived_at": row["archived_at"],
    }


def get_template(database: Database, template_id: str, profile_id: str) -> dict:
    database.get_profile(profile_id)
    row = database.get_segmentation_template(template_id, profile_id)
    if row is None:
        raise FileNotFoundError("템플릿을 찾을 수 없습니다.")
    return _template(row)


def list_templates(
    database: Database, profile_id: str, *, archived: bool = False
) -> list[dict]:
    """The profile's templates, or with ``archived`` the ones put away by
    "보관" (newest first), which "되살리기" lists again."""
    database.get_profile(profile_id)
    rows = database.list_segmentation_templates(profile_id, archived=archived)
    return [_template(row) for row in rows]


def save_template(
    database: Database,
    settings: Settings,
    payload: TemplateSave,
    template_id: str | None = None,
) -> dict:
    from datasetui.segmentation.source import load_source

    profile_id = str(payload.profile_id)
    database.get_profile(profile_id)
    if template_id:
        get_template(database, template_id, profile_id)
    if payload.fingerprint:
        _, source = load_source(database, settings, str(payload.dataset_id), payload.fingerprint)
        keys = source.video_keys
    else:
        from datasetui.segmentation.catalog import dataset_catalog
        catalog = dataset_catalog(database, settings, str(payload.dataset_id))
        if catalog["metadata_revision"] != payload.metadata_revision:
            raise ValueError("데이터셋 메타정보가 변경되었습니다. 다시 선택하세요.")
        keys = catalog["video_keys"]
    if any(camera.video_key not in keys for camera in payload.cameras):
        raise ValueError("원본에 없는 카메라를 템플릿으로 저장할 수 없습니다.")
    now = utc_now()
    if template_id:
        count = database.update_segmentation_template(
            template_id,
            profile_id,
            name=payload.name,
            snapshot_json=_json(payload.model_dump(mode="json")),
            now=now,
        )
        if count != 1:
            raise FileNotFoundError("템플릿을 찾을 수 없습니다.")
    else:
        template_id = str(uuid4())
        database.insert_segmentation_template(
            template_id,
            profile_id,
            name=payload.name,
            snapshot_json=_json(payload.model_dump(mode="json")),
            now=now,
        )
    return get_template(database, template_id, profile_id)


def archive_template(database: Database, template_id: str, profile_id: str) -> None:
    get_template(database, template_id, profile_id)
    database.archive_segmentation_template(template_id, profile_id)


def restore_template(database: Database, template_id: str, profile_id: str) -> dict:
    """Undo "보관": the template is listed and usable again, unchanged."""
    database.get_profile(profile_id)
    restored = database.restore_segmentation_template(template_id, profile_id)
    if restored != 1:
        raise FileNotFoundError("보관된 템플릿을 찾을 수 없습니다.")
    return get_template(database, template_id, profile_id)


def _template_cameras(template: TemplateSave) -> dict[str, dict]:
    """A template's cameras by key as the save model writes them; the reuse
    policy is left out (the screen always saves "text_by_default")."""
    return {
        camera["video_key"]: {
            key: value for key, value in camera.items() if key != "reuse_policy"
        }
        for camera in template.model_dump(mode="json")["cameras"]
    }


def template_matches(
    database: Database, template_id: str, profile_id: str, payload: TemplateSave
) -> bool:
    """Whether saving ``payload`` would leave the template's cameras as they
    are, so the screen can say that step 1 holds unsaved changes. Both sides
    pass the save model (defaults, seeded brush objects); reads no file."""
    stored = get_template(database, template_id, profile_id)
    try:
        saved = TemplateSave.model_validate(
            {key: stored[key] for key in TemplateSave.model_fields if key in stored}
        )
    except ValueError:
        # A snapshot the current rules no longer accept differs from any save.
        return False
    return _template_cameras(saved) == _template_cameras(payload)


def _batch_row(database: Database, batch_id: str, profile_id: str):
    database.get_profile(profile_id)
    row = database.get_segmentation_batch(batch_id, profile_id)
    if row is None:
        raise FileNotFoundError("일괄 작업을 찾을 수 없습니다.")
    return row


def _item_rows(database: Database, batch_id: str):
    return database.list_segmentation_batch_items(batch_id)


def _truthy(value) -> bool:
    """A json_extract value read the way Python reads the parsed result."""
    if isinstance(value, str):
        try:
            return bool(json.loads(value))
        except ValueError:
            return bool(value)
    return bool(value)


def _signal_counts(counts: str | None, signals: str | None) -> dict[str, int]:
    """Review signal counts per reason for a summary poll (JSON text): the
    counts a preview keeps with its result, or for an older result without
    them, its whole signal list counted here."""
    from datasetui.segmentation.preview import review_signal_counts

    try:
        if counts is None:
            return review_signal_counts(json.loads(signals) if signals else [])
        stored = json.loads(counts)
    except ValueError:
        return {}
    if not isinstance(stored, dict):
        return {}
    return {
        reason: count
        for reason, count in stored.items()
        if isinstance(count, int) and not isinstance(count, bool)
    }


def _summary_jobs(database: Database, preview_ids: list[str]) -> dict[str, dict]:
    """Batch previews in one query, without the request payload and with only the
    result fields the review list and the approval check read. A result's
    signal list (up to one signal per frame) is read only when it keeps no
    counts of it, as older results do not."""
    if not preview_ids:
        return {}
    rows = database.list_segmentation_preview_summaries(preview_ids)
    jobs = {}
    for row in rows:
        result = None
        if row["has_result"]:
            result = {
                "recipe_hash": row["recipe_hash"],
                "artifact_fingerprint": row["artifact_fingerprint"],
                "selection_required": _truthy(row["selection_required"]),
                "review_blocked": _truthy(row["review_blocked"]),
                # Counts only; the signals themselves load with the full detail.
                "review_signal_counts": _signal_counts(
                    row["review_signal_counts"], row["review_signals"]
                ),
            }
            if row["object_coverage"] is not None:
                result["object_coverage"] = json.loads(row["object_coverage"])
        jobs[row["id"]] = {
            "status": row["status"],
            "queue_name": row["queue_name"],
            "error_code": row["error_code"],
            "error_message": row["error_message"],
            "started_at": row["started_at"],
            "finished_at": row["finished_at"],
            "progress": json.loads(row["progress_json"]) if row["progress_json"] else None,
            "result": result,
        }
    return jobs


def _response_result(result: dict | None) -> dict | None:
    """A stored preview result without its copies: ``review_warnings`` repeats
    ``review_signals`` and ``model_provenance.candidates`` repeats
    ``candidates``. The stored result keeps both; only the response drops them."""
    if not result:
        return result
    shaped = {key: value for key, value in result.items() if key != "review_warnings"}
    provenance = shaped.get("model_provenance")
    if isinstance(provenance, dict) and "candidates" in provenance:
        shaped["model_provenance"] = {
            key: value for key, value in provenance.items() if key != "candidates"
        }
        shaped.setdefault("candidates", provenance["candidates"])
    return shaped


def get_batch(
    database: Database, batch_id: str, profile_id: str, *, detail: str = "full"
) -> dict:
    """``detail="summary"`` (for polling) leaves out each item's spec, the
    template snapshot and all but the review fields of each result."""
    batch = _batch_row(database, batch_id, profile_id)
    summary = detail == "summary"
    rows = _item_rows(database, batch_id)
    preview_ids = [row["preview_id"] for row in rows if row["preview_id"]]
    jobs = (
        _summary_jobs(database, preview_ids)
        if summary
        else database.get_jobs(preview_ids)
    )
    items = []
    for row in rows:
        job = jobs.get(row["preview_id"]) if row["preview_id"] else None
        result = job["result"] if job else None
        approved = _item_approved(row, job)
        item = {
            "id": row["id"],
            "episode_index": row["episode_index"],
            "video_key": row["video_key"],
            "preview_id": row["preview_id"],
            "job_status": job["status"] if job else "pending",
            "review_status": "approved" if approved else "pending",
            "dispatch_error": row["dispatch_error"]
            or (job.get("error_message") if job else None),
            # The preview job's own code and message ("dispatch_error" above
            # mixes the batch's registration error with that message).
            "error_code": job.get("error_code") if job else None,
            "error_message": job.get("error_message") if job else None,
            "queue_name": job.get("queue_name") if job else None,
            "result": result,
            "started_at": job.get("started_at") if job else None,
            "finished_at": job.get("finished_at") if job else None,
            "progress": job.get("progress") if job else None,
            "approved_at": row["approved_at"] if approved else None,
            # Its review was invalidated by an edit; a new preview clears it.
            "edited_at": row["edited_at"],
        }
        if summary:
            if result is not None:
                item["result"] = {
                    key: result[key]
                    for key in (
                        "selection_required",
                        "review_blocked",
                        "object_coverage",
                        "review_signal_counts",
                    )
                    if key in result
                }
        else:
            item["result"] = _response_result(result)
            item["spec"] = {
                key: value
                for key, value in (
                    job["payload"]["spec"] if job else json.loads(row["spec_json"])
                ).items()
                if key != "background_base64"
            }
        items.append(item)
    record = database.get_dataset(batch["dataset_id"])
    # Why the batch cannot be exported now: the source is missing or not
    # ready (it comes back by itself), or the registry holds other content.
    source_stale_reason = (
        "unavailable"
        if not record["available"]
        else "not_ready"
        if record["readiness"] != "ready"
        else "changed"
        if record["fingerprint"]
        != (batch["source_registry_fingerprint"] or batch["fingerprint"])
        else None
    )
    source_stale = source_stale_reason is not None
    # What a job found when it hashed the source: files changed while the
    # registry still holds the batch's record. Export stays possible (it
    # hashes the source again), as the files may have been put back.
    source_change = source_changes.batch_change(
        database, batch["dataset_id"], batch["fingerprint"], rows
    )
    request = json.loads(batch["request_json"])
    template_snapshot = json.loads(batch["template_snapshot_json"])
    loaded = {
        **request,
        "id": batch["id"],
        "warnings": reuse_warnings(template_snapshot, request),
        "template_snapshot": template_snapshot,
        "created_at": batch["created_at"],
        "stopped_at": batch["stopped_at"],
        "group_id": batch["group_id"],
        "group_index": batch["group_index"],
        "source_stale": source_stale,
        "source_stale_reason": source_stale_reason,
        "source_change": source_change,
        "items": items,
        "ready_to_export": bool(items)
        and not source_stale
        and all(item["review_status"] == "approved" for item in items),
        "detail": detail if summary else "full",
    }
    if summary:
        loaded.pop("template_snapshot")
    elif batch["group_id"]:
        loaded["group"] = group_summary(database, batch["group_id"], profile_id)
    return loaded


def _item_approved(row, job: dict | None) -> bool:
    """An item is approved while its approval matches its bound, finished
    preview (the rule database.segmentation_batches._APPROVED_SQL repeats in SQL)."""
    result = job["result"] if job else None
    return bool(
        row["approved_at"]
        and job
        and job["status"] == "succeeded"
        and result
        and result.get("recipe_hash") == row["approved_recipe_hash"]
        and result.get("artifact_fingerprint") == row["approved_artifact_fingerprint"]
        and not result.get("selection_required")
        and not result.get("review_blocked")
        and row["approved_token_hash"]
    )


def group_summary(database: Database, group_id: str, profile_id: str) -> dict:
    """The group's batches in order with item, approval and episode counts
    (approval by get_batch's rule; an episode counts as approved when all of
    its camera items are)."""
    rows, approved_episodes = database.segmentation_group_counts(group_id, profile_id)
    batches = [
        {
            "id": row["id"],
            "group_index": row["group_index"],
            "item_count": row["item_count"],
            "approved_count": row["approved_count"],
            "episode_min": row["episode_min"],
            "episode_max": row["episode_max"],
            "episode_count": row["episode_count"],
        }
        for row in rows
    ]
    return {
        "id": group_id,
        "batches": batches,
        "item_count": sum(item["item_count"] for item in batches),
        "approved_count": sum(item["approved_count"] for item in batches),
        "episode_count": sum(item["episode_count"] for item in batches),
        "approved_episode_count": approved_episodes,
    }


def confirm_queue(database: Database, batch_id: str, profile_id: str) -> dict:
    """Objects of this batch still waiting for a candidate choice, with the
    candidates to choose from (best-frame thumbnails), episode by episode.

    An object is queued when its finished preview says selection is required
    and none of its proposals is selected or auto-selected (an object whose
    "best" proposal was auto-selected stays out even though its other
    proposals still carry requires_selection). Candidates are ordered by
    detection score, then by size. Each object carries the name the profile
    saved for it on that episode camera, else on the template's own episode
    (None when unnamed), so its candidates say which object they are.
    """
    from datasetui.segmentation.workspace import saved_object_names

    batch = get_batch(database, batch_id, profile_id)
    template_episodes = {
        camera.get("video_key"): camera.get("source_episode_index")
        for camera in (batch.get("template_snapshot") or {}).get("cameras", [])
    }
    saved_names: dict[tuple[int, str], dict[int, str]] = {}

    def names_at(episode_index: int, video_key: str) -> dict[int, str]:
        if (episode_index, video_key) not in saved_names:
            saved_names[(episode_index, video_key)] = saved_object_names(
                database, profile_id, batch["dataset_id"], episode_index, video_key
            )
        return saved_names[(episode_index, video_key)]

    items: list[dict] = []
    for item in batch["items"]:
        result = item.get("result") or {}
        if item["job_status"] != "succeeded" or not result.get("selection_required"):
            continue
        spec = item.get("spec") or {}
        selected = set(spec.get("selected_candidate_ids") or [])
        texts = {
            prompt.get("object_id"): str(prompt.get("text") or "")
            for prompt in spec.get("prompts", [])
            if isinstance(prompt, dict)
        }
        pending: dict[int, list[dict]] = {}
        resolved: set[int] = set()  # objects that already have a chosen or auto-selected proposal
        for candidate in result.get("candidates", []):
            if not candidate.get("requires_selection"):
                continue
            object_id = int(candidate["object_id"])
            if candidate.get("auto_selected") or candidate["candidate_id"] in selected:
                resolved.add(object_id)
                continue
            pending.setdefault(object_id, []).append(candidate)
        objects = []
        names: dict[int, str] = {}
        if pending.keys() - resolved:
            source = template_episodes.get(item["video_key"])
            if source is not None:
                names.update(names_at(source, item["video_key"]))
            names.update(
                {key: value for key, value in names_at(item["episode_index"], item["video_key"]).items() if value}
            )
        for object_id, candidates in sorted(pending.items()):
            if object_id in resolved:
                continue
            ordered = sorted(
                candidates,
                key=lambda candidate: (
                    -float(candidate.get("detection_score") or 0.0),
                    -int(candidate.get("area_pixels") or 0),
                ),
            )
            objects.append(
                {
                    "object_id": object_id,
                    "name": names.get(object_id) or None,
                    "text": texts.get(object_id, ""),
                    "target": ordered[0]["target"],
                    "candidates": [_queue_candidate(item["preview_id"], candidate) for candidate in ordered],
                }
            )
        if objects:
            items.append(
                {
                    "item_id": item["id"],
                    "episode_index": item["episode_index"],
                    "video_key": item["video_key"],
                    "preview_id": item["preview_id"],
                    "frame_count": result.get("frame_count"),
                    "objects": objects,
                }
            )
    return {
        "batch_id": batch["id"],
        "items": items,
        "total_objects": sum(len(item["objects"]) for item in items),
    }


def _queue_candidate(preview_id: str, candidate: dict) -> dict:
    frame_index = int(candidate.get("frame_index") or 0)
    return {
        "candidate_id": candidate["candidate_id"],
        "detection_score": candidate.get("detection_score"),
        "area_pixels": int(candidate.get("area_pixels") or 0),
        "frame_index": frame_index,
        "first_visible_frame": candidate.get("first_visible_frame"),
        "visible_ranges": candidate.get("visible_ranges") or [],
        "late_track": bool(candidate.get("late_track")),
        "reentry": bool(candidate.get("reentry")),
        "thumbnail": (
            f"/api/v1/segmentation/previews/{preview_id}/candidates/{candidate['candidate_id']}"
            f"/thumbnail?frame_index={frame_index}"
        ),
    }


BATCH_LIST_PAGE = 100


def list_batches(
    database: Database,
    profile_id: str,
    *,
    dataset_id: str | None = None,
    compact: bool = False,
    offset: int = 0,
    limit: int = BATCH_LIST_PAGE,
) -> list[dict]:
    """The profile's batches, newest first, of ``dataset_id`` only when
    given: ``limit`` (at most 100) from ``offset``.

    ``compact`` returns one row per batch from a single aggregate query: item,
    approval and per-status counts instead of items. Without it each batch is
    the summary detail without results.
    """
    database.get_profile(profile_id)
    page = (max(1, min(limit, BATCH_LIST_PAGE)), max(0, offset))
    if compact:
        return _compact_batches(database, profile_id, dataset_id, page)
    ids = database.list_segmentation_batch_ids(
        profile_id, dataset_id=dataset_id, limit=page[0], offset=page[1]
    )
    batches = []
    for row in ids:
        batch = get_batch(database, row["id"], profile_id, detail="summary")
        batch.pop("detail", None)
        for item in batch["items"]:
            item.pop("result", None)
        batches.append(batch)
    return batches


def _compact_batches(
    database: Database, profile_id: str, dataset_id: str | None, page: tuple[int, int]
) -> list[dict]:
    rows = database.list_segmentation_batch_overviews(
        profile_id, dataset_id=dataset_id, limit=page[0], offset=page[1]
    )
    batches = []
    for row in rows:
        counts: dict[str, int] = {}
        if row["item_count"]:
            for status in json.loads(row["statuses"]):
                counts[status] = counts.get(status, 0) + 1
        batches.append(
            {
                "id": row["id"],
                "dataset_id": row["dataset_id"],
                "fingerprint": row["fingerprint"],
                "template_id": row["template_id"],
                "created_at": row["created_at"],
                "stopped_at": row["stopped_at"],
                "group_id": row["group_id"],
                "group_index": row["group_index"],
                "group_size": row["group_size"] if row["group_id"] else None,
                "template_name": row["template_name"],
                "video_keys": json.loads(row["video_keys"]) if row["video_keys"] else [],
                "episode_min": row["episode_min"],
                "episode_max": row["episode_max"],
                "episode_count": row["episode_count"],
                "item_count": row["item_count"],
                "approved_count": row["approved_count"],
                "status_counts": counts,
            }
        )
    return batches


def batch_coverage(database: Database, profile_id: str, dataset_id: str) -> dict:
    """Episodes of the dataset already in one of the profile's batches, per camera."""
    database.get_profile(profile_id)
    rows = database.segmentation_batch_coverage(profile_id, dataset_id)
    covered: dict[str, list[int]] = {}
    for row in rows:
        covered.setdefault(row["video_key"], []).append(row["episode_index"])
    return {"dataset_id": dataset_id, "video_keys": covered}


def dataset_activity(database: Database, dataset_id: str) -> list[dict]:
    """Every active profile's template and batch counts for the dataset (read
    only: names and counts, nothing of the work itself)."""
    rows = database.segmentation_dataset_activity(dataset_id)
    return [
        {
            "profile_id": row["id"],
            "profile_name": row["name"],
            "templates": row["templates"],
            "batches": row["batches"],
            "last_batch_at": row["last_batch_at"],
        }
        for row in rows
        if row["templates"] or row["batches"]
    ]


def list_batch_exports(
    database: Database, batch_id: str, profile_id: str, *, limit: int = 20
) -> list[dict]:
    """The newest dataset-creation jobs that included this batch (alone or
    as part of its group), newest first."""
    _batch_row(database, batch_id, profile_id)
    rows = database.list_segmentation_batch_export_jobs(batch_id, profile_id, limit=limit)
    found = database.get_jobs([row["id"] for row in rows])
    return [found[row["id"]] for row in rows if row["id"] in found]


def _redetects_by_text(camera: dict, same_setup: bool) -> bool:
    return camera["camera_mode"] == "wrist" or (
        camera.get("reuse_policy") == "text_by_default" and not same_setup
    )


def reuse_warnings(template: dict, request: dict) -> list[str]:
    """Objects that cannot be carried to other episodes are reported, not hidden."""
    warnings = []
    for camera in template.get("cameras", []):
        if camera["video_key"] not in request.get("video_keys", []):
            continue
        if not _redetects_by_text(camera, request.get("same_camera_setup_confirmed", False)):
            continue
        items = [*camera.get("prompts", []), *camera.get("corrections", [])]
        objects = {item.get("object_id") for item in items}
        textual = {
            item.get("object_id")
            for item in camera.get("prompts", [])
            if item.get("text", "").strip()
        }
        fixed = {item["object_id"] for item in _fixed_prompts(camera.get("prompts", [])) if item["box"]}
        robot = {item["object_id"] for item in _robot_prompts(camera.get("prompts", []))}
        dropped = sorted(
            (value for value in objects - textual - fixed - robot if value is not None),
        )
        if dropped or (None in objects and None not in textual):
            names = ", ".join(f"객체 {value}" for value in dropped) or "번호 없는 객체"
            warnings.append(
                f"{camera['video_key']}: {names}는 텍스트 Instruction이 없어 "
                "대표 에피소드 외에는 적용되지 않습니다. 텍스트를 추가하거나, "
                "고정 카메라만 든 묶음이면 「같은 설치·화각」을 켜세요."
            )
    return warnings


def _fixed_prompts(prompts: list[dict]) -> list[dict]:
    """Each fixed (camera-attached) object as its text and Box from frame 0.

    Its Box is the same region in every episode of the camera; the Box of the
    object's text prompt wins, as in the engine.
    """
    fixed: dict[int, dict] = {}
    for prompt in prompts:
        if prompt.get("tracking") != "fixed" or prompt.get("object_id") is None:
            continue
        item = fixed.setdefault(
            prompt["object_id"],
            {
                **prompt,
                "frame_index": 0,
                "text": "",
                "confidence_threshold": None,
                "points": [],
                "box": None,
                "selected_candidates": [],
                "member_candidate_id": None,
                "anchor_sha256": None,
            },
        )
        text = (prompt.get("text") or "").strip()
        if text and not item["text"]:
            item.update(text=text, confidence_threshold=prompt.get("confidence_threshold"))
        if prompt.get("box") and (item["box"] is None or text):
            item["box"] = prompt["box"]
    # Without a Box the engine asks for one instead of dropping the object.
    return [item for item in fixed.values() if item["box"] or item["text"]]


def _robot_prompts(prompts: list[dict]) -> list[dict]:
    """Robot body and keep-model objects carry over unchanged: their masks come
    from the robot state or the model, not from a frame."""
    seen: set[int] = set()
    result = []
    for prompt in prompts:
        if prompt.get("source") not in ENGINE_SOURCES or prompt.get("object_id") in seen:
            continue
        seen.add(prompt["object_id"])
        result.append({**prompt, "frame_index": 0})
    return result


def _instantiate_camera(camera: dict, payload: BatchCreate, episode_index: int) -> dict:
    prompts = camera["prompts"]
    corrections = camera.get("corrections", [])
    manual_regions = camera.get("manual_regions", [])
    source_episode = camera.get("source_episode_index")
    if source_episode is not None and episode_index == source_episode:
        # The template was drawn on this exact video: use it unchanged.
        pass
    elif _redetects_by_text(camera, payload.same_camera_setup_confirmed):
        semantic_prompts = {}
        for prompt in prompts:
            if (
                not prompt.get("text", "").strip()
                or prompt.get("tracking") == "fixed"
                or prompt.get("source") in ENGINE_SOURCES
            ):
                continue
            identity = (
                ("object", prompt["object_id"])
                if prompt.get("object_id") is not None
                else ("text", prompt["target"], prompt["text"])
            )
            semantic_prompts.setdefault(
                identity, {**prompt, "frame_index": 0, "points": [], "box": None, "selected_candidates": [], "member_candidate_id": None}
            )
        prompts = list(semantic_prompts.values()) + _fixed_prompts(prompts) + _robot_prompts(prompts)
        corrections, manual_regions = [], []
    elif not payload.same_camera_setup_confirmed:
        raise ValueError("고정 카메라의 설치 위치와 화각이 같음을 확인하세요.")
    if episode_index != camera.get("source_episode_index"):
        # Confirmed masks belong to their episode frame.
        prompts = [
            {**p, "selected_candidates": [], "member_candidate_id": None, "anchor_sha256": None}
            for p in prompts
        ]
        prompts = [
            p for p in prompts
            if (p.get("text") or "").strip() or p.get("points") or p.get("box") or p.get("source") in ENGINE_SOURCES
        ]
        corrections = [{**c, "member_candidate_id": None} for c in corrections]
    return SegmentationSpec.model_validate(
        {
            "dataset_id": str(payload.dataset_id),
            "fingerprint": payload.fingerprint,
            "episode_index": episode_index,
            "video_key": camera["video_key"],
            "mode": camera["mode"],
            "camera_mode": camera["camera_mode"],
            "edge_margin_px": camera.get("edge_margin_px", 0),
            "render_mode": "black",
            "prompts": prompts,
            "corrections": corrections,
            "manual_regions": manual_regions,
        }
    ).model_dump(mode="json")


def create_batch(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    payload: BatchCreate,
    *,
    source=None,
    group: tuple[str, int] | None = None,
) -> dict:
    """``source``: the source the caller just loaded and verified against
    ``payload.fingerprint`` (a group's batches share one check). ``group``:
    (group id, index) of a batch made as part of a split selection."""
    from datasetui.segmentation.source import load_source

    source_given = source is not None
    profile_id = str(payload.profile_id)
    database.get_profile(profile_id)
    request_json = _json(payload.model_dump(mode="json"))
    existing = database.get_segmentation_batch_for_idempotency(
        profile_id, payload.idempotency_key
    )
    if existing:
        if existing["request_json"] != request_json:
            raise IdempotencyConflictError(payload.idempotency_key)
        dispatch_batch(
            database, dispatcher, settings, existing["id"], profile_id,
            source_checked=source_given,
        )
        return get_batch(database, existing["id"], profile_id)
    template = get_template(database, str(payload.template_id), profile_id)
    cameras = {camera["video_key"]: camera for camera in template["cameras"]}
    missing = [key for key in payload.video_keys if key not in cameras]
    if missing:
        raise RequestRefusedError(
            f"템플릿에 카메라 {', '.join(missing)}의 설정이 없습니다. "
            "2단계에서 그 카메라의 객체를 지정해 템플릿을 저장하거나 카메라 선택에서 빼세요."
        )
    if source is None:
        _, source = load_source(
            database, settings, str(payload.dataset_id), payload.fingerprint
        )
    elif source.segmentation_fingerprint != payload.fingerprint:
        raise RecipeRevisionMismatchError(str(payload.dataset_id))
    unknown = [key for key in payload.video_keys if key not in source.video_keys]
    if unknown:
        raise RequestRefusedError(
            f"원본에 없는 카메라 {', '.join(unknown)}를 선택했습니다. "
            "화면을 새로 고친 뒤 카메라를 다시 고르세요."
        )
    specs = []
    spec_bytes = 0
    total_episodes = int(source.info["total_episodes"])
    # 「YOLO로 전체 적용」 cannot leave an episode out: count every episode
    # outside the limit and refuse once, in the request's own words.
    apply_to_all = payload.idempotency_key.startswith(KEEP_APPLY_KEY_PREFIX)
    outside_limit: dict[int, int] = {}
    for episode_index in payload.episode_indices:
        if episode_index >= total_episodes:
            raise RequestRefusedError(
                f"원본에 없는 에피소드 {episode_index}를 선택했습니다(원본 에피소드 "
                f"{total_episodes:,}개). 화면을 새로 고친 뒤 에피소드를 다시 고르세요."
            )
        frame, _ = source.episode(episode_index)
        refusal = frame_limit_refusal(
            {episode_index: len(frame)}, settings.segmentation_max_frames
        )
        if refusal is not None and apply_to_all:
            outside_limit[episode_index] = len(frame)
            continue
        if refusal is not None:
            raise refusal
        for key in payload.video_keys:
            spec = _instantiate_camera(cameras[key], payload, episode_index)
            spec_bytes += len(_json(spec).encode())
            if spec_bytes > MAX_BATCH_SPEC_BYTES:
                raise RequestRefusedError(
                    "일괄 설정이 8 MiB를 초과합니다"
                    f"(에피소드 {episode_index}의 카메라 {key}까지 "
                    f"{spec_bytes / 1024 / 1024:.1f} MiB). "
                    "에피소드 또는 보정 점을 줄여 주세요."
                )
            hints = spec["prompts"] + spec["corrections"] + spec["manual_regions"]
            outside = [
                hint["frame_index"]
                for hint in hints
                if hint.get("frame_index") is not None
                and hint["frame_index"] >= len(frame)
            ]
            if outside:
                raise RequestRefusedError(
                    f"템플릿의 보정 프레임 {max(outside):,}이 에피소드 {episode_index}"
                    f"({len(frame):,}프레임, 마지막 프레임 {len(frame) - 1:,}) 범위를 "
                    "벗어납니다. 이 에피소드를 빼거나 템플릿의 보정 프레임을 앞으로 옮기세요."
                )
            specs.append(spec)
    if outside_limit:
        refusal = keep_apply_frame_limit_refusal(
            outside_limit, settings.segmentation_max_frames
        )
        if refusal is not None:
            raise refusal
    # The batch the profile made with this key meanwhile, else the new one.
    batch_id = database.create_segmentation_batch(
        batch_id=str(uuid4()),
        profile_id=profile_id,
        template_id=str(payload.template_id),
        dataset_id=str(payload.dataset_id),
        fingerprint=payload.fingerprint,
        request_json=request_json,
        template_snapshot_json=_json(template),
        idempotency_key=payload.idempotency_key,
        group_id=group[0] if group else None,
        group_index=group[1] if group else None,
        items=[(spec["episode_index"], spec["video_key"], _json(spec)) for spec in specs],
    )
    dispatch_batch(
        database, dispatcher, settings, batch_id, profile_id,
        source_checked=source_given,
    )
    return get_batch(database, batch_id, profile_id)


def create_batch_group(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    request: dict,
    *,
    group_id: str,
    source,
    on_batch=None,
) -> list[str]:
    """A prepared selection larger than one batch, as batches of whole
    episodes in episode order (at most MAX_BATCH_ITEMS videos each) that share
    ``group_id``. Each batch's key is the request key plus ":<index>", so a
    retried preparation finds the batches it already made. ``source`` was
    loaded and verified once for all of them."""
    from datasetui.segmentation.workflow_contract import group_episodes_per_batch

    episodes = sorted(request["episode_indices"])
    per_batch = group_episodes_per_batch(len(request["video_keys"]))
    chunks = [episodes[start : start + per_batch] for start in range(0, len(episodes), per_batch)]
    batch_ids = []
    for index, chunk in enumerate(chunks):
        payload = BatchCreate.model_validate(
            {
                **request,
                "episode_indices": chunk,
                "idempotency_key": f"{request['idempotency_key']}:{index}",
            }
        )
        batch = create_batch(
            database, dispatcher, settings, payload, source=source, group=(group_id, index)
        )
        batch_ids.append(batch["id"])
        if on_batch is not None:
            on_batch(index + 1, len(chunks))
    return batch_ids


def dispatch_batch(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    batch_id: str,
    profile_id: str,
    *,
    source_checked: bool = False,
) -> None:
    """``source_checked``: the caller verified the batch's source just now."""
    from datasetui.segmentation.source import load_source

    batch = _batch_row(database, batch_id, profile_id)
    try:
        if not source_checked:
            load_source(database, settings, batch["dataset_id"], batch["fingerprint"])
    except Exception:
        database.set_segmentation_batch_dispatch_error(
            batch_id, "원본이 변경되었거나 사용할 수 없어 작업을 등록하지 않았습니다."
        )
        raise
    for row in _item_rows(database, batch_id):
        if not row["preview_id"] and _batch_stopped(database, batch_id):
            break  # "묶음 중지" arrived while the items were being registered
        try:
            if row["preview_id"]:
                job = database.get_job(row["preview_id"])
            else:
                job, _ = database.create_job(
                    kind="segmentation.preview",
                    queue_name=job_queue(
                        "segmentation.preview", {"spec": json.loads(row["spec_json"])}
                    ),
                    profile_id=profile_id,
                    payload={"spec": json.loads(row["spec_json"])},
                    idempotency_key=f"seg-batch:{batch_id}:{row['id']}",
                )
                database.bind_segmentation_item_first_preview(row["id"], job["id"])
                # Another request may have bound a corrected preview meanwhile.
                current = database.get_segmentation_item_preview(row["id"])
                if current["preview_id"] != job["id"]:
                    continue
            if job["status"] == "queued":
                # Durable uncertainty marker closes the crash window between
                # storing an RQ id and actually sending it to Redis.
                database.record_dispatch_error(job["id"], "Unable to dispatch job")
                dispatch_registered_job(database, dispatcher, settings, job)
            database.clear_segmentation_item_dispatch_error(row["id"])
        except Exception:
            database.set_segmentation_item_dispatch_error(
                row["id"],
                "작업 등록을 완료하지 못했습니다. 재시도하면 기존 작업을 이어서 등록합니다.",
            )


def _batch_stopped(database: Database, batch_id: str) -> bool:
    row = database.get_segmentation_batch_stop(batch_id)
    return row is not None and row["stopped_at"] is not None


def resume_batch(database: Database, batch_id: str, profile_id: str) -> None:
    """The owner retries a stopped batch: items not yet registered are queued
    again, and server recovery no longer waits out earlier failed attempts."""
    _batch_row(database, batch_id, profile_id)
    database.resume_segmentation_batch(batch_id, profile_id)


def rerun_stopped_items(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    batch_id: str,
    profile_id: str,
) -> int:
    """"중지된 항목 다시 실행" (the owner, after a confirmation): each item whose
    bound preview was cancelled gets a new preview with that preview's request,
    bound in its place. The cancelled preview stays in the job history; other
    items are left as they are. Clicking twice binds the same new preview."""
    return rerun_items(database, dispatcher, settings, batch_id, profile_id)


# Preview outcomes "다시 실행" replaces with a new preview of the same request.
RERUNNABLE_STATUSES = frozenset({"failed", "cancelled", "interrupted"})


def rerun_items(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    batch_id: str,
    profile_id: str,
    *,
    item_ids: list[str] | None = None,
    statuses: frozenset[str] = frozenset({"cancelled"}),
) -> int:
    """Bind a new preview with the same request to each item (of
    ``item_ids``, or every item) whose bound preview ended in ``statuses``.
    Without ``item_ids`` (every stopped item) a stopped batch also resumes.
    The old previews stay in the job history; other items are left as they
    are, and clicking twice binds the same new preview."""
    batch = _batch_row(database, batch_id, profile_id)
    _require_registered_source(database, batch)
    if item_ids is None:
        resume_batch(database, batch_id, profile_id)
    items = _item_rows(database, batch_id)
    wanted = None if item_ids is None else set(item_ids)
    if wanted is not None and not wanted <= {row["id"] for row in items}:
        raise FileNotFoundError("검토 항목을 찾을 수 없습니다.")
    rows = [
        row
        for row in items
        if row["preview_id"] and (wanted is None or row["id"] in wanted)
    ]
    stopped = {
        job_id: job
        for job_id, job in database.get_jobs([row["preview_id"] for row in rows]).items()
        if job["status"] in statuses
    }
    rerun = 0
    for row in rows:
        previous = stopped.get(row["preview_id"])
        if previous is None:
            continue
        job, _ = database.create_job(
            kind="segmentation.preview",
            # Routed again by kind and payload, so a re-render goes to
            # "io-rerender".
            queue_name=job_queue("segmentation.preview", previous["payload"]),
            profile_id=profile_id,
            payload=previous["payload"],
            # Within the batch's key range (folded with it), one per stopped preview.
            idempotency_key=f"seg-batch:{batch_id}:{row['id']}:{previous['id']}",
        )
        # Same reset as binding a preview; an unfinished preview had no approval.
        rerun += database.replace_segmentation_item_preview(
            row["id"], job["id"], previous_preview_id=previous["id"]
        )
    dispatch_batch(database, dispatcher, settings, batch_id, profile_id)
    return rerun


def cancel_batch(
    database: Database, dispatcher: QueueDispatcher, batch_id: str, profile_id: str
) -> dict:
    """"묶음 중지": queued previews of the batch become cancelled, a running one
    gets the usual safe stop request and items not yet registered stay
    unregistered. Finished previews, approvals and the batch are kept."""
    from datasetui.database import JobCancellationConflictError, JobNotFoundError

    _batch_row(database, batch_id, profile_id)
    rows = database.stop_segmentation_batch(batch_id, profile_id)
    cancelled = stopping = 0
    for row in rows:
        try:
            job = database.request_job_cancellation(row["id"], profile_id=profile_id)
        except (JobCancellationConflictError, JobNotFoundError):
            continue  # finished in the meantime
        if job["status"] != "cancelled":
            stopping += 1
            continue
        cancelled += 1
        if job["rq_job_id"]:
            try:
                dispatcher.remove_pending(
                    rq_job_id=job["rq_job_id"], queue_name=job["queue_name"]
                )
            except Exception:
                # The worker skips a cancelled job it still receives.
                LOG.warning("cancelled batch preview %s stays in its RQ queue", job["id"])
    return {"cancelled": cancelled, "stopping": stopping}


def recover_segmentation_batches(
    database: Database, dispatcher: QueueDispatcher, settings: Settings
) -> None:
    """Queue the items a server restart or queue outage left unqueued.

    A batch that still has such items after an attempt waits longer before the
    next one (RECOVERY_BACKOFF_SECONDS), so a source that changed or went
    missing is not re-checked every few seconds and does not hold back other
    batches. A batch whose registry record already shows a changed source is
    not attempted at all; its screen shows the source as changed. The owner's
    retry (resume_batch) starts again at once.
    """
    rows = database.list_segmentation_batches_to_recover()
    for row in rows:
        try:
            dispatch_batch(database, dispatcher, settings, row["id"], row["profile_id"])
        except Exception:
            LOG.warning("Segmentation batch recovery delayed for %s", row["id"])
        _record_recovery_attempt(database, row["id"])


def _record_recovery_attempt(database: Database, batch_id: str) -> None:
    """Clear the failure count once nothing is left to queue; otherwise count
    the failure and set when the next attempt may start. The wait follows the
    count stored when the attempt ends (SQLite evaluates the CASE on the row's
    value before the update), so an owner's retry during the attempt starts the
    waits again from the shortest."""
    now = datetime.now(timezone.utc)
    retry_at = [
        (now + timedelta(seconds=delay)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        for delay in RECOVERY_BACKOFF_SECONDS
    ]
    # Waits by failure count: 0 -> 5 s, 1 -> 1 min, more -> 10 min.
    database.record_segmentation_recovery_attempt(batch_id, retry_at)


def _owned_item(database: Database, batch_id: str, item_id: str, profile_id: str):
    batch = _batch_row(database, batch_id, profile_id)
    row = database.get_segmentation_batch_item(item_id, batch_id)
    if row is None:
        raise FileNotFoundError("검토 항목을 찾을 수 없습니다.")
    return batch, row


def _matching_preview(
    database: Database, batch, item, preview_id: str, profile_id: str
):
    from datasetui.segmentation.preview import effective_preview_job

    job = database.get_job(preview_id)
    # Selection-token previews resolve their full fingerprint in the worker;
    # compare that verified identity, never the unresolved request field.
    spec = effective_preview_job(job)["payload"].get("spec", {})
    pending = spec.get("fingerprint") is None and job["status"] in {"queued", "running"}
    if (
        job["kind"] != "segmentation.preview"
        or job["profile_id"] != profile_id
        or spec.get("dataset_id") != batch["dataset_id"]
        or (not pending and spec.get("fingerprint") != batch["fingerprint"])
        or spec.get("episode_index") != item["episode_index"]
        or spec.get("video_key") != item["video_key"]
    ):
        raise ValueError("동일 프로필·원본·에피소드·카메라의 미리보기가 필요합니다.")
    return job


def _require_registered_source(database: Database, batch) -> None:
    """Refuse a batch whose source the registry no longer offers as it was.

    Reads no file: requests check the registry and leave content hashing to
    the job that reads the source. Older batches without a recorded registry
    fingerprint are compared by their jobs only.
    """
    from datasetui.segmentation.source import require_ready

    record = require_ready(database, batch["dataset_id"])
    expected = batch["source_registry_fingerprint"]
    if expected is not None and record["fingerprint"] != expected:
        raise RecipeRevisionMismatchError(batch["dataset_id"])


def bind_preview(
    database: Database,
    settings: Settings,
    batch_id: str,
    item_id: str,
    profile_id: str,
    preview_id: str,
    *,
    detail: str = "full",
) -> dict:
    """``detail="summary"`` answers with the summary batch (a loop binding
    previews to many items reads the full batch once at its end)."""
    batch, item = _owned_item(database, batch_id, item_id, profile_id)
    # Binding stores a reference only; export verifies the source content.
    _require_registered_source(database, batch)
    job = _matching_preview(database, batch, item, preview_id, profile_id)
    if job["status"] not in {"queued", "running", "succeeded"}:
        raise ValueError("취소되거나 실패한 미리보기는 연결할 수 없습니다.")
    database.bind_segmentation_item_preview(item_id, preview_id)
    return get_batch(database, batch_id, profile_id, detail=detail)


def invalidate_item(
    database: Database, batch_id: str, item_id: str, profile_id: str
) -> dict:
    _owned_item(database, batch_id, item_id, profile_id)
    database.invalidate_segmentation_item(item_id)
    return get_batch(database, batch_id, profile_id)


def approve_item(
    database: Database,
    settings: Settings,
    batch_id: str,
    item_id: str,
    profile_id: str,
    recipe_hash: str,
    *,
    detail: str = "full",
) -> dict:
    """``detail="summary"`` answers with the summary batch (bulk approval)."""
    from datasetui.segmentation.preview import verified_preview

    batch, item = _owned_item(database, batch_id, item_id, profile_id)
    if not item["preview_id"]:
        raise ValueError("완료된 미리보기가 필요합니다.")
    _matching_preview(database, batch, item, item["preview_id"], profile_id)
    # Batch export re-verifies the complete source before any output is written.
    _, result = verified_preview(
        database, settings, item["preview_id"], verify_source=False
    )
    if result.get("selection_required"):
        raise ValueError(
            "보존할 객체 후보를 명시적으로 선택하고 새 미리보기를 검토하세요."
        )
    if result.get("review_blocked"):
        raise ValueError(
            "영상 전체에서 대상 영역이 비어 있습니다. 프롬프트를 보정하세요."
        )
    if result["recipe_hash"] != recipe_hash:
        raise ValueError("현재 미리보기 설정을 확인하세요.")
    token = secrets.token_hex(32)
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    updated = database.approve_segmentation_item(
        item_id,
        item["preview_id"],
        recipe_hash=recipe_hash,
        artifact_fingerprint=result["artifact_fingerprint"],
        token_hash=token_hash,
    )
    if updated != 1:
        raise ValueError("검토 중 미리보기가 변경되었습니다. 다시 확인하세요.")
    return {
        "batch": get_batch(database, batch_id, profile_id, detail=detail),
        "approval_token": token,
    }


def verify_batch_approvals(
    database: Database,
    settings: Settings,
    batch_id: str,
    profile_id: str,
    *,
    verify_files: bool = True,
    on_progress: ProgressCallback | None = None,
    approved_only: bool = False,
    check_source: bool = True,
    recorded: frozenset[str] | None = None,
) -> tuple[list[str], list[str]]:
    """Preview ids and approval hashes of a batch whose every item is approved.

    ``verify_files=False`` (the export request) checks the recorded approvals,
    previews and registry only, so the request returns at once; the export
    job repeats every check with the source content and the preview files
    (``verify_files=True``) before it reads them. ``on_progress`` receives
    stage ``verify`` while the job hashes the source and the previews.

    ``approved_only`` (an explicit export option) keeps only the episodes
    whose every camera item is approved by get_batch's rule and returns empty
    lists when there is none; the kept items get every check above.
    ``recorded`` (the job of such an export) holds the preview ids the request
    selected: exactly the batch's items bound to them get every check, so an
    episode approved while the job waited is not added, and a revoked approval
    still fails. ``check_source=False``: the caller hashes the source itself
    (a group export hashes it once for all of its batches).
    """
    from datasetui.content_integrity import tree_fingerprints
    from datasetui.segmentation.preview import preview_directory, verified_preview
    from datasetui.segmentation.source import load_source

    batch = _batch_row(database, batch_id, profile_id)

    def hashed(done: int, total: int) -> None:
        report_progress(
            on_progress,
            stage="verify",
            completed=done,
            total=total,
            unit="bytes",
            current_item="원본 전체 내용 확인",
        )

    if verify_files and check_source:
        load_source(
            database,
            settings,
            batch["dataset_id"],
            batch["fingerprint"],
            on_bytes=hashed,
        )
    elif not verify_files:
        _require_registered_source(database, batch)
    items = _item_rows(database, batch_id)
    request = json.loads(batch["request_json"])
    expected = {
        (episode, key)
        for episode in request["episode_indices"]
        for key in request["video_keys"]
    }
    if (
        not items
        or {(item["episode_index"], item["video_key"]) for item in items} != expected
    ):
        raise ValueError("원래 선택한 모든 에피소드·카메라가 필요합니다.")
    selected = items
    if recorded is not None:
        selected = [item for item in items if item["preview_id"] in recorded]
    elif approved_only:
        jobs = database.get_jobs([item["preview_id"] for item in items if item["preview_id"]])
        incomplete = {
            item["episode_index"]
            for item in items
            if not _item_approved(item, jobs.get(item["preview_id"]) if item["preview_id"] else None)
        }
        selected = [item for item in items if item["episode_index"] not in incomplete]
    preview_ids, approval_hashes = [], []
    # The previews' files, several previews at once (DATASETUI_HASH_PROCESSES);
    # each fingerprint is taken in item order in the loop below.
    fingerprints = (
        tree_fingerprints(
            [
                preview_directory(settings, item["preview_id"])
                for item in selected
                if item["preview_id"]
            ],
            reuse_file_digests=True,
        )
        if verify_files
        else None
    )
    try:
        for position, item in enumerate(selected):
            if not item["approved_at"] or not item["preview_id"]:
                raise ValueError(
                    "내보내기 등록 후 승인이 해제된 영상이 있습니다. 다시 승인해 새 작업을 등록하세요."
                    if recorded is not None
                    else "선택한 모든 결과를 검토하고 승인하세요. 누락 항목은 자동으로 제외하지 않습니다."
                )
            _matching_preview(database, batch, item, item["preview_id"], profile_id)
            _, result = verified_preview(
                database,
                settings,
                item["preview_id"],
                verify_source=False,
                verify_artifacts=verify_files,
                artifact_fingerprint=(
                    None if fingerprints is None else partial(next, fingerprints)
                ),
            )
            report_progress(
                on_progress,
                stage="verify",
                completed=position + 1,
                total=len(selected),
                unit="items",
                current_item="승인된 미리보기 확인",
            )
            if (
                result.get("selection_required")
                or result.get("review_blocked")
                or not item["approved_token_hash"]
                or result["recipe_hash"] != item["approved_recipe_hash"]
                or result["artifact_fingerprint"] != item["approved_artifact_fingerprint"]
            ):
                raise ValueError(
                    "미리보기 또는 승인이 변경되었습니다. 전체 선택을 다시 검토하세요."
                )
            preview_ids.append(item["preview_id"])
            approval_hashes.append(item["approved_token_hash"])
    finally:
        if fingerprints is not None:
            fingerprints.close()  # a failed check stops the hashes still waiting
    if verify_files and check_source:
        load_source(database, settings, batch["dataset_id"], batch["fingerprint"])
    fields = (
        "id",
        "preview_id",
        "approved_recipe_hash",
        "approved_artifact_fingerprint",
        "approved_token_hash",
        "approved_at",
    )
    if [
        tuple(row[key] for key in fields) for row in _item_rows(database, batch_id)
    ] != [tuple(row[key] for key in fields) for row in items]:
        raise ValueError("검증 중 검토 항목이 변경되었습니다. 다시 확인하세요.")
    return preview_ids, approval_hashes


def group_batch_ids(database: Database, group_id: str, profile_id: str) -> list[str]:
    """The group's batches in episode order."""
    database.get_profile(profile_id)
    rows = database.list_segmentation_group_batch_ids(group_id, profile_id)
    if not rows:
        raise FileNotFoundError("일괄 작업 그룹을 찾을 수 없습니다.")
    return [row["id"] for row in rows]


def verify_export_selection(
    database: Database,
    settings: Settings,
    batch_ids: list[str],
    profile_id: str,
    *,
    verify_files: bool,
    approved_only: bool = False,
    on_progress: ProgressCallback | None = None,
    recorded: frozenset[str] | None = None,
) -> tuple[list[str], list[str]]:
    """verify_batch_approvals over one batch or a group's batches, as one
    selection: the shared source is hashed once before and once after."""
    from datasetui.segmentation.source import load_source

    if len(batch_ids) == 1:
        preview_ids, hashes = verify_batch_approvals(
            database, settings, batch_ids[0], profile_id,
            verify_files=verify_files, on_progress=on_progress, approved_only=approved_only,
            recorded=recorded,
        )
    else:
        batches = [_batch_row(database, batch_id, profile_id) for batch_id in batch_ids]
        if len({(batch["dataset_id"], batch["fingerprint"]) for batch in batches}) != 1:
            raise ValueError("그룹의 묶음이 같은 원본에서 만들어지지 않았습니다.")
        first = batches[0]

        def hashed(done: int, total: int) -> None:
            report_progress(
                on_progress, stage="verify", completed=done, total=total,
                unit="bytes", current_item="원본 전체 내용 확인",
            )

        if verify_files:
            load_source(database, settings, first["dataset_id"], first["fingerprint"], on_bytes=hashed)
        preview_ids, hashes = [], []
        for batch_id in batch_ids:
            ids, values = verify_batch_approvals(
                database, settings, batch_id, profile_id,
                verify_files=verify_files, on_progress=on_progress,
                approved_only=approved_only, check_source=False, recorded=recorded,
            )
            preview_ids += ids
            hashes += values
        if verify_files:
            load_source(database, settings, first["dataset_id"], first["fingerprint"])
    # A recorded selection that is gone is a change (verify_batch_export says so).
    if not preview_ids and recorded is None:
        raise ValueError(
            "모든 카메라가 승인된 에피소드가 없습니다. 승인한 뒤 다시 시도하세요."
        )
    return preview_ids, hashes


def verify_batch_export(
    database: Database,
    settings: Settings,
    payload: dict,
    *,
    on_progress: ProgressCallback | None = None,
) -> list[str]:
    parsed = BatchExportPayload.model_validate(payload)
    profile_id = str(parsed.profile_id)
    if parsed.group_id is not None:
        # The group as it is now must still be the group the request listed.
        batch_ids = group_batch_ids(database, str(parsed.group_id), profile_id)
        if batch_ids != [str(value) for value in parsed.batch_ids or []]:
            raise ValueError(
                "내보내기 등록 후 그룹의 묶음이 바뀌었습니다. 다시 등록하세요."
            )
    else:
        batch_ids = [str(parsed.batch_id)]
    expected = ([str(value) for value in parsed.preview_ids], list(parsed.approval_hashes))
    # An approved-only export keeps the selection it was registered with:
    # episodes approved while the job waits are left for a later export.
    recorded = frozenset(expected[0]) if parsed.approved_only else None
    # The recorded approvals first (no file is read), so a change fails
    # before the source and every preview are hashed; then with the files.
    for verify_files in (False, True):
        preview_ids, hashes = verify_export_selection(
            database,
            settings,
            batch_ids,
            profile_id,
            verify_files=verify_files,
            approved_only=parsed.approved_only,
            on_progress=on_progress if verify_files else None,
            recorded=recorded,
        )
        if (preview_ids, hashes) != expected:
            raise ValueError(
                "내보내기 등록 후 검토 항목이 변경되었습니다. 다시 승인해 새 작업을 등록하세요."
            )
    return expected[0]
