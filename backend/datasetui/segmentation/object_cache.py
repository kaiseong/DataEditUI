"""Per-object tracks, reused across previews of one episode camera.

The engine tracks every SAM object in its own session and a robot body object
is rendered from the robot state, so an episode result is the union of its
objects' tracks. Each object's track is cached under the cache root, keyed by
everything its engine sees for it. After a correction, a new preview tracks
only the objects whose inputs changed and reuses the rest.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.segmentation.errors import SegmentationError, SegmentationGuidanceError

POLICY = "object-track-cache-v2"
# SAM tracks keyed by the clip's source video bytes and range instead of the
# whole dataset's fingerprint: a change to any other file of the dataset does
# not invalidate them. Stored POLICY entries are read too.
VIDEO_POLICY = "object-track-cache-v3"
ROBOT_POLICY = "robot-track-cache-v1"
KEEP_POLICY = "keep-model-track-cache-v1"
# Entries kept, least recently used first to go. A 32-episode x 3-camera batch
# with 5 objects is 480 entries (about 70 MB each); adding one object to such a
# batch must not evict the tracks it is about to reuse.
MAX_ENTRIES = 2000
# Prompt fields that only decide how proposals are chosen or shown, never the tracks.
_NOT_TRACK_INPUTS = ("auto_select",)
_TARGETS = ("protect", "replace")
_RUN_KEYS = (
    "candidates", "candidate_fallbacks", "anchor_checks", "prompt_count", "session_count", "review_frames",
    "chosen_confirmation",
)
SAM_KIND, ROBOT_KIND, KEEP_KIND = "sam", "robot_body", "keep_model"
ENGINE_KINDS = (ROBOT_KIND, KEEP_KIND)
# Bytes and file count of an entry, written with it. Entries without it
# and preview folders are measured by a stat-only walk instead.
USAGE_FILE = ".usage.json"
USAGE_REPORT_SECONDS = 600
# Walking time a usage report may spend on folders without a usage record; the
# rest are reported as not yet measured and walked in later reports.
USAGE_WALK_SECONDS = 2.0

LOG = logging.getLogger(__name__)
_usage_reported: dict[str, float] = {}
# Walked bytes per folder, once per process: stored tracks and published
# previews are not changed afterwards.
_walked_bytes: dict[str, int] = {}


# Single-frame sample tracks, apart from the episode tracks so that
# samples never evict the tracks a batch is about to reuse. One frame each.
SAMPLE_POLICY = "sample-track-cache-v1"
SAMPLE_MAX_ENTRIES = 2000


def cache_root(settings: Settings) -> Path:
    return settings.cache_root / "segmentation-tracks"


def sample_cache_root(settings: Settings) -> Path:
    return settings.cache_root / "segmentation-sample-tracks"


def is_robot_prompt(item: dict[str, Any]) -> bool:
    return item.get("source") == ROBOT_KIND


def is_keep_prompt(item: dict[str, Any]) -> bool:
    return item.get("source") == KEEP_KIND


def is_engine_prompt(item: dict[str, Any]) -> bool:
    return item.get("source") in ENGINE_KINDS


def object_keys(
    settings: Settings,
    identity: dict[str, Any],
    prompts: list[dict[str, Any]],
    robot_identity=None,
    video_identity: dict[str, Any] | None = None,
    keep_identity=None,
):
    """[(object_id, prompts, key, kind)] per object, or None if a SAM prompt has no object.

    `robot_identity(items)` returns what the robot engine's result depends on
    (calibration digest, URDF digest, fusion policy) for one robot object.
    `video_identity` (source video sha256, clip start, frame count, fps,
    mixed_spatial) is what the SAM engine sees besides the prompts; with it,
    SAM keys use VIDEO_POLICY instead of `identity`. Robot keys always use
    `identity`: the robot engine also reads the episode's state data.
    `keep_identity(items)` returns what a keep-model object depends on (the
    model's weights digest and the inference policy); its key uses `identity`.
    """
    from datasetui.segmentation.engine import (
        CHOSEN_CONFIRMATION_POLICY,
        DETECTION_BATCH_FRAMES,
        SAM3_UPSTREAM_COMMIT,
        confirm_chosen,
        confirms_chosen,
    )
    from datasetui.segmentation.preview import canonical_hash

    groups: dict[int, list[dict[str, Any]]] = {}
    for item in prompts:
        item = {key: value for key, value in item.items() if key not in _NOT_TRACK_INPUTS}
        if item.get("object_id") is None:
            if any(is_engine_prompt(other) for other in prompts):
                raise SegmentationGuidanceError("로봇 몸체·YOLO 보존 모델 객체와 함께 쓰는 객체에는 번호가 필요합니다.")
            return None
        groups.setdefault(int(item["object_id"]), []).append(item)
    checkpoint = settings.sam3_checkpoint_sha256.strip().lower()
    base = {
        **(
            {"policy": VIDEO_POLICY, **video_identity}
            if video_identity is not None
            else {"policy": POLICY, **identity}
        ),
        "checkpoint_sha256": checkpoint,
        "upstream_commit": SAM3_UPSTREAM_COMMIT,
        "detection_batch_frames": DETECTION_BATCH_FRAMES,
    }
    entries = []
    for object_id, items in groups.items():
        if all(is_robot_prompt(item) for item in items):
            if robot_identity is None:
                raise SegmentationError("robot body objects need a robot identity")
            key = canonical_hash(
                {
                    "policy": ROBOT_POLICY,
                    **identity,
                    "checkpoint_sha256": checkpoint,
                    "upstream_commit": SAM3_UPSTREAM_COMMIT,
                    **robot_identity(items),
                    "prompts": items,
                }
            )
            entries.append((object_id, items, key, ROBOT_KIND))
        elif any(is_robot_prompt(item) for item in items):
            raise SegmentationGuidanceError("로봇 몸체 객체에는 SAM 지시를 함께 쓸 수 없습니다.")
        elif all(is_keep_prompt(item) for item in items):
            if keep_identity is None:
                raise SegmentationError("keep-model objects need a model identity")
            key = canonical_hash({"policy": KEEP_POLICY, **identity, **keep_identity(items), "prompts": items})
            entries.append((object_id, items, key, KEEP_KIND))
        elif any(is_keep_prompt(item) for item in items):
            raise SegmentationGuidanceError("YOLO 보존 모델 객체에는 SAM 지시를 함께 쓸 수 없습니다.")
        else:
            # Chosen members confirmed from the prompt frame (engine switch):
            # only these objects get another key, so tracks made without it are
            # not reused for them; with the switch off no key contains it.
            confirm = {"chosen_confirmation": CHOSEN_CONFIRMATION_POLICY} if confirm_chosen() and confirms_chosen(items) else {}
            entries.append((object_id, items, canonical_hash({**base, **confirm, "prompts": items}), SAM_KIND))
    # robot and keep-model objects first: their models' activations are freed before the video predictor allocates
    entries.sort(key=lambda entry: entry[3] not in ENGINE_KINDS)
    return entries


def propagate_objects(
    settings: Settings,
    segmenter: Any,
    *,
    identity: dict[str, Any],
    video_path: Path,
    prompts: list[dict[str, Any]],
    frame_count: int,
    output_dir: Path,
    check_lease: Callable[[], None],
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    robot_tracker: Callable[..., dict[str, Any]] | None = None,
    robot_identity: Callable[[list[dict[str, Any]]], dict[str, Any]] | None = None,
    video_identity: dict[str, Any] | None = None,
    root: Path | None = None,
    keep: int | None = None,
    grounding_masks: bool = False,
    keep_tracker: Callable[..., dict[str, Any]] | None = None,
    keep_identity: Callable[[list[dict[str, Any]]], dict[str, Any]] | None = None,
    start_anchors: Callable[[list[dict[str, Any]]], tuple[list[dict[str, Any]], dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Same result as `segmenter.propagate` over all prompts, object by object.

    `robot_tracker(prompts=items, output_dir=staging)` produces a robot body object's track,
    `keep_tracker(prompts=items, output_dir=staging)` a keep-model object's.
    With `video_identity`, new SAM tracks are stored under VIDEO_POLICY keys and
    a track stored earlier under the POLICY key of `identity` is reused as is.
    `root` and `keep` choose another cache (samples) and its entry count;
    `grounding_masks` also copies the engine's grounding-*.png (a sample's
    candidates are found again from them).
    `start_anchors(prompts) -> (prompts, {digest: mask})` runs after the robot
    and keep-model objects and before the SAM objects: it may give SAM objects
    a start mask (an anchor held in memory, start_masks.py); their keys then
    follow the returned prompts.
    """
    from datasetui.segmentation.engine import engine_progress

    entries = object_keys(settings, identity, prompts, robot_identity, video_identity, keep_identity)
    if entries is None:
        return segmenter.propagate(
            video_path=video_path,
            prompts=prompts,
            frame_count=frame_count,
            output_dir=output_dir,
            check_lease=check_lease,
            **engine_progress(segmenter, on_progress),
        )
    if any(kind == ROBOT_KIND for *_, kind in entries) and robot_tracker is None:
        raise SegmentationError("robot body objects need a tracker")
    if any(kind == KEEP_KIND for *_, kind in entries) and keep_tracker is None:
        raise SegmentationError("keep-model objects need a tracker")
    # Episode previews report the disk usage; a sample (own root) never waits for it.
    report_usage = root is None
    root = root or cache_root(settings)
    root.mkdir(parents=True, exist_ok=True)

    def stored(key):
        return (root / key / "provenance.json").is_file()

    def resolved(entries, prompts):
        if video_identity is None:
            return entries
        legacy = {
            object_id: key
            for object_id, _, key, _ in object_keys(
                settings, identity, [item for item in prompts if not is_engine_prompt(item)]
            )
            or []
        }
        return [
            (object_id, items, legacy[object_id], kind)
            if kind == SAM_KIND and not stored(key) and stored(legacy.get(object_id, "-"))
            else (object_id, items, key, kind)
            for object_id, items, key, kind in entries
        ]

    entries = resolved(entries, prompts)
    missing = [entry for entry in entries if not stored(entry[2])]
    anchor_masks: dict[str, Any] = {}
    if start_anchors is not None:
        engine_missing = [entry for entry in missing if entry[3] in ENGINE_KINDS]
        _track(engine_missing, len(entries) - len(missing), segmenter, video_path, frame_count, root,
               check_lease, on_progress, robot_tracker, keep_tracker, {})
        prompts, anchor_masks = start_anchors(prompts)
        entries = resolved(
            object_keys(settings, identity, prompts, robot_identity, video_identity, keep_identity), prompts
        )
        sam_missing = [entry for entry in entries if entry[3] == SAM_KIND and not stored(entry[2])]
        _track(sam_missing, len(entries) - len(engine_missing) - len(sam_missing), segmenter, video_path,
               frame_count, root, check_lease, on_progress, robot_tracker, keep_tracker, anchor_masks)
        missing = engine_missing + sam_missing
    else:
        _track(missing, len(entries) - len(missing), segmenter, video_path, frame_count, root,
               check_lease, on_progress, robot_tracker, keep_tracker, {})
    provenance = _assemble(root, entries, frame_count, output_dir, check_lease, grounding_masks)
    provenance["object_cache"] = {
        "policy": VIDEO_POLICY if video_identity is not None else POLICY,
        "tracked": [entry[0] for entry in missing],
        "reused": [entry[0] for entry in entries if entry not in missing],
    }
    robot_objects = [entry[0] for entry in entries if entry[3] == ROBOT_KIND]
    if robot_objects:
        provenance["object_cache"]["robot_objects"] = robot_objects
    keep_objects = [entry[0] for entry in entries if entry[3] == KEEP_KIND]
    if keep_objects:
        provenance["object_cache"]["keep_model_objects"] = keep_objects
    provenance["prompt_count"] = len(prompts)
    if keep is None:
        keep = int(getattr(settings, "segmentation_track_cache_entries", MAX_ENTRIES))
    _prune(root, keep)
    if report_usage:
        _report_usage(settings, root)
    return provenance


def _track(missing, reused, segmenter, video_path, frame_count, root, check_lease, on_progress,
           robot_tracker, keep_tracker, anchor_masks) -> None:
    """Run and store the objects without a stored track."""
    from datasetui.segmentation.engine import engine_progress

    for number, (object_id, items, key, kind) in enumerate(missing, start=1):
        if on_progress is not None:
            label = {ROBOT_KIND: "로봇 몸체", KEEP_KIND: "YOLO 보존 모델"}.get(kind, "추적")
            on_progress(
                {
                    "stage": "segment",
                    "completed": 0,
                    "total": 0,
                    "unit": "items",
                    "current_item": f"객체 {number}/{len(missing)} {label} · {reused}개 재사용",
                }
            )
        staging = Path(tempfile.mkdtemp(prefix=".track-", dir=root))
        try:
            if kind == ROBOT_KIND:
                provenance = robot_tracker(prompts=items, output_dir=staging)
            elif kind == KEEP_KIND:
                provenance = keep_tracker(prompts=items, output_dir=staging)
            else:
                # Only the start masks this object names; without any, the
                # engine is called without the argument.
                named = {item.get("anchor_sha256") for item in items}
                masks = {digest: mask for digest, mask in anchor_masks.items() if digest in named}
                provenance = segmenter.propagate(
                    video_path=video_path,
                    prompts=items,
                    frame_count=frame_count,
                    output_dir=staging,
                    check_lease=check_lease,
                    **engine_progress(segmenter, on_progress),
                    **({"anchor_masks": masks} if masks else {}),
                )
            if not isinstance(provenance, dict) or "candidates" not in provenance:
                raise SegmentationError("Segmentation engine returned invalid provenance")
            (staging / "provenance.json").write_text(json.dumps(provenance), encoding="utf-8")
            _record_usage(staging)
            check_lease()
            try:
                staging.rename(root / key)
            except OSError:
                if not (root / key / "provenance.json").is_file():
                    raise
        finally:
            if staging.exists():
                shutil.rmtree(staging)


def _assemble(
    root: Path, entries, frame_count: int, output_dir: Path, check_lease, grounding_masks: bool = False
) -> dict[str, Any]:
    """Union of the objects' tracks in the layout one engine run writes."""
    from datasetui.segmentation.engine import chosen_confirmation_policy

    runs = []
    for _, _, key, kind in entries:
        directory = root / key
        os.utime(directory)
        runs.append((directory, json.loads((directory / "provenance.json").read_text(encoding="utf-8")), kind))
    width = int(runs[0][1]["dimensions"]["width"])
    height = int(runs[0][1]["dimensions"]["height"])
    instances = output_dir / "instances"
    instances.mkdir(exist_ok=True)
    candidates, fallbacks, checks, reviews, scores, chosen = [], [], [], [], {}, []
    for directory, provenance, _ in runs:
        for candidate in provenance["candidates"]:
            name = candidate["candidate_id"]
            shutil.copytree(directory / "instances" / name, instances / name)
            artifact = directory / candidate["artifact_name"]
            if artifact.is_file():
                shutil.copyfile(artifact, output_dir / candidate["artifact_name"])
            candidates.append(candidate)
        if grounding_masks:
            for grounding in sorted(directory.glob("grounding-*.png")):
                shutil.copyfile(grounding, output_dir / grounding.name)
        fallbacks += provenance.get("candidate_fallbacks", [])
        checks += provenance.get("anchor_checks", [])
        reviews += provenance.get("review_frames", [])
        chosen += (provenance.get("chosen_confirmation") or {}).get("objects", [])
        score_file = directory / "scores.json"
        if score_file.is_file():
            scores.update(json.loads(score_file.read_text(encoding="utf-8")).get("candidates", {}))
    for target in _TARGETS:
        (output_dir / target).mkdir(exist_ok=True)
    for frame in range(frame_count):
        check_lease()
        for target in _TARGETS:
            if len(runs) == 1:
                # One object: its masks are the union. Copy bytes instead of re-encoding;
                # a copy, not a hard link, because later stages rewrite these files in place.
                shutil.copyfile(runs[0][0] / target / f"{frame:06d}.png", output_dir / target / f"{frame:06d}.png")
                continue
            union = np.zeros((height, width), dtype=bool)
            for directory, _, _ in runs:
                with Image.open(directory / target / f"{frame:06d}.png") as image:
                    union |= np.asarray(image) > 0
            Image.fromarray(union.astype(np.uint8) * 255, mode="L").save(
                output_dir / target / f"{frame:06d}.png", compress_level=1
            )
    (output_dir / "scores.json").write_text(
        json.dumps({"frame_count": frame_count, "candidates": scores}, separators=(",", ":")),
        encoding="utf-8",
    )
    # The merged run describes the SAM engine when one took part, else the robot engine.
    primary = next((run for run in runs if run[2] == SAM_KIND), runs[0])
    first = {key: value for key, value in primary[1].items() if key not in _RUN_KEYS}
    keep_runs = [provenance for _, provenance, kind in runs if kind == KEEP_KIND]
    if keep_runs:
        first["keep_model"] = {
            "engine": keep_runs[0].get("engine"),
            "models": sorted({str(run.get("model_id")) for run in keep_runs}),
            "frame_confidence_mean": keep_runs[0].get("frame_confidence_mean"),
            "low_confidence_frames": sum(int(run.get("low_confidence_frames", 0)) for run in keep_runs),
        }
    robot_runs = [provenance for _, provenance, kind in runs if kind == ROBOT_KIND]
    if robot_runs:
        first["robot_body"] = {
            "engine": robot_runs[0].get("engine"),
            "fusion_policy": robot_runs[0].get("fusion_policy"),
            "calibrations": sorted({str(run.get("calibration_id")) for run in robot_runs}),
        }
    return {
        **first,
        "session_count": sum(int(provenance.get("session_count", 1)) for _, provenance, kind in runs if kind == SAM_KIND),
        "candidates": candidates,
        "candidate_fallbacks": fallbacks,
        "anchor_checks": checks,
        "review_frames": reviews,
        # The policy every SAM object with chosen candidates followed (their
        # keys carry it); older stored tracks have no entry.
        **(
            {"chosen_confirmation": {"policy": chosen_confirmation_policy(), "objects": chosen}}
            if any(kind == SAM_KIND for _, _, kind in runs)
            else {}
        ),
    }


def _prune(root: Path, keep: int) -> None:
    entries = [path for path in root.iterdir() if path.is_dir() and not path.name.startswith(".")]
    if len(entries) <= keep:
        return
    entries.sort(key=lambda path: path.stat().st_mtime)
    for path in entries[: len(entries) - keep]:
        shutil.rmtree(path, ignore_errors=True)
    LOG.info("track cache %s: removed %d least recently used entries (limit %d)", root, len(entries) - keep, keep)


def _tree_usage(directory: Path) -> tuple[int, int]:
    """Bytes and file count under a folder, hard links counted once (stat only)."""
    seen, total, files = set(), 0, 0
    for current, _, names in os.walk(directory):
        for name in names:
            metadata = os.lstat(os.path.join(current, name))
            if (metadata.st_dev, metadata.st_ino) not in seen:
                seen.add((metadata.st_dev, metadata.st_ino))
                total += metadata.st_size
                files += 1
    return total, files


def _record_usage(directory: Path) -> None:
    """Write the bytes and file count of a new entry (hard links counted once).
    Informational: a failure is logged and the entry is stored without it."""
    try:
        total, files = _tree_usage(directory)
        (directory / USAGE_FILE).write_text(json.dumps({"bytes": total, "files": files}), encoding="utf-8")
    except OSError:
        LOG.warning("track cache entry %s: usage could not be recorded", directory.name)


def _recorded_bytes(directory: Path) -> int | None:
    try:
        return int(json.loads((directory / USAGE_FILE).read_text(encoding="utf-8"))["bytes"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def folder_usage(parent: Path, walk_until: float | None = None) -> dict[str, int]:
    """Folders under ``parent`` (track cache entries or preview folders) and the
    bytes of those measured: from an entry's usage record, else from a stat-only
    walk done once per process, started only while ``time.monotonic()`` is
    before ``walk_until`` (None: no walk). Read only."""
    entries = measured = total = 0
    with os.scandir(parent) as listing:
        for item in listing:
            if item.name.startswith(".") or not item.is_dir(follow_symlinks=False):
                continue
            entries += 1
            size = _recorded_bytes(Path(item.path))
            if size is None:
                size = _walked_bytes.get(item.path)
            if size is None and walk_until is not None and time.monotonic() < walk_until:
                try:
                    size = _walked_bytes[item.path] = _tree_usage(Path(item.path))[0]
                except OSError:
                    pass  # removed while it was walked: not measured this time
            if size is not None:
                measured += 1
                total += size
    return {"entries": entries, "measured_entries": measured, "measured_bytes": total}


def _report_usage(settings: Settings, root: Path) -> None:
    """Log the size of the track caches and the preview folders and the free
    space of their disks, at most every USAGE_REPORT_SECONDS. The line is a
    warning when the track caches pass the size level or a disk has less free
    space than the free-space level (0 turns either off). Nothing is deleted."""
    now = time.monotonic()
    last = _usage_reported.get(str(root))
    if last is not None and now - last < USAGE_REPORT_SECONDS:
        return
    _usage_reported[str(root)] = now
    folders = [("track cache", "entries", root), ("sample track cache", "entries", sample_cache_root(settings))]
    jobs_root = getattr(settings, "jobs_root", None)
    if jobs_root is not None:
        folders.append(("previews", "folders", Path(jobs_root) / "segmentation"))
    parts, free, track_bytes = [], {}, 0
    for label, unit, folder in folders:
        try:
            usage = folder_usage(folder, now + USAGE_WALK_SECONDS)
            device = folder.stat().st_dev
            if device not in free:
                free[device] = (folder, shutil.disk_usage(folder).free)
        except FileNotFoundError:
            continue  # nothing stored there yet
        except OSError:
            LOG.warning("segmentation disk usage: %s could not be read", folder)
            continue
        unmeasured = usage["entries"] - usage["measured_entries"]
        parts.append(
            f"{label} {usage['entries']} {unit} {usage['measured_bytes'] / 1024**3:.1f} GiB"
            + (f" ({unmeasured} not yet measured)" if unmeasured else "")
        )
        if label != "previews":  # the size level is for the track caches only
            track_bytes += usage["measured_bytes"]
    warn_bytes = int(getattr(settings, "segmentation_track_cache_warn_bytes", 0))
    min_free = int(getattr(settings, "segmentation_min_free_bytes", 0))
    problems = []
    if 0 < warn_bytes < track_bytes:
        problems.append(
            f"track caches above the {warn_bytes / 1024**3:g} GiB warning level "
            "(DATASETUI_SEGMENTATION_TRACK_CACHE_WARN_GIB)"
        )
    if any(space < min_free for _, space in free.values()):
        problems.append(f"less than {min_free / 1024**3:g} GiB free (DATASETUI_SEGMENTATION_MIN_FREE_GIB)")
    (LOG.warning if problems else LOG.info)(
        "segmentation disk usage: %s; free %s%s",
        ", ".join(parts),
        ", ".join(f"{space / 1024**3:.1f} GiB on the disk of {folder}" for folder, space in free.values()),
        "".join(f"; {problem}" for problem in problems) + ("; nothing was deleted" if problems else ""),
    )
