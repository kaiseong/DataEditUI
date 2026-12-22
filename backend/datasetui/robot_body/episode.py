"""Per-object robot body track of one episode camera, in the SAM track layout.

`track_robot_object` writes exactly what `object_cache._assemble` expects from
an engine run: instances/<candidate_id>/NNNNNN.png, protect/, replace/ (empty),
candidate-<candidate_id>.png, scores.json and a provenance dict with a
`candidates` list. Downstream selection, overlay, review signals, rendering,
approval and export therefore work unchanged.
"""

from __future__ import annotations

import importlib
import itertools
import json
import multiprocessing
import os
import queue
import shutil
import threading
import traceback
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from datasetui.config import Settings
from datasetui.robot_body.errors import RobotBodyError, RobotBodyGuidanceError
from datasetui.robot_body.fuse import (
    Detection,
    FrontParams,
    WristParams,
    fuse_front,
    fine_lut_entry,
    fuse_wrist,
    fusion_policy,
    opening_window_frames,
    still_lut_entry,
)
from datasetui.robot_body.profiles import GROUP_LABELS, Intrinsics, get_profile

ENGINE = "robot-body-v1"
# Candidate ids are "<object_id>-<sam id>"; 9999 is the anchor-only track of the SAM engine.
ROBOT_SAM_ID = 9998
TARGETS = ("replace", "protect")
LEASE_EVERY = 32
# Frames decoded + detected ahead of fusion; small, so a slow consumer never piles up images.
PREFETCH = 4
# Binary masks compress well at any level; low levels cut encode time several-fold.
PNG_COMPRESS_LEVEL = 1
OPENING_STEADY = 0.01    # v2 wrist lookups: an opening range wider than this around a frame takes the bins it spans
# Decode + SAM 3 detection run in a child process by default so the render thread never
# shares the GIL with torch. "module:Class" names the detector; tests point it at a fake.
DETECTOR_ENV = "DATASETUI_ROBOT_DETECTOR"
DEFAULT_DETECTOR = "datasetui.robot_body.detect:Sam3ImageDetector"
DETECT_PROCESS_ENV = "DATASETUI_ROBOT_DETECT_PROCESS"
DETECT_TIMEOUT_S = 600.0
# The idle detection process kept for the next track (Settings.robot_detect_keep_process):
# detector spec -> (settings, process, pipe). A process is listed only while no track uses it.
_KEPT_LOCK = threading.Lock()
_KEPT_PROCESSES: dict[str, tuple[Any, Any, Any]] = {}


def candidate_id(object_id: int) -> str:
    return f"{object_id}-{ROBOT_SAM_ID}"


def robot_prompts(prompts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [item for item in prompts if item.get("source") == "robot_body"]


def _write_mask(path: Path, mask: np.ndarray) -> None:
    Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(path, format="PNG", compress_level=PNG_COMPRESS_LEVEL)


def _link_or_copy(source: Path, target: Path) -> None:
    """Same bytes under a second name: a hard link when the filesystem allows it."""
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


def _frame_ranges(frames: list[int]) -> list[list[int]]:
    ranges: list[list[int]] = []
    for frame in frames:
        if ranges and ranges[-1][1] == frame - 1:
            ranges[-1][1] = frame
        else:
            ranges.append([frame, frame])
    return ranges


class RoleAssets:
    """Everything the tracker needs for one camera role of a verified calibration."""

    def __init__(self, settings: Settings, calibration_id: str, record: dict[str, Any], role: str, width: int, height: int):
        from datasetui.robot_body.calibration import verified_asset
        from datasetui.robot_body.kinematics import camera_from_link

        self.role = role
        self.profile = get_profile(record["robot_profile_id"])
        self.spec = self.profile.roles[role]
        self.torso_deg = list(record["angles"]["torso_deg"])
        self.head_deg = list(record["angles"]["head_deg"])
        # finger offset/stroke fitted by each wrist calibration (the head camera sees both grippers)
        self.finger_fit = {
            wrist["side"]: (float(wrist.get("finger_offset_m", 0.0)), wrist.get("finger_stroke_m"))
            for wrist in record.get("wrists", {}).values()
            if isinstance(wrist, dict) and "side" in wrist
        }
        if role == "head":
            entry = record.get("head")
        else:
            entry = record.get("wrists", {}).get(role)
        if not entry:
            raise RobotBodyGuidanceError(f"캘리브레이션에 {role} 카메라 결과가 없습니다.")
        base = Intrinsics(**entry["intrinsics"]) if "intrinsics" in entry else self.spec.intrinsics
        self.intrinsics = base.scaled_to(width, height)
        self.scale = (width * height) / (base.width * base.height)
        self.lut = None
        self.still = None   # finger fit v3: lookup of steady frames by their own opening
        self.fine = None    # finger fit v4: lookup of every frame per 0.01 of opening (lut.FineLut)
        self.fine_window = (0, 0)
        self.image_frames = 0   # v4: frames whose mask the picture moved (a held part stops the fingers)
        self.unseen_frames = 0  # v4: frames outside the fitted bins whose picture showed no fingers (hold_bins added)
        self.fit_bins: set[int] = set()
        self.body_hidden: np.ndarray | None = None
        if role == "head":
            R = np.asarray(entry["R_link_cam"], dtype=float)
            t = np.asarray(entry["t_link_cam_m"], dtype=float)
            self.camera = lambda poses: camera_from_link(poses, self.spec.link, R, t)
            self.own_value = None
            self.other_value = None
            # rendered torso the calibration's SAM 3 check found hidden (absent in older calibrations)
            hidden = (entry.get("body_check") or {}).get("hidden_mask")
            if hidden:
                path = verified_asset(settings, calibration_id, hidden, record)
                with Image.open(path) as image:
                    mask = np.asarray(image.convert("L")) > 0
                if mask.shape != (base.height, base.width):
                    raise RobotBodyError("몸통 확인 마스크 크기가 캘리브레이션 해상도와 다릅니다.")
                if (height, width) != mask.shape:
                    mask = np.asarray(
                        Image.fromarray(mask.astype(np.uint8) * 255, mode="L").resize((width, height), Image.Resampling.NEAREST)
                    ) > 0
                self.body_hidden = mask
        else:
            T_ee_cam = np.asarray(entry["T_ee_cam"], dtype=float)
            link = self.spec.link
            self.camera = lambda poses: np.linalg.inv(poses[link] @ T_ee_cam)
            from datasetui.robot_body.lut import load_lut

            lut_dir = verified_asset(settings, calibration_id, f"lut/{role}/lut.json", record).parent
            for index in entry["lut"]["bins"]:
                verified_asset(settings, calibration_id, f"lut/{role}/bin{index:02d}_mask.png", record)
            self.lut = load_lut(lut_dir)
            if next(iter(self.lut.masks.values())).shape != (base.height, base.width):
                raise RobotBodyError("그리퍼 룩업 크기가 캘리브레이션 해상도와 다릅니다.")
            fine = fine_lut_entry(record, role)
            still = None if fine else still_lut_entry(record, role)
            if fine:
                from datasetui.robot_body.lut import load_fine_lut

                fine_dir = verified_asset(settings, calibration_id, f"lut/{role}/fine/lut.json", record).parent
                verified_asset(settings, calibration_id, f"lut/{role}/fine/edges.json", record)
                for index in fine["bins"]:
                    verified_asset(settings, calibration_id, f"lut/{role}/fine/bin{int(index):02d}_mask.png", record)
                if not isinstance(fine.get("image_check"), dict):
                    raise RobotBodyError("캘리브레이션 기록에 손목 룩업의 영상 확인 설정이 없습니다.")
                self.fine = load_fine_lut(fine_dir, fine)   # the record's step and image check, not the code's
                if next(iter(self.fine.masks.masks.values())).shape != (base.height, base.width):
                    raise RobotBodyError("그리퍼 룩업 크기가 캘리브레이션 해상도와 다릅니다.")
                self.fine_window = (int(fine["window_frames"][0]), int(fine["window_frames"][1]))
                # the coarse bins the finger shape was fitted in (closed / open): outside them a part may be held
                self.fit_bins = {int(index) for index in entry["finger_fit"].get("fit_bins", [])}
            if still:
                still_dir = verified_asset(settings, calibration_id, f"lut/{role}/still/lut.json", record).parent
                for index in still["bins"]:
                    verified_asset(settings, calibration_id, f"lut/{role}/still/bin{int(index):02d}_mask.png", record)
                self.still = load_lut(still_dir)
                if next(iter(self.still.masks.values())).shape != (base.height, base.width):
                    raise RobotBodyError("그리퍼 룩업 크기가 캘리브레이션 해상도와 다릅니다.")
            self.own_value = GROUP_LABELS[self.spec.side]
            self.other_value = GROUP_LABELS["left" if self.spec.side == "right" else "right"]
            self.gripper_column = self.profile.gripper_columns[self.spec.side]
        self.opening_window = opening_window_frames(record, role)   # 0 for the head and for older wrist records
        self.fusion_policy = fusion_policy(record, role)

    def opening_range(self, states: np.ndarray, index: int) -> tuple[float, float] | None:
        """(min, max) opening over +-opening_window frames of `index` (v4: the fine window's frames before and after
        it), or None (one state row: older records)."""
        if self.fine is not None:
            before, after = self.fine_window
            window = np.asarray(states[max(0, index - before) : index + after + 1, self.gripper_column], dtype=float)
            return float(window.min()), float(window.max())
        if not self.opening_window or self.lut is None:
            return None
        window = np.asarray(states[max(0, index - self.opening_window) : index + self.opening_window + 1, self.gripper_column], dtype=float)
        return float(window.min()), float(window.max())

    def own_mask(self, state_row: np.ndarray, width: int, height: int, opening_range: tuple[float, float] | None = None,
                 gray: np.ndarray | None = None) -> np.ndarray:
        """The own gripper's lookup mask at width x height. `gray` (the frame, any size) is used by v4 lookups only."""
        from datasetui.robot_body.lut import window_mask

        if self.fine is not None:
            opening = float(state_row[self.gripper_column])
            low, high = opening_range if opening_range is not None else (opening, opening)
            size = next(iter(self.fine.masks.masks.values())).shape
            if gray is not None and np.shape(gray) != size:
                gray = np.asarray(Image.fromarray(np.asarray(gray, dtype=np.float32), mode="F").resize(
                    (size[1], size[0]), Image.Resampling.BILINEAR))
            from datasetui.robot_body.lut import held_range

            held = held_range(self.lut.edges, self.fit_bins, low, high)
            first, last, source = self.fine.window_range(low, high, gray, held=held)
            self.image_frames += int(source == "image")
            self.unseen_frames += int(source == "unseen")
            mask = self.fine.union(first, last)
        elif opening_range is not None and opening_range[1] - opening_range[0] > OPENING_STEADY:
            mask = window_mask(self.lut, *opening_range)
        else:
            mask = (self.still or self.lut)(float(state_row[self.gripper_column]))
        if mask.shape != (height, width):
            mask = np.asarray(
                Image.fromarray(mask.astype(np.uint8) * 255, mode="L").resize((width, height), Image.Resampling.NEAREST)
            ) > 0
        return mask


class RobotFrameContext:
    """A verified calibration, its role assets, the robot model and renderer for one camera size.

    `fuse` turns one frame (image + state row + SAM 3 detections) into the robot
    body label; the episode tracker and the single-frame sample share it.
    """

    def __init__(
        self,
        database,
        settings: Settings,
        reference: dict[str, Any],
        width: int,
        height: int,
        *,
        renderer_factory: Callable[..., Any] | None = None,
        robot_loader: Callable[..., Any] | None = None,
    ):
        from datasetui.robot_body.calibration import verify_calibration
        from datasetui.robot_body.urdf import load_robot

        self.calibration_id = str(reference["calibration_id"])
        self.row, self.record = verify_calibration(database, settings, self.calibration_id)
        if self.row["robot_profile_id"] != reference["profile_id"]:
            raise RobotBodyGuidanceError("캘리브레이션의 로봇 프로필이 객체 설정과 다릅니다.")
        self.assets = RoleAssets(settings, self.calibration_id, self.record, reference["role"], width, height)
        self.profile = self.assets.profile
        self.width, self.height = width, height
        self.robot = (robot_loader or load_robot)(settings, self.profile)
        self.renderer = (renderer_factory or _default_renderer)(self.robot, self.profile, self.assets.intrinsics)
        self.front = FrontParams().for_size(width, height) if self.assets.role == "head" else None
        self.wrist = (
            WristParams().for_size(width, height).for_lookup(getattr(self.assets.lut, "source", "stats"))
            if self.assets.role != "head" else None
        )

    @property
    def role(self) -> str:
        return self.assets.role

    def state_row(self, value) -> np.ndarray:
        row = np.asarray(value, dtype=np.float64).reshape(-1)
        if row.shape[0] != self.profile.state_dim:
            raise RobotBodyGuidanceError(
                f"observation.state 길이({row.shape[0]})가 로봇 프로필({self.profile.state_dim})과 다릅니다."
            )
        return row

    def fuse(self, sam, rgb: np.ndarray, state_row: np.ndarray) -> tuple[np.ndarray, float | None, dict[str, Any]]:
        """(fused label 0..3, SAM support score or None, fusion stats) for one frame."""
        if rgb.shape[:2] != (self.height, self.width):
            raise RobotBodyError("영상 크기가 캘리브레이션 대상과 다릅니다.")
        return self.fuse_detected(rgb, state_row, sam.detect(rgb))

    def fuse_detected(
        self, rgb: np.ndarray, state_row: np.ndarray, result, opening_range: tuple[float, float] | None = None
    ) -> tuple[np.ndarray, float | None, dict[str, Any]]:
        """Like `fuse`, with the SAM 3 detection of this frame already made (prefetched). `opening_range`:
        the gripper opening's (min, max) around the frame (`RoleAssets.opening_range`), for v2 wrist lookups."""
        from datasetui.robot_body.kinematics import joint_values
        from datasetui.robot_body.lut import to_gray

        assets = self.assets
        q = joint_values(self.profile, state_row, assets.torso_deg, assets.head_deg, finger_fit=assets.finger_fit)
        poses = self.robot.fk(q)
        label = self.renderer.label(q, assets.camera(poses), poses=poses)
        detections = [Detection(d.k, d.score, d.area) for d in result.detections]
        if assets.role == "head":
            fused, stats = fuse_front(label, result.label, detections, self.front, body_hidden=assets.body_hidden)
            # share of the result that the render itself explains (1.0 = nothing added by SAM 3)
            render_px = int(stats["render_px"])
            score = None if render_px == 0 else round(float(render_px / max(render_px + stats["added_px"], 1)), 4)
        else:
            gray = to_gray(rgb)
            own = assets.own_mask(state_row, self.width, self.height, opening_range, gray if assets.fine is not None else None)
            fused, stats = fuse_wrist(
                label, own, result.label, detections, gray,
                own_value=assets.own_value, other_value=assets.other_value, params=self.wrist,
            )
            score = round(float(stats["sam_support"]), 4)
        return fused, score, stats


def sample_robot_frame(
    database,
    settings: Settings,
    *,
    prompt: dict[str, Any],
    rgb: np.ndarray,
    state_row,
    check_lease: Callable[[], None],
    detector: Any = None,
    renderer_factory: Callable[..., Any] | None = None,
    robot_loader: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """The robot body mask of one frame for a sample: {"mask", "parts", "score", "role", ...}."""
    from datasetui.robot_body.detect import DetectorSession

    height, width = rgb.shape[:2]
    context = RobotFrameContext(
        database, settings, prompt["robot"], width, height,
        renderer_factory=renderer_factory, robot_loader=robot_loader,
    )
    with DetectorSession(settings, check_lease, detector=detector) as sam:
        fused, score, stats = context.fuse(sam, rgb, context.state_row(state_row))
    return {
        "object_id": int(prompt["object_id"]),
        "role": context.role,
        "calibration_id": context.calibration_id,
        "mask": fused > 0,
        "parts": fused,
        "score": score,
        "dark_fallback": bool(stats.get("dark_fallback_px", 0) > 0),
        "big_unsupported": bool(stats.get("big_unsupported", False)),
    }


def track_robot_object(
    database,
    settings: Settings,
    *,
    prompts: list[dict[str, Any]],
    output_dir: Path,
    data,
    video_path: Path,
    frame_count: int,
    width: int,
    height: int,
    check_lease: Callable[[], None],
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    detector: Any = None,
    renderer_factory: Callable[..., Any] | None = None,
    robot_loader: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Render + detect + fuse every frame of one robot object; returns the run's provenance."""
    from datasetui.job_progress import report_progress
    from datasetui.robot_body.detect import DetectorSession
    from datasetui.segmentation.media import iter_video_arrays

    items = robot_prompts(prompts)
    if len(items) != 1 or len(items) != len(prompts):
        raise RobotBodyGuidanceError("로봇 몸체 객체는 객체당 로봇 지시 하나만 가질 수 있습니다.")
    prompt = items[0]
    reference = prompt["robot"]
    object_id = int(prompt["object_id"])
    context = RobotFrameContext(
        database, settings, reference, width, height, renderer_factory=renderer_factory, robot_loader=robot_loader,
    )
    assets, row, record = context.assets, context.row, context.record
    states = _states(data, context.profile.state_dim, frame_count)

    cid = candidate_id(object_id)
    instances = output_dir / "instances" / cid
    parts = output_dir / "robot-parts"
    for directory in (instances, parts, *(output_dir / target for target in TARGETS)):
        directory.mkdir(parents=True, exist_ok=True)
    support: list[float | None] = []
    visible: list[int] = []
    review: list[int] = []
    best = (-1, None)
    totals = {"frames_big_unsupported": 0, "frames_dark_fallback": 0, "own_grown_px": 0, "own_render_px": 0, "added_px": 0, "body_trimmed_px": 0, "sam_support_sum": 0.0}
    report_progress(on_progress, stage="segment", completed=0, total=frame_count, unit="frames",
                    current_item=f"로봇 몸체 · 객체 {object_id}", force=True)
    # The replace mask of a robot object is always empty: one file, linked per frame.
    blank = output_dir / "replace" / "000000.png"
    _write_mask(blank, np.zeros((height, width), dtype=bool))

    def write_frame(index: int, fused: np.ndarray, mask: np.ndarray) -> None:
        Image.fromarray(fused, mode="L").save(parts / f"{index:06d}.png", format="PNG", compress_level=PNG_COMPRESS_LEVEL)
        protect = output_dir / "protect" / f"{index:06d}.png"
        _write_mask(protect, mask)
        _link_or_copy(protect, instances / f"{index:06d}.png")  # the track equals the protect mask
        if index:
            _link_or_copy(blank, output_dir / "replace" / f"{index:06d}.png")

    best_mask: np.ndarray | None = None
    checkpoint: dict[str, Any] = {"sha256": None}
    writes = _write_pool_runner(write_frame)
    if detector is None and os.environ.get(DETECT_PROCESS_ENV, "1") != "0":
        # Decoding and SAM 3 detection run in a child process; render, fusion and
        # mask writing stay here without sharing the GIL with torch.
        from datasetui.robot_body.detect import shutdown_cached_detector

        shutdown_cached_detector()  # the child loads its own copy; free this process's
        frames = _detected_frames_process(
            settings, video_path, frame_count, width, height, writes, checkpoint,
            need_rgb=assets.role != "head",
        )
    else:
        session = DetectorSession(settings, check_lease, detector=detector)
        frames = _detected_frames_session(session, video_path, frame_count, width, height, writes, checkpoint)
    for index, rgb, result, writes in frames:
        fused, score, stats = context.fuse_detected(rgb, states[index], result, assets.opening_range(states, index))
        if assets.role == "head":
            totals["added_px"] += int(stats["added_px"])
            totals["body_trimmed_px"] += int(stats.get("body_trimmed_px", 0))
        else:
            totals["frames_big_unsupported"] += int(stats["big_unsupported"])
            totals["frames_dark_fallback"] += int(stats["dark_fallback_px"] > 0)
            totals["own_grown_px"] += int(stats["own_grown_px"])
            totals["own_render_px"] += int(stats["own_render_px"])
            totals["sam_support_sum"] += float(stats["sam_support"])
            if stats["big_unsupported"]:
                review.append(index)
        mask = fused > 0
        writes(index, fused, mask)
        area = int(mask.sum())
        if area:
            visible.append(index)
        if area > best[0]:
            best = (area, index)
            best_mask = mask
        support.append(score)
        if (index + 1) % LEASE_EVERY == 0:
            check_lease()
        report_progress(on_progress, stage="segment", completed=index + 1, total=frame_count, unit="frames",
                        current_item=f"로봇 몸체 · 객체 {object_id}")
    if best_mask is not None:
        _write_mask(output_dir / f"candidate-{cid}.png", best_mask)
    if len(support) != frame_count:
        raise RobotBodyError("원본 영상이 에피소드 전체를 담고 있지 않습니다.")
    if best[0] <= 0:
        _write_mask(output_dir / f"candidate-{cid}.png", np.zeros((height, width), dtype=bool))
        best = (0, 0)
    (output_dir / "scores.json").write_text(
        json.dumps({"frame_count": frame_count, "candidates": {cid: support}}, separators=(",", ":")), encoding="utf-8"
    )
    check_lease()
    candidate = {
        "candidate_id": cid,
        "detection_score": None,
        "score_source": "robot_body",
        "detection_frame_index": None,
        "manually_refined": False,
        "object_id": object_id,
        "sam_object_id": ROBOT_SAM_ID,
        "target": "protect",
        "frame_index": int(best[1]),
        "area_pixels": int(best[0]),
        "artifact_name": f"candidate-{cid}.png",
        "requires_selection": False,
        "visible_ranges": _frame_ranges(visible),
        "source": "robot_body",
        "role": assets.role,
        "stats": {
            **{key: value for key, value in totals.items() if key != "sam_support_sum"},
            **({"frames_own_image": int(assets.image_frames), "frames_own_unseen": int(assets.unseen_frames)}
               if assets.fine is not None else {}),
            "sam_support_mean": round(totals["sam_support_sum"] / frame_count, 4) if assets.role != "head" else None,
        },
    }
    return {
        "engine": ENGINE,
        "fusion_policy": assets.fusion_policy,
        "calibration_id": str(reference["calibration_id"]),
        "calibration_sha256": row["record_sha256"],
        "urdf_sha256": record.get("urdf_sha256"),
        "checkpoint_sha256": checkpoint["sha256"],
        "frame_count": frame_count,
        "prompt_count": len(prompts),
        "session_count": 0,
        "candidates": [candidate],
        "candidate_fallbacks": [],
        "anchor_checks": [],
        "dimensions": {"width": width, "height": height},
        "mask_values": [0, 255],
        "targets": list(TARGETS),
        "review_frames": [{"frame_index": frame, "object_id": object_id} for frame in review],
    }


def _write_pool_runner(write_frame: Callable[[int, np.ndarray, np.ndarray], None]):
    """A small writer pool; the returned callable submits and surfaces earlier failures."""
    pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="robot-mask-write")
    futures: list[Future] = []

    def submit(index: int, fused: np.ndarray, mask: np.ndarray) -> None:
        done = [f for f in futures if f.done()]
        for future in done:
            futures.remove(future)
            future.result()
        futures.append(pool.submit(write_frame, index, fused, mask))

    def finish() -> None:
        try:
            for future in futures:
                future.result()
        finally:
            pool.shutdown(wait=True)

    submit.finish = finish  # type: ignore[attr-defined]
    return submit


def _detected_frames_session(session, video_path, frame_count, width, height, writes, checkpoint):
    """In-process variant (injected detectors, tests, or DATASETUI_ROBOT_DETECT_PROCESS=0)."""
    with session as sam:
        checkpoint["sha256"] = getattr(sam, "checkpoint_sha256", None)
        yield from _detected_frames(sam, video_path, frame_count, width, height, writes)


def _detector_class(spec: str):
    module, _, name = spec.partition(":")
    return getattr(importlib.import_module(module), name)


def _detect_worker(settings, spec, conn) -> None:
    """Child process: for each requested clip, decode it, detect every frame, stream labels to the parent.

    A request is (video_path, frame_count, width, height); the answer is one
    "frame" message per frame, then "done". The child then waits for the next
    request and exits when the parent closes the pipe, or after reporting an error.
    """
    try:
        while (request := _next_request(conn)) is not None:
            video_path, frame_count, width, height = request
            detector = _detector_class(spec)(settings).open(lambda: None)
            try:
                from datasetui.segmentation.media import iter_video_arrays

                for index, rgb in enumerate(iter_video_arrays(video_path)):
                    if index >= frame_count:
                        break
                    if rgb.shape[:2] != (height, width):
                        raise RobotBodyError("영상 크기가 미리보기 중에 바뀌었습니다.")
                    result = detector.detect(rgb)
                    conn.send(("frame", index, result.label, [(d.k, d.score, d.area) for d in result.detections]))
                conn.send(("done", getattr(detector, "checkpoint_sha256", None)))
            finally:
                detector.release(succeeded=True)
    except BaseException:
        try:
            conn.send(("error", traceback.format_exc()))
        except Exception:
            pass
    finally:
        conn.close()


def _next_request(conn):
    """The parent's next clip request, or None once it closed the pipe."""
    try:
        return conn.recv()
    except EOFError:
        return None


def _detection_process(settings, spec: str):
    """(process, pipe): the kept idle detection process for this detector and settings, else a new one."""
    with _KEPT_LOCK:
        kept = list(_KEPT_PROCESSES.items())
        _KEPT_PROCESSES.clear()
    found = None
    for kept_spec, (kept_settings, worker, conn) in kept:
        if found is None and kept_spec == spec and kept_settings == settings and worker.is_alive():
            found = (worker, conn)
        else:
            _stop_process(worker, conn)
    if found is not None:
        return found
    context = multiprocessing.get_context("spawn")
    parent_conn, child_conn = context.Pipe()
    worker = context.Process(target=_detect_worker, name="robot-detect", args=(settings, spec, child_conn), daemon=True)
    worker.start()
    child_conn.close()
    return worker, parent_conn


def _stop_process(worker, conn) -> None:
    """Close the pipe (an idle child exits at once, a busy one at its next send) and wait for the exit."""
    conn.close()
    worker.join(timeout=10)
    if worker.is_alive():
        worker.terminate()
        worker.join(timeout=10)


def stop_detection_process() -> bool:
    """Stop the kept detection process, freeing its GPU memory; True when one was kept."""
    with _KEPT_LOCK:
        kept = list(_KEPT_PROCESSES.values())
        _KEPT_PROCESSES.clear()
    for _, worker, conn in kept:
        _stop_process(worker, conn)
    return bool(kept)


def _detected_frames_process(
    settings, video_path: Path, frame_count: int, width: int, height: int, writes, checkpoint,
    *, need_rgb: bool = True,
):
    """Yield (index, rgb, detection, writes); detection comes from `_detect_worker` over a pipe.

    The pipe's buffer is the prefetch: the child blocks on send while the parent
    renders the previous frame, so it stays about one frame ahead. Only the
    wrist fusion reads pixels (``need_rgb``): for the head camera the child's
    decode is the only one and rgb is None. (Sending the frames over the pipe
    instead cost the parent more CPU than decoding them at 1280x720.)

    The child is stopped afterwards, unless it answered the whole clip ("done")
    and ``settings.robot_detect_keep_process`` keeps it for the next track.
    """
    from datasetui.robot_body.detect import DetectionResult
    from datasetui.segmentation.media import iter_video_arrays

    spec = os.environ.get(DETECTOR_ENV, DEFAULT_DETECTOR)
    worker, parent_conn = _detection_process(settings, spec)
    idle = False  # the child answered "done" and waits for the next request
    try:
        parent_conn.send((video_path, frame_count, width, height))
        frames = iter_video_arrays(video_path) if need_rgb else itertools.repeat(None)
        for expected, rgb in enumerate(frames):
            if expected >= frame_count:
                break
            if not parent_conn.poll(DETECT_TIMEOUT_S):
                raise RobotBodyError("로봇 탐지 프로세스가 응답하지 않습니다.")
            try:
                message = parent_conn.recv()
            except EOFError as exc:
                raise RobotBodyError(f"로봇 탐지 프로세스가 종료되었습니다 (exit {worker.exitcode}).") from exc
            if message[0] == "error":
                raise RobotBodyError(f"로봇 탐지 프로세스 오류:\n{message[1]}")
            if message[0] == "done" and not need_rgb:
                # The video ended before frame_count; the caller reports it.
                checkpoint["sha256"] = message[1]
                idle = True
                return
            if message[0] != "frame" or message[1] != expected:
                raise RobotBodyError("로봇 탐지 결과의 프레임 순서가 맞지 않습니다.")
            _, index, label, detections = message
            result = DetectionResult(label=label, detections=[Detection(k, score, area) for k, score, area in detections])
            yield index, rgb, result, writes
        if parent_conn.poll(DETECT_TIMEOUT_S):
            message = parent_conn.recv()
            if message[0] == "done":
                checkpoint["sha256"] = message[1]
                idle = True
            elif message[0] == "error":
                raise RobotBodyError(f"로봇 탐지 프로세스 오류:\n{message[1]}")
    finally:
        if idle and getattr(settings, "robot_detect_keep_process", False):
            with _KEPT_LOCK:
                stale = list(_KEPT_PROCESSES.values())
                _KEPT_PROCESSES.clear()
                _KEPT_PROCESSES[spec] = (settings, worker, parent_conn)
            for _, old_worker, old_conn in stale:
                _stop_process(old_worker, old_conn)
        else:
            _stop_process(worker, parent_conn)
        writes.finish()


def _detected_frames(sam, video_path: Path, frame_count: int, width: int, height: int, writes):
    """Yield (index, rgb, detection, writes) with decode + detection prefetched on a worker thread.

    Finishes the writer pool on exit (success or error) so every mask is on disk.
    """
    from datasetui.segmentation.media import iter_video_arrays

    pending: queue.Queue = queue.Queue(maxsize=PREFETCH)
    stop = threading.Event()

    def put(item) -> None:
        while not stop.is_set():
            try:
                pending.put(item, timeout=0.5)
                return
            except queue.Full:
                continue

    def produce() -> None:
        try:
            for index, rgb in enumerate(iter_video_arrays(video_path)):
                if index >= frame_count or stop.is_set():
                    break
                if rgb.shape[:2] != (height, width):
                    raise RobotBodyError("영상 크기가 미리보기 중에 바뀌었습니다.")
                put((index, rgb, sam.detect(rgb)))
            put(None)
        except BaseException as exc:  # surfaced on the consumer side
            put(exc)

    worker = threading.Thread(target=produce, name="robot-detect", daemon=True)
    worker.start()
    try:
        while True:
            item = pending.get()
            if item is None:
                break
            if isinstance(item, BaseException):
                raise item
            index, rgb, result = item
            yield index, rgb, result, writes
    finally:
        stop.set()
        while not pending.empty():
            try:
                pending.get_nowait()
            except queue.Empty:
                break
        worker.join(timeout=30)
        writes.finish()


def _states(data, dim: int, frame_count: int) -> np.ndarray:
    try:
        column = data["observation.state"]
    except (KeyError, TypeError) as exc:
        raise RobotBodyGuidanceError("데이터셋에 observation.state가 없습니다.") from exc
    matrix = np.stack([np.asarray(row, dtype=np.float64).reshape(-1) for row in column])
    if matrix.shape[0] != frame_count:
        raise RobotBodyError("상태 행 수가 영상 프레임 수와 다릅니다.")
    if matrix.shape[1] != dim:
        raise RobotBodyGuidanceError(f"observation.state 길이({matrix.shape[1]})가 로봇 프로필({dim})과 다릅니다.")
    return matrix


def _default_renderer(robot, profile, intrinsics):
    from datasetui.robot_body.render import Renderer

    return Renderer(robot, profile, intrinsics)
