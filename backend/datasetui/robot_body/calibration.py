"""The per-dataset calibration job: head extrinsic, gripper lookups, wrist extrinsics.

One GPU job (`robot_body.calibrate`) per dataset, robot profile and angle set:
  states  -> observation.state of every episode (parquet only)
  head    -> moved pixels of one episode vs. hull render of the arms, pattern search
  body    -> rendered torso vs. SAM 3 on head frames spread over the episodes:
             the torso the camera does not see is stored as a hidden mask
  lut     -> dark-pixel statistics per opening bin from sampled wrist frames
  wrist   -> finger/gripper-body render vs. the dark fingers of the dense bins
             (mount pose + finger offset/stroke, two passes), then refined
             against SAM 3 "robotic arm" instances of the other arm on sampled
             frames; the own-gripper lookup is the fitted fingers rendered per
             opening bin
  sheet   -> contact sheet with targets and predictions for review

Results live under jobs_root/robot-body-calibrations/<calibration_id>/ (the job
id) with a record.json whose SHA-256 is stored in the robot_body_calibrations
table; previews verify it before using a calibration.
"""

from __future__ import annotations

import hashlib
import json
import logging
import shutil
import tempfile
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Annotated, Any, Literal
from uuid import UUID

import numpy as np
from pydantic import Field, model_validator

from datasetui.config import Settings
from datasetui.database import Database, utc_now
from datasetui.robot_body.errors import RobotBodyError, RobotBodyGuidanceError
from datasetui.robot_body.profiles import LABEL_BODY, PROFILE_ID_PATTERN, ROLES, Intrinsics, RobotProfile, get_profile
from datasetui.segmentation.contract import StrictModel
from datasetui.segmentation.workflow_contract import ProfileRequest

VideoKey = Annotated[str, Field(min_length=1, max_length=240, pattern=r"^[A-Za-z0-9_.-]+$")]
Angle = Annotated[float, Field(ge=-360, le=360, allow_inf_nan=False)]
Fingerprint = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]

CALIBRATION_KIND = "robot_body.calibrate"
DENSE_BIN_FRAMES = 300
RECORD_SCHEMA = 1
HEAD_FIT_STRIDE = 10          # frames used for the median background
HEAD_FIT_EVERY = 150          # fit frames
HEAD_FIT_MAX = 12
REFINE_MIN_SCORE = 0.5
REFINE_OWN_DILATE_PX = 15
REFINE_MIN_TARGET_PX = 3000   # at 480x640
RENDER_LUT_DILATE_PX = 8      # safety margin of the rendered own-gripper lookup, at 480x640 (no dark-pixel growth on top)
FINGER_CORRIDOR_PX = 40       # second-pass targets: dark pixels this close to the first fit's fingers, at 480x640
# Finger fit v2: fit only the most closed and the most open bin, where the fingers are alone; the bins in between
# hold the part, whose dark pixels can pull the fit by 16 deg about the view axis.
# Finger fit v3: a last stage renders the fingers with the profile's finger thickness and width
# (`RobotProfile.finger_shape_scale`, mesh scales about the inner face and the centre line) and refits the pose and
# finger offset/stroke against the same targets, placed at the mean opening of their bins' frames. With the mesh as
# modelled the render is 4-13 px wider than the real fingers at the open fingers' inner edges.
FINGER_FIT_VERSION = 3
# Finger fit v4: the same fit; the lookup is the bare fingers per 0.01 of opening over the whole range
# (lut.fine_lut) instead of v2's coarse bins with the held parts' dark pixels and v3's still bins inside the fitted
# bins only. Made when Settings.robot_body_wrist_fine_lut is on (default) and the still lookup check passes.
FINGER_FIT_VERSION_FINE = 4
CHECK_OUTSIDE_BINS = 6        # v4 check: the picture's fingers this many 0.01 bins (~6-8 px) outside the applied ones ...
CHECK_OUTSIDE_SHARE = 0.1     # ... in more than this share of an episode set's holding or moving frames: a warning
CHECK_KIND_MIN_FRAMES = 10    # fewer sampled frames of a kind: no verdict for that kind
# v4 check: sampled frames whose picture shows no fingers (the image check cannot tell where they are) in more than
# this share of a kind: a warning (episode_holding_unseen / episode_moving_unseen). Usual shares are 0 % for holding
# and 0-28 % for moving frames (motion blur).
CHECK_UNSEEN_SHARE = {"holding": 0.1, "moving": 0.5}
HOLD_BINS_PERCENT = (5.0, 95.0)   # v4: hold_bins = these percentiles of the picture's bins minus the state's bin
# v4: a steady holding frame whose state fits the picture also takes the picture's best bins near it (the fingers can
# sit 2-3 bins more closed than the state on a held part)
HOLD_NEAR = True
SHAPE_ROLL_STARTS_DEG = (0.0, -15.0, 15.0)   # starts with the camera roll moved: single-start fits can end 20 deg apart
SHAPE_START_EVALUATIONS = 300                # short search per start; the best start is then searched in full
SHAPE_STEPS = (2.0, 2.0, 2.0, 0.005, 0.005, 0.005, 0.003, 0.003)
SHAPE_ADAPT_STEPS = (4.0, 4.0, 4.0, 0.01, 0.01, 0.01, 0.006, 0.006)   # coordinate search to the shaped fingers first
OPEN_BIN_MIN_OPENING = 0.35   # v3 stage and still lookup only with an open bin: two fingers apart, frames at least this open
# v3 still lookup check: steady frames of the fitted bins in episodes spread over the whole dataset (another robot of
# the same model in the dataset sits up to 6-14 px apart; the still lookup leaves it the 8 px margin only)
CHECK_EPISODES = 12
CHECK_MIN_FRAMES = 15         # sampled steady frames of one fitted bin in one episode
CHECK_DARK_SHARE = (0.9, 0.7)  # the episode's fingers: dark in this share of those frames, for "short" / "wide"
CHECK_CORRIDOR_PX = 15        # dark pixels this close to the render count as finger, at 480x640
CHECK_SHORT_PX = 3.0          # fingers reaching further out of the render (median of the rows) ...
CHECK_SHORT_SHARE = 0.1       # ... in more than this share of the checked bins: no still lookup
CHECK_WIDE_PX = 6.0           # the render reaching further out of the fingers in any checked bin: a warning
# (A fit checked on its own robot's episodes is 0-2.8 px short and 0-5 px wide per bin; on another robot of the same
# model 4-5 px short in 9 of 11 open bins, or 6.3-8 px wide. A part that stays dark beside the fingers gives 5-14 px
# short with the 0.7 share in 4 of 13 bins and in none with 0.9.)
CLOSED_BIN_MIN_FRAMES = 100   # a fully closed bin with this many frames is a fit target even below dense_bin_frames
OPEN_CHECK_TILT_DEG = 3.0     # open-bin check: finger-top line of the render vs. the dark fingers
OPEN_CHECK_TOP_PX = 15        # ... and each finger top, at 480x640
OPENING_WINDOW_FRAMES = 3     # v2 records: a frame whose opening moves within +-3 frames gets the bins it passed through

logger = logging.getLogger(__name__)
SHEET_TILES = 6
SHEET_BIN_FRAMES = 4   # decoded frames kept per wrist opening bin for the sheet (about 1 MB each at 480x640)
BODY_CHECK_EPISODES = 12     # episodes spread over the dataset (recording sessions may differ in head pose)
BODY_CHECK_FRAMES = 3        # frames per episode


class CalibrationCameras(StrictModel):
    head: VideoKey
    left_wrist: VideoKey | None = None
    right_wrist: VideoKey | None = None

    @model_validator(mode="after")
    def distinct(self):
        keys = [key for key in (self.head, self.left_wrist, self.right_wrist) if key]
        if len(keys) != len(set(keys)):
            raise ValueError("카메라 역할마다 다른 영상을 지정하세요.")
        return self

    def as_dict(self) -> dict[str, str | None]:
        return {"head": self.head, "left_wrist": self.left_wrist, "right_wrist": self.right_wrist}


class CalibrationSampling(StrictModel):
    max_lut_frames: int = Field(default=20000, ge=500, le=200000)
    lut_stride: int = Field(default=3, ge=1, le=30)
    head_fit_episode: int | None = Field(default=None, ge=0, le=999999)
    refine_frames: int = Field(default=40, ge=4, le=200)
    # an opening bin needs this many frames to count as dense (sparse bins are clipped to their neighbours)
    dense_bin_frames: int = Field(default=DENSE_BIN_FRAMES, ge=4, le=100000)
    # head camera: check the rendered torso against SAM 3 on frames spread over the episodes
    body_check: bool = True
    body_episodes: int = Field(default=BODY_CHECK_EPISODES, ge=1, le=200)
    body_frames_per_episode: int = Field(default=BODY_CHECK_FRAMES, ge=1, le=20)


class CalibrationCreate(ProfileRequest):
    idempotency_key: str = Field(min_length=1, max_length=160)
    dataset_id: UUID
    fingerprint: Fingerprint | None = None
    robot_profile_id: str = Field(pattern=PROFILE_ID_PATTERN.pattern)
    torso_deg: list[Angle] = Field(max_length=12)
    head_deg: list[Angle] = Field(max_length=4)
    cameras: CalibrationCameras
    sampling: CalibrationSampling = Field(default_factory=CalibrationSampling)

    @model_validator(mode="after")
    def matches_profile(self):
        profile = get_profile(self.robot_profile_id)
        if not profile.roles:
            raise ValueError(f"{profile.label}: 캘리브레이션에 쓸 카메라 역할이 없는 로봇 프로필이라 캘리브레이션을 실행할 수 없습니다.")
        if len(self.torso_deg) != len(profile.torso_joints) or len(self.head_deg) != len(profile.head_joints):
            raise ValueError(
                f"{profile.label}: 몸통 각도 {len(profile.torso_joints)}개, 머리 각도 {len(profile.head_joints)}개가 필요합니다."
            )
        return self


def initialize(database: Database) -> None:
    database.ensure_robot_body_tables()


def calibration_root(settings: Settings) -> Path:
    return settings.jobs_root / "robot-body-calibrations"


def calibration_dir(settings: Settings, calibration_id: str) -> Path:
    return calibration_root(settings) / str(calibration_id)


# --------------------------------------------------------------------------- records


def _row(row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "profile_id": row["profile_id"],
        "dataset_id": row["dataset_id"],
        "dataset_fingerprint": row["dataset_fingerprint"],
        "robot_profile_id": row["robot_profile_id"],
        "angles": json.loads(row["angles_json"]),
        "cameras": json.loads(row["cameras_json"]),
        "status": row["status"],
        "scores": json.loads(row["scores_json"]) if row["scores_json"] else None,
        "record_sha256": row["record_sha256"],
        "error": row["error"],
        "created_at": row["created_at"],
        "finished_at": row["finished_at"],
    }


def list_calibrations(
    database: Database,
    *,
    profile_id: str,
    dataset_id: str | None = None,
    robot_profile_id: str | None = None,
) -> list[dict[str, Any]]:
    """Calibrations of one user profile, newest first, with the job's live status and progress."""
    rows = database.list_robot_body_calibrations(
        profile_id=profile_id, dataset_id=dataset_id, robot_profile_id=robot_profile_id
    )
    result = []
    for row in rows:
        item = _row(row)
        item["job_status"] = row["job_status"]
        item["progress"] = json.loads(row["progress_json"]) if row["progress_json"] else None
        item["dataset_name"] = row["dataset_name"]
        if row["job_status"] in {"failed", "cancelled"} and item["status"] == "running":
            item["status"] = row["job_status"]
            item["error"] = item["error"] or row["error_message"]
        result.append(item)
    return result


def get_record(settings: Settings, calibration_id: str) -> dict[str, Any]:
    path = calibration_dir(settings, calibration_id) / "record.json"
    if calibration_root(settings).is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise FileNotFoundError(str(path))
    return json.loads(path.read_text(encoding="utf-8"))


def verify_calibration(database: Database, settings: Settings, calibration_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """(row, record) of a succeeded calibration whose record file still matches the stored digest."""
    from datasetui.segmentation.frames import verified_file_sha256

    row = database.get_robot_body_calibration(str(calibration_id))
    if row is None:
        raise FileNotFoundError(str(calibration_id))
    item = _row(row)
    if item["status"] != "succeeded" or not item["record_sha256"]:
        raise ValueError("완료된 캘리브레이션만 사용할 수 있습니다.")
    path = calibration_dir(settings, str(calibration_id)) / "record.json"
    if verified_file_sha256(path) != item["record_sha256"]:
        raise ValueError("캘리브레이션 기록이 바뀌었습니다. 다시 실행하세요.")
    return item, json.loads(path.read_text(encoding="utf-8"))


def verify_calibration_reference(database: Database, settings: Settings, spec: Any) -> None:
    """Preview submission: every robot prompt must point at a usable calibration of its profile/role."""
    for prompt in getattr(spec, "prompts", []):
        if getattr(prompt, "source", "sam") != "robot_body":
            continue
        reference = prompt.robot
        item, record = verify_calibration(database, settings, str(reference.calibration_id))
        if item["robot_profile_id"] != reference.profile_id:
            raise ValueError("캘리브레이션의 로봇 프로필이 객체 설정과 다릅니다.")
        if not record.get("cameras", {}).get(reference.role):
            raise ValueError(f"캘리브레이션에 {reference.role} 카메라가 없습니다. 다시 실행하세요.")


def verified_asset(settings: Settings, calibration_id: str, relative: str, record: dict[str, Any]) -> Path:
    """A file of the calibration directory whose digest matches record['files']."""
    from datasetui.segmentation.frames import verified_file_sha256

    expected = record.get("files", {}).get(relative)
    path = calibration_dir(settings, calibration_id) / relative
    if not expected or path.is_symlink() or verified_file_sha256(path) != expected:
        raise ValueError(f"캘리브레이션 파일이 바뀌었습니다: {relative}")
    return path


# --------------------------------------------------------------------------- the job


def _mark(database: Database, calibration_id: str, **fields: Any) -> None:
    database.update_robot_body_calibration(calibration_id, fields)


def iter_episode_frames(path: Path, start: int, count: int, stride: int = 1) -> Iterator[tuple[int, np.ndarray]]:
    """(local index, RGB frame) of an episode inside a (possibly concatenated) video file.

    Seeks to the episode start instead of decoding the file from its beginning,
    which matters for v3 files that hold many episodes.
    """
    from datasetui.segmentation.errors import SegmentationError

    if path.is_symlink() or not path.is_file():
        raise SegmentationError("Video file is unavailable")
    import av

    container = av.open(str(path))
    try:
        stream = container.streams.video[0]
        rate = float(stream.average_rate or stream.base_rate or 0)
        time_base = float(stream.time_base)
        if rate <= 0 or time_base <= 0:
            raise SegmentationError("Video timing metadata is unavailable")
        start_pts = int(stream.start_time or 0)
        if start > 0:
            container.seek(start_pts + int((start / rate) / time_base), stream=stream, backward=True, any_frame=False)
        for frame in container.decode(stream):
            if frame.pts is None:
                continue
            index = round((int(frame.pts) - start_pts) * time_base * rate)
            if index < start:
                continue
            local = index - start
            if local >= count:
                break
            if local % stride == 0:
                yield local, frame.to_ndarray(format="rgb24")
    finally:
        container.close()


def _state_matrix(data, dim: int) -> np.ndarray:
    try:
        column = data["observation.state"]
    except KeyError as exc:
        raise RobotBodyGuidanceError("데이터셋에 observation.state가 없습니다.") from exc
    matrix = np.stack([np.asarray(row, dtype=np.float64).reshape(-1) for row in column])
    if matrix.shape[1] != dim:
        raise RobotBodyGuidanceError(
            f"observation.state 길이({matrix.shape[1]})가 로봇 프로필({dim})과 다릅니다."
        )
    return matrix


def run_calibration(
    database: Database,
    settings: Settings,
    *,
    job_id: str,
    worker_id: str,
    payload: dict[str, Any],
    detector: Any = None,
    renderer_factory: Callable[..., Any] | None = None,
    robot_loader: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Run every calibration stage and publish the record. Fakes may replace the renderer, robot and detector."""
    from datasetui.job_progress import JobProgressReporter, WeightedProgress, report_progress
    from datasetui.robot_body.detect import DetectorSession
    from datasetui.robot_body.kinematics import joint_values
    from datasetui.robot_body.urdf import load_robot
    from datasetui.segmentation.paths import output_lock, safe_regular_path
    from datasetui.segmentation.source import load_source

    request = CalibrationCreate.model_validate({**payload, "idempotency_key": payload.get("idempotency_key", "internal")})
    profile = get_profile(request.robot_profile_id)
    reporter = JobProgressReporter(database, job_id=job_id, worker_id=worker_id)
    report_progress(reporter, stage="preparing", completed=0, total=1, unit="items", current_item="캘리브레이션 원본 확인", force=True)

    def lease() -> None:
        database.assert_job_lease(job_id, worker_id=worker_id)

    initialize(database)
    database.start_robot_body_calibration(
        calibration_id=job_id,
        profile_id=str(request.profile_id),
        dataset_id=str(request.dataset_id),
        dataset_fingerprint=request.fingerprint,
        robot_profile_id=profile.id,
        angles_json=json.dumps({"torso_deg": request.torso_deg, "head_deg": request.head_deg}),
        cameras_json=json.dumps(request.cameras.as_dict()),
    )
    root_dir = calibration_root(settings)
    root_dir.mkdir(parents=True, exist_ok=True)
    final = calibration_dir(settings, job_id)
    staging = Path(tempfile.mkdtemp(prefix=f".{job_id}-", dir=root_dir))
    timings: dict[str, float] = {}
    try:
        root, source = load_source(database, settings, str(request.dataset_id), request.fingerprint)
        fingerprint = source.segmentation_fingerprint
        cameras = request.cameras.as_dict()
        for role, key in cameras.items():
            if key and key not in source.video_keys:
                raise RobotBodyGuidanceError(f"{role} 카메라 영상 {key}이(가) 데이터셋에 없습니다.")
        robot = (robot_loader or load_robot)(settings, profile)
        make_renderer = renderer_factory or _default_renderer
        torso, head = list(request.torso_deg), list(request.head_deg)
        total_episodes = int(source.info["total_episodes"])
        wrist_roles = [role for role in ("left_wrist", "right_wrist") if cameras.get(role)]

        plan = {
            "preparing": 1,
            "states": total_episodes,
            "sample": 0,
            "fit_head": 60,
            "body_check": (
                min(total_episodes, request.sampling.body_episodes) * request.sampling.body_frames_per_episode * 2
                if request.sampling.body_check else 0
            ),
            "lut": len(wrist_roles) * request.sampling.max_lut_frames / request.sampling.lut_stride * 0.2,
            "fit_wrist": 120 * len(wrist_roles),
            "detect": request.sampling.refine_frames * len(wrist_roles) * 3,
            "refine_wrist": 120 * len(wrist_roles),
            "sheet": 10,
            "publish": 1,
        }
        progress = WeightedProgress(reporter, plan)
        report_progress(progress, stage="preparing", completed=1, total=1, unit="items", current_item="캘리브레이션 원본 확인")

        # ---- states
        started = time.monotonic()
        episodes: dict[int, dict[str, Any]] = {}
        for episode_index in range(total_episodes):
            data, metadata = source.episode(episode_index)
            states = _state_matrix(data, profile.state_dim)
            episodes[episode_index] = {"states": states, "metadata": metadata}
            lease()
            report_progress(progress, stage="states", completed=episode_index + 1, total=total_episodes, unit="episodes",
                            current_item="관절 상태 읽기")
        timings["states"] = time.monotonic() - started
        arm_columns = sorted(profile.arm_joints.values())

        def joints(state_row) -> dict[str, float]:
            return joint_values(profile, state_row, torso, head)

        files: dict[str, str] = {}
        record: dict[str, Any] = {
            "schema_version": RECORD_SCHEMA,
            "calibration_id": job_id,
            "robot_profile_id": profile.id,
            "urdf_sha256": profile.urdf_sha256,
            "dataset_id": str(request.dataset_id),
            "dataset_fingerprint": fingerprint,
            "angles": {"torso_deg": torso, "head_deg": head},
            "cameras": cameras,
            "sampling": {},
            "wrists": {},
        }
        sheet_tiles: list[tuple[str, np.ndarray, np.ndarray, np.ndarray]] = []

        # ---- head camera
        started = time.monotonic()
        record["head"] = _fit_head(
            source, root, profile, robot, make_renderer, episodes, joints, request, arm_columns, lease, progress, sheet_tiles,
            safe_regular_path,
        )
        timings["fit_head"] = time.monotonic() - started
        if request.sampling.body_check:
            started = time.monotonic()
            record["head"]["body_check"] = _check_head_body(
                source, root, profile, robot, make_renderer, episodes, joints, request, record["head"], lease, progress,
                staging, files, detector, sheet_tiles, settings, safe_regular_path, DetectorSession,
            )
            timings["body_check"] = time.monotonic() - started

        # ---- wrists
        for role in wrist_roles:
            record["wrists"][role] = _calibrate_wrist(
                role, source, root, profile, robot, make_renderer, episodes, joints, request, lease, progress, staging,
                files, detector, sheet_tiles, timings, settings, safe_regular_path, DetectorSession,
            )

        # ---- sheet
        report_progress(progress, stage="sheet", completed=0, total=1, unit="items", current_item="확인 시트", force=True)
        _write_sheet(staging / "sheet.jpg", sheet_tiles)
        files["sheet.jpg"] = _sha256(staging / "sheet.jpg")
        report_progress(progress, stage="sheet", completed=1, total=1, unit="items", current_item="확인 시트")

        record["runtime_seconds"] = {key: round(value, 1) for key, value in timings.items()}
        record["files"] = files
        scores = {
            "head_iou_moved": record["head"]["score_iou_moved"],
            **(
                {
                    "head_body_kept": record["head"]["body_check"]["kept_share"],
                    # 1.0 = the sampled episodes agree on whether the torso is visible (numbers only in scores)
                    "head_body_consistent": 1.0 if record["head"]["body_check"]["consistent"] else 0.0,
                }
                if "body_check" in record["head"] else {}
            ),
            **{
                f"{role}_iou_lut": record["wrists"][role]["score_iou_lut"] for role in wrist_roles
            },
            **{
                f"{role}_iou_other_arm": record["wrists"][role]["score_iou_other_arm"] for role in wrist_roles
            },
        }
        record["scores"] = scores
        (staging / "record.json").write_text(json.dumps(record, indent=1), encoding="utf-8")
        record_sha256 = _sha256(staging / "record.json")

        report_progress(progress, stage="publish", completed=0, total=1, unit="items", current_item="캘리브레이션 게시", force=True)
        lease()
        with output_lock(settings, f"robot-calibration-{job_id}"):
            if final.exists() or final.is_symlink():
                shutil.rmtree(staging, ignore_errors=True)
                existing = get_record(settings, job_id)
                return {"calibration_id": job_id, "scores": existing.get("scores"), "record_sha256": _sha256(final / "record.json")}
            database.begin_job_finalization(job_id, worker_id=worker_id)
            staging.rename(final)
        _mark(database, job_id, status="succeeded", scores_json=json.dumps(scores), record_sha256=record_sha256,
              dataset_fingerprint=fingerprint, finished_at=utc_now())
        report_progress(progress, stage="publish", completed=1, total=1, unit="items", current_item="캘리브레이션 게시")
        report_progress(progress, stage="complete", completed=1, total=1, unit="items", current_item="캘리브레이션 완료", force=True)
        return {"calibration_id": job_id, "scores": scores, "record_sha256": record_sha256}
    except BaseException as exc:
        shutil.rmtree(staging, ignore_errors=True)
        try:
            _mark(database, job_id, status="failed", error=str(exc)[:500], finished_at=utc_now())
        except Exception:
            pass
        raise


def _default_renderer(robot, profile, intrinsics, *, hull=False):
    from datasetui.robot_body.render import Renderer

    return Renderer(robot, profile, intrinsics, hull=hull)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _frame_size(path: Path, start: int) -> tuple[int, int]:
    from datasetui.segmentation.media import decode_frame

    frame = decode_frame(path, start)
    return frame.shape[1], frame.shape[0]


def most_moving_episode(states_by_episode: dict[int, np.ndarray], arm_columns) -> int:
    """The episode whose arm joints move most over time (sum of per-joint temporal variance).

    The head fit needs moving pixels, so the spread of joint values *within* a
    frame (an arm held still in a bent pose) must not count.
    """
    return max(
        states_by_episode,
        key=lambda index: float(np.var(states_by_episode[index][:, arm_columns], axis=0).sum()),
    )


def _fit_head(source, root, profile, robot, make_renderer, episodes, joints, request, arm_columns, lease, progress,
              sheet_tiles, safe_regular_path) -> dict[str, Any]:
    """Head camera extrinsic from the moving pixels of one episode."""
    from datasetui.robot_body.fit import fit_head_camera, head_rotation, moved_pixel_targets
    from datasetui.robot_body.kinematics import camera_from_link
    from datasetui.robot_body.lut import to_gray

    role = profile.roles["head"]
    key = request.cameras.head
    chosen = request.sampling.head_fit_episode
    if chosen is None:
        chosen = most_moving_episode({index: item["states"] for index, item in episodes.items()}, arm_columns)
    if chosen not in episodes:
        raise RobotBodyGuidanceError(f"머리 피팅 에피소드 {chosen}이(가) 데이터셋에 없습니다.")
    states = episodes[chosen]["states"]
    path, start = source.video_source(chosen, key, episodes[chosen]["metadata"])
    path = safe_regular_path(root, path)
    count = len(states)
    width, height = _frame_size(path, start)
    intrinsics = role.intrinsics.scaled_to(width, height)
    grays: dict[int, np.ndarray] = {}
    rgbs: dict[int, np.ndarray] = {}
    fit_frames = list(range(HEAD_FIT_EVERY, count - 1, HEAD_FIT_EVERY))[:HEAD_FIT_MAX]
    if len(fit_frames) < 3:
        fit_frames = sorted({int(v) for v in np.linspace(count // 6, count - 1, 6)})
    report_progress = _reporter()
    sampled = 0
    # short episodes (fixtures, trimmed clips) are sampled densely enough for a median background
    stride = max(1, min(HEAD_FIT_STRIDE, count // 40))
    for local, rgb in iter_episode_frames(path, start, count, stride):
        grays[local] = to_gray(rgb)
        if local in fit_frames or any(abs(local - f) < stride for f in fit_frames):
            rgbs[local] = rgb
        sampled += 1
        if sampled % 32 == 0:
            lease()
        report_progress(progress, stage="fit_head", completed=min(sampled, 59), total=60, unit="frames",
                        current_item=f"머리 카메라 · 에피소드 {chosen} 프레임 읽기")
    if len(grays) < 8:
        raise RobotBodyError("머리 피팅에 쓸 프레임이 부족합니다.")
    median = np.median(np.stack(list(grays.values())), axis=0)
    # use the sampled frame nearest to each fit frame
    nearest = {f: min(grays, key=lambda g: abs(g - f)) for f in fit_frames}
    targets = moved_pixel_targets([grays[nearest[f]] for f in fit_frames], median)
    hull = make_renderer(robot, profile, intrinsics, hull=True)
    samples = []
    for f, target in zip(fit_frames, targets):
        q = joints(states[nearest[f]])
        samples.append((q, robot.fk(q), target))
    rounds_done = []

    def on_round(index, score):
        rounds_done.append(score)
        report_progress(progress, stage="fit_head", completed=min(60, 30 + 5 * len(rounds_done)), total=60,
                        unit="rounds", current_item=f"머리 카메라 피팅 IoU {score:.3f}")
        lease()

    fit = fit_head_camera(hull, role, samples, on_round=on_round)
    report_progress(progress, stage="fit_head", completed=60, total=60, unit="rounds", current_item="머리 카메라 피팅 완료")
    full = make_renderer(robot, profile, intrinsics)
    R, t = head_rotation(role, fit.d_rpy_deg), np.asarray(fit.t_link_cam_m)
    for f in fit_frames[:: max(1, len(fit_frames) // SHEET_TILES)][:SHEET_TILES]:
        frame_rgb = rgbs.get(nearest[f])
        if frame_rgb is None:
            continue
        q = joints(states[nearest[f]])
        poses = robot.fk(q)
        masks = full.masks(q, camera_from_link(poses, role.link, R, t), poses=poses)
        sheet_tiles.append((f"head ep{chosen} f{nearest[f]}", frame_rgb, targets[fit_frames.index(f)], masks["right"] | masks["left"]))
    return {
        "video_key": key,
        "width": width,
        "height": height,
        "intrinsics": intrinsics.as_dict(),
        "link": role.link,
        "R_link_cam": fit.R_link_cam,
        "t_link_cam_m": fit.t_link_cam_m,
        "d_rpy_deg": fit.d_rpy_deg,
        "score_iou_moved": round(fit.score_iou, 4),
        "score_iou_moved_start": round(fit.start_iou, 4),
        "episode_index": int(chosen),
        "fit_frames": [int(nearest[f]) for f in fit_frames],
    }


def spread_episodes(indices, count: int) -> list[int]:
    """`count` episode indices spread evenly over the dataset, first and last included."""
    ordered = sorted(int(index) for index in indices)
    if len(ordered) <= count:
        return ordered
    picks = np.linspace(0, len(ordered) - 1, count)
    return sorted({ordered[int(round(value))] for value in picks})


def spread_frames(length: int, count: int) -> list[int]:
    """`count` frame indices inside an episode, away from its first and last frame."""
    if length <= 0:
        return []
    return sorted({min(length - 1, int(length * (k + 1) / (count + 1))) for k in range(count)})


def _check_head_body(source, root, profile, robot, make_renderer, episodes, joints, request, head, lease, progress,
                     staging, files, detector, sheet_tiles, settings, safe_regular_path, DetectorSession) -> dict[str, Any]:
    """Rendered torso vs. SAM 3 robot instances on head frames spread over the episodes (body_check)."""
    from PIL import Image

    from datasetui.robot_body.body_check import BODY_MIN_AREA_PX, BODY_PROMPTS, BODY_TOLERANCE_PX, BodyEvidence, support_mask
    from datasetui.robot_body.kinematics import camera_from_link
    from datasetui.segmentation.media import decode_frame

    report_progress = _reporter()
    role = profile.roles["head"]
    key = request.cameras.head
    width, height = int(head["width"]), int(head["height"])
    intrinsics = Intrinsics(**head["intrinsics"])
    R, t = np.asarray(head["R_link_cam"], dtype=float), np.asarray(head["t_link_cam_m"], dtype=float)
    length = ((width * height) / (480 * 640)) ** 0.5
    renderer = make_renderer(robot, profile, intrinsics)
    evidence = BodyEvidence(width, height, tolerance_px=BODY_TOLERANCE_PX * length)
    chosen = spread_episodes(episodes, request.sampling.body_episodes)
    total = max(1, len(chosen) * request.sampling.body_frames_per_episode)
    done = 0
    tile = None
    report_progress(progress, stage="body_check", completed=0, total=total, unit="frames",
                    current_item="머리 카메라 몸통 확인", force=True)
    with DetectorSession(settings, lease, detector=detector) as sam:
        for episode_index in chosen:
            states = episodes[episode_index]["states"]
            path, start = source.video_source(episode_index, key, episodes[episode_index]["metadata"])
            path = safe_regular_path(root, path)
            for local in spread_frames(len(states), request.sampling.body_frames_per_episode):
                rgb = decode_frame(path, start + local)
                if rgb.shape[:2] != (height, width):
                    raise RobotBodyError("머리 카메라 영상 해상도가 에피소드마다 다릅니다.")
                q = joints(states[local])
                poses = robot.fk(q)
                label = renderer.label(q, camera_from_link(poses, role.link, R, t), poses=poses)
                done += 1
                if (label == LABEL_BODY).any():
                    support = np.zeros((height, width), dtype=bool)
                    for prompt in BODY_PROMPTS:
                        support |= support_mask(sam.detect(rgb, prompt))
                    evidence.add(episode_index, label, support)
                    if tile is None:
                        tile = (f"body ep{episode_index} f{local}", rgb, support, label == LABEL_BODY)
                lease()
                report_progress(progress, stage="body_check", completed=done, total=total, unit="frames",
                                current_item=f"머리 카메라 몸통 확인 · 에피소드 {episode_index}")
    keep = evidence.visible(min_area_px=BODY_MIN_AREA_PX * length**2)
    hidden = evidence.hidden(keep)
    summary = {**evidence.summary(keep), "prompts": list(BODY_PROMPTS), "episodes": chosen, "hidden_mask": None}
    if hidden.any():
        relative = "head/body_hidden.png"
        (staging / "head").mkdir(parents=True, exist_ok=True)
        Image.fromarray(hidden.astype(np.uint8) * 255, mode="L").save(staging / relative, format="PNG")
        files[relative] = _sha256(staging / relative)
        summary["hidden_mask"] = relative
        summary["hidden_px"] = int(hidden.sum())
    if tile is not None:
        title, rgb, support, body = tile
        sheet_tiles.append((title, rgb, support, body & ~hidden))
    return summary


def _reporter():
    from datasetui.job_progress import report_progress

    return report_progress


def _calibrate_wrist(role, source, root, profile, robot, make_renderer, episodes, joints, request, lease, progress,
                     staging, files, detector, sheet_tiles, timings, settings, safe_regular_path, DetectorSession) -> dict[str, Any]:
    """Dark-pixel statistics -> finger fit -> rendered lookup -> SAM 3 refinement for one wrist camera."""
    from datasetui.robot_body.fit import refine_wrist_with_sam3
    from datasetui.robot_body.fuse import dilate
    from datasetui.robot_body.kinematics import pose_matrix
    from datasetui.robot_body.lut import (
        FINE_STEP,
        FINE_WINDOW,
        STILL_STEP,
        LutAccumulator,
        add_dark_targets,
        finalize_lut,
        fine_lut,
        finger_targets,
        held_range,
        opening_bin,
        render_lut,
        save_fine_lut,
        save_lut,
        still_lut,
        to_gray,
    )

    report_progress = _reporter()
    spec = profile.roles[role]
    key = request.cameras.as_dict()[role]
    column = profile.gripper_columns[spec.side]
    # episodes with the most varied openings first
    order = sorted(episodes, key=lambda index: -float(np.std(episodes[index]["states"][:, column])))
    stride = request.sampling.lut_stride
    budget = request.sampling.max_lut_frames
    keep_every = max(1, (budget // stride) // max(request.sampling.refine_frames * 4, 1))
    accumulator = None
    kept: list[tuple[int, int, np.ndarray]] = []   # (episode, local, rgb) candidates for the SAM 3 refinement
    used_episodes: list[int] = []
    bin_frames: dict[int, list] = {}   # per opening bin: [frames seen, keep step, thinned (episode, local, opening, rgb)]
    sampled = 0
    width = height = None
    started = time.monotonic()
    for episode_index in order:
        if sampled >= budget:
            break
        states = episodes[episode_index]["states"]
        path, start = source.video_source(episode_index, key, episodes[episode_index]["metadata"])
        path = safe_regular_path(root, path)
        used_episodes.append(int(episode_index))
        for local, rgb in iter_episode_frames(path, start, len(states), stride):
            if accumulator is None:
                height, width = rgb.shape[:2]
                accumulator = LutAccumulator(width, height)
            elif rgb.shape[:2] != (height, width):
                raise RobotBodyError(f"{role} 영상 해상도가 에피소드마다 다릅니다.")
            accumulator.add(to_gray(rgb), float(states[local, column]))
            _keep_bin_frame(bin_frames, opening_bin(accumulator.edges, float(states[local, column])),
                            (episode_index, local, float(states[local, column]), rgb))
            if sampled % keep_every == 0:
                kept.append((episode_index, local, rgb))
            sampled += 1
            if sampled % 64 == 0:
                lease()
                report_progress(progress, stage="lut", completed=min(sampled, budget - 1), total=budget,
                                unit="frames", current_item=f"{role} 그리퍼 룩업 · 에피소드 {episode_index}")
            if sampled >= budget:
                break
    dense_frames = request.sampling.dense_bin_frames
    if accumulator is None or sampled < dense_frames:
        raise RobotBodyError(f"{role} 그리퍼 룩업에 쓸 프레임이 부족합니다.")
    stats = finalize_lut(accumulator, sparse_frames=dense_frames)   # bin counts and the sparse bins, for the record
    timings[f"lut_{role}"] = time.monotonic() - started
    intrinsics = spec.intrinsics.scaled_to(width, height)
    scale = (width * height) / (480 * 640)

    # ---- finger fit: mount pose and finger offset/stroke against the dark fingers of the dense bins
    started = time.monotonic()
    full = make_renderer(robot, profile, intrinsics)
    rounds: list[float] = []

    def on_round(index, score):
        rounds.append(score)
        report_progress(progress, stage="fit_wrist", completed=min(120, 10 * len(rounds)), total=120, unit="rounds",
                        current_item=f"{role} 손가락 피팅 IoU {score:.3f}")
        lease()

    report_progress(progress, stage="fit_wrist", completed=0, total=120, unit="rounds", current_item=f"{role} 손가락 피팅", force=True)
    fit, finger_goals, dense_bins = _fit_wrist_fingers(full, robot, profile, spec, accumulator, dense_frames, scale,
                                                       on_round=on_round)
    timings[f"fit_wrist_{role}"] = time.monotonic() - started
    lut_dilate = max(1, int(round(RENDER_LUT_DILATE_PX * scale**0.5)))
    # provisional own-gripper lookup (fitted fingers rendered per bin) to keep the own gripper out of the SAM 3 targets
    lut = render_lut(_finger_renderer(full, robot, profile, spec, fit), accumulator.edges, accumulator.counts, dilate_px=lut_dilate)

    # ---- SAM 3 refinement against the other arm (pose + fingers together)
    started = time.monotonic()
    own_dilate = REFINE_OWN_DILATE_PX * scale**0.5
    samples: list[tuple[dict[str, float], np.ndarray, np.ndarray]] = []
    tiles: list[tuple[str, np.ndarray, np.ndarray]] = []
    step = max(1, len(kept) // max(request.sampling.refine_frames, 1))
    candidates = kept[::step]
    detected = too_small = 0
    report_progress(progress, stage="detect", completed=0, total=max(len(candidates), 1), unit="frames",
                    current_item=f"{role} SAM 3 팔 탐지", force=True)
    with DetectorSession(settings, lease, detector=detector) as sam:
        for number, (episode_index, local, rgb) in enumerate(candidates, start=1):
            states = episodes[episode_index]["states"]
            own = dilate(lut(float(states[local, column])), own_dilate)
            result = sam.detect(rgb)
            target = np.zeros((height, width), dtype=bool)
            for detection in result.detections:
                if detection.score >= REFINE_MIN_SCORE:
                    target |= result.label == detection.k
            target &= ~own
            detected += bool(target.any())
            too_small += bool(target.any()) and target.sum() < REFINE_MIN_TARGET_PX * scale
            if target.sum() >= REFINE_MIN_TARGET_PX * scale:
                samples.append((joints(states[local]), target, own))
                if len(tiles) < SHEET_TILES * 3:
                    tiles.append((f"{role} ep{episode_index} f{local}", rgb, target))
            if number % 8 == 0:
                lease()
            report_progress(progress, stage="detect", completed=number, total=len(candidates), unit="frames",
                            current_item=f"{role} SAM 3 팔 탐지")
            if len(samples) >= request.sampling.refine_frames:
                break
    timings[f"detect_{role}"] = time.monotonic() - started
    refined = fit
    refine = {"status": "refined", "candidates": len(candidates), "detected": int(detected), "too_small": int(too_small),
              "samples": len(samples)}
    if not samples:
        # the record says so (the web can show it) and the job log warns: the finger fit alone is used
        refine["status"] = "no_samples"
        logger.warning(
            "robot-body calibration %s: SAM 3 refinement of %s found no usable other-arm sample in %d frames "
            "(%d with an arm outside the own gripper, %d of them under %d px); the finger fit alone is used",
            staging.name, role, len(candidates), detected, too_small, int(REFINE_MIN_TARGET_PX * scale),
        )
    if samples:
        started = time.monotonic()
        hull = make_renderer(robot, profile, intrinsics, hull=True)
        rounds.clear()

        def on_refine(index, score):
            rounds.append(score)
            report_progress(progress, stage="refine_wrist", completed=min(120, 20 * len(rounds)), total=120, unit="rounds",
                            current_item=f"{role} 반대팔 보정 IoU {score:.3f}")
            lease()

        report_progress(progress, stage="refine_wrist", completed=0, total=120, unit="rounds",
                        current_item=f"{role} 반대팔 보정", force=True)
        refined = refine_wrist_with_sam3(
            hull, robot, profile, spec, fit, samples,
            finger_targets={_bin_opening(accumulator.edges, index): mask for index, mask in finger_goals.items()},
            finger_renderer=full, on_round=on_refine,
        )
        timings[f"refine_wrist_{role}"] = time.monotonic() - started
        # the refinement must not rotate the fingers off the open bin's dark fingers again
        before = _open_check(_finger_renderer(full, robot, profile, spec, fit), accumulator, finger_goals, scale)
        after = _open_check(_finger_renderer(full, robot, profile, spec, refined), accumulator, finger_goals, scale)
        if before and after and before["ok"] and not after["ok"]:
            refine["status"] = "rejected_open_check"
            refine["open_check"] = after
            logger.warning("robot-body calibration %s: SAM 3 refinement of %s moved the open fingers off their dark "
                           "pixels (%s); the finger fit alone is used", staging.name, role, after)
            refined = fit
    report_progress(progress, stage="refine_wrist", completed=120, total=120, unit="rounds", current_item=f"{role} 보정 완료")

    # ---- own-gripper lookup: the final pose and fingers rendered per opening bin
    started = time.monotonic()
    final_render = _finger_renderer(full, robot, profile, spec, refined)
    lut = render_lut(final_render, accumulator.edges, accumulator.counts, dilate_px=lut_dilate)
    # v2: the dense holding bins (not fitted) also keep their dark pixels near the rendered fingers (the held part
    # and its cable). The fitted closed and open bins keep the render alone: their dark pixels add no gripper there
    # and a stray dark blob of a closed bin would stick out of the mask.
    corridor = np.zeros((height, width), dtype=bool)
    for index in dense_bins:
        corridor |= final_render(_bin_opening(accumulator.edges, index))
    open_bin = _open_bin(accumulator, finger_goals)
    # without an open bin the most open fitted bin is where the gripper holds the part: it keeps its dark pixels too
    fingers_alone = set(finger_goals) if open_bin is not None else {min(finger_goals)}
    dark_goals = {
        index: mask
        for index, mask in finger_targets(
            accumulator, dense_frames=dense_frames, corridor=dilate(corridor, FINGER_CORRIDOR_PX * scale**0.5)
        ).items()
        if index not in fingers_alone
    }
    lut = add_dark_targets(lut, dark_goals, dilate_px=lut_dilate)
    lut_dir = staging / "lut" / role
    for name, digest in save_lut(lut_dir, lut).items():
        files[f"lut/{role}/{name}"] = digest
    # v3: steady frames of the fitted (closed, open) bins take the fingers rendered within 0.01 of their own opening;
    # other steady frames and frames whose opening moves keep the coarse bins above. Only with an open bin, and only
    # when the fingers of episodes spread over the dataset stay within the render (another robot may differ).
    warnings: list[str] = []
    episode_check = None
    still = None
    fine = None
    if open_bin is None:
        warnings.append("no_open_bin")
        logger.warning("robot-body calibration %s: %s has no open bin with two fingers apart (fitted bins %s); "
                       "no finger shape stage and no still lookup", staging.name, role, sorted(finger_goals))
    else:
        use_fine = bool(getattr(settings, "robot_body_wrist_fine_lut", True))
        fine = fine_lut(final_render, dilate_px=lut_dilate) if use_fine else None
        episode_check = _episode_check(source, root, key, episodes, column, final_render, accumulator.edges,
                                       finger_goals, request.sampling.lut_stride, scale, lease, safe_regular_path,
                                       fine=fine)
        warnings += episode_check["warnings"]
        if fine is not None:   # what the episode check measured travels with the lookup (record: image_check)
            hold = (episode_check.get("fine") or {}).get("hold_bins")
            fine.hold_bins = None if hold is None else (int(hold[0]), int(hold[1]))
            fine.hold_near = HOLD_NEAR
        if episode_check["warnings"]:
            logger.warning("robot-body calibration %s: %s episode check %s (share of checked bins: fingers outside "
                           "the render %s; largest render overreach %s px)", staging.name, role, episode_check["warnings"],
                           episode_check["short_share"], episode_check["wide_px"])
        if episode_check["still_ok"] and fine is not None:
            for name, digest in save_fine_lut(lut_dir / "fine", fine).items():
                files[f"lut/{role}/fine/{name}"] = digest
        elif episode_check["still_ok"]:
            still = still_lut(final_render, lut, finger_goals, dilate_px=lut_dilate)
            for name, digest in save_lut(lut_dir / "still", still).items():
                files[f"lut/{role}/still/{name}"] = digest
        fine = fine if episode_check["still_ok"] else None
    timings[f"render_lut_{role}"] = time.monotonic() - started
    # sheet tiles: target vs. prediction with the final pose
    T_ee_cam = pose_matrix(refined.rpy_deg_ee_to_cam, refined.t_ee_cam_m)
    other = "left" if spec.side == "right" else "right"
    for (title, rgb, target), (q, _, own) in list(zip(tiles, samples))[:: max(1, len(samples) // SHEET_TILES)][:SHEET_TILES]:
        poses = robot.fk(q)
        masks = full.masks(q, np.linalg.inv(poses[spec.link] @ T_ee_cam), poses=poses)
        sheet_tiles.append((title, rgb, target, (masks[other] | masks["body"]) & ~own))
    # sheet tiles of the final lookup, with or without SAM 3 samples: a frame of the most open dense bin, of the
    # most closed bin and of a holding bin (the one with the most frames), the bin's lookup mask outlined
    fit_or_dense = set(dense_bins) | set(finger_goals)
    picks = [("open", max(dense_bins)), ("closed", min(fit_or_dense))]
    if dark_goals:
        picks.append(("holding", max(dark_goals, key=lambda index: int(accumulator.counts[index]))))
    sheet_record: dict[str, Any] = {"tiles": [], "missing": []}
    for kind, index in picks:
        frames = bin_frames.get(index, [0, 1, []])[2]
        if not frames or index not in lut.masks:
            sheet_record["missing"].append({"kind": kind, "bin": int(index)})
            continue
        episode_index, local, opening, rgb = frames[len(frames) // 2]
        title = f"{role} {kind} {opening:.2f} ep{episode_index} f{local} +{lut_dilate}px" + (" " + ",".join(warnings) if warnings else "")
        if fine is not None:   # what a steady frame at this opening is applied with
            held = held_range(lut.edges, set(finger_goals), opening, opening)
            mask = fine.union(*fine.window_range(opening, opening, to_gray(rgb), held=held)[:2])
        else:
            mask = (still or lut)(opening)
        outline = mask & dilate(~mask, max(1.0, 2 * scale**0.5))
        sheet_tiles.append((title, rgb, np.zeros_like(mask), outline))
        sheet_record["tiles"].append(title)
    return {
        "video_key": key,
        "side": spec.side,
        "link": spec.link,
        "width": width,
        "height": height,
        "f_px": intrinsics.f,
        "cx": intrinsics.cx,
        "cy": intrinsics.cy,
        "intrinsics": intrinsics.as_dict(),
        "rpy_deg_ee_to_cam": refined.rpy_deg_ee_to_cam,
        "t_ee_cam_m": refined.t_ee_cam_m,
        "T_ee_cam": refined.T_ee_cam,
        "finger_offset_m": round(float(refined.finger_offset_m), 5),
        "finger_stroke_m": round(float(refined.finger_stroke_m), 5) if refined.finger_stroke_m is not None else None,
        "score_iou_lut": round(float(refined.score_iou_lut or 0.0), 4),
        "score_iou_fingers_start": round(float(fit.score_iou_lut or 0.0), 4),
        "score_iou_other_arm": round(float(refined.score_iou_other_arm), 4) if refined.score_iou_other_arm is not None else None,
        "score_iou_other_arm_start": round(float(refined.score_iou_other_arm_start), 4) if refined.score_iou_other_arm_start is not None else None,
        "lut": {"edges": [float(v) for v in lut.edges], "bins": lut.bins, "counts": lut.counts, "sparse": stats.sparse,
                "source": lut.source, "dilate_px": lut.dilate_px, "target_bins": sorted(finger_goals)},
        "lut_frames": int(sampled),
        "lut_episodes": used_episodes,
        "refine_frames": len(samples),
        # absent in older records, which apply without it
        "finger_fit": {"version": FINGER_FIT_VERSION_FINE if fine is not None else FINGER_FIT_VERSION,
                       "fit_bins": sorted(int(i) for i in finger_goals),
                       "fit_openings": {str(int(i)): round(accumulator.mean_opening(i), 4) for i in sorted(finger_goals)},
                       "finger_scale": [round(float(v), 4) for v in refined.finger_scale] if refined.finger_scale else None,
                       "dense_bins": [int(i) for i in dense_bins], "dark_bins": sorted(int(i) for i in dark_goals),
                       "opening_window_frames": OPENING_WINDOW_FRAMES,
                       **({"still_lut": {"dir": f"lut/{role}/still", "bins": still.bins, "step": STILL_STEP}} if still else {}),
                       **({"fine_lut": {"dir": f"lut/{role}/fine", "bins": fine.masks.bins, "step": FINE_STEP,
                                        "window_frames": list(FINE_WINDOW),
                                        "image_check": fine.image_check()}} if fine is not None else {}),
                       "episode_check": episode_check, "warnings": warnings,
                       "open_check": _open_check(final_render, accumulator, finger_goals, scale)},
        "refine": refine,
        "sheet": sheet_record,
    }


def _episode_check(source, root, key, episodes, column, render, edges, goals, stride, scale, lease,
                   safe_regular_path, fine=None) -> dict[str, Any]:
    """Finger fit v3: do the fingers of episodes spread over the whole dataset agree with the final render? Per
    episode and fitted bin with CHECK_MIN_FRAMES sampled steady frames (opening within STILL_STEP over the +-3
    frames that the fusion looks at), the pixels dark in CHECK_DARK_SHARE of them vs. the bare render at their mean
    opening (`lut.finger_reach`, median of the rows, px at 480x640). "short" = the fingers reach out of the render
    (the still lookup leaves only its margin there), "wide" = the render reaches out of the fingers. More than
    CHECK_SHORT_SHARE of the checked bins short: no still lookup; any bin wide: a warning (another robot?).

    With a v4 `fine` lookup the same sampled frames also check holding frames (steady, outside the fitted bins) and
    moving frames: the opening whose bare fingers fit the picture's outer finger edges best vs the bins the frame is
    applied with (`FineLut.window_range`, image check included). More than CHECK_OUTSIDE_BINS bins outside in more
    than CHECK_OUTSIDE_SHARE of a kind's frames: a warning (episode_holding_outside / episode_moving_outside).
    Frames whose picture shows no fingers are counted too (unseen_share; more than CHECK_UNSEEN_SHARE: a warning
    episode_<kind>_unseen), and the steady holding frames give hold_bins: where the picture puts the fingers
    relative to the state's bin (HOLD_BINS_PERCENT), which the apply adds where a picture shows no fingers."""
    from datasetui.robot_body.lut import FINE_WINDOW, STILL_STEP, finger_reach, opening_bin, to_gray

    per_px = scale**-0.5
    rows: list[dict[str, Any]] = []
    # kind -> [frames with an image verdict, outside, image used, no fingers seen]; offsets: the picture's bins minus
    # the state's bin on steady holding frames
    kinds = {"holding": [0, 0, 0, 0], "moving": [0, 0, 0, 0], "offsets": []}
    for episode_index in spread_episodes(sorted(episodes), CHECK_EPISODES):
        states = episodes[episode_index]["states"]
        openings = states[:, column].astype(float)
        path, start = source.video_source(episode_index, key, episodes[episode_index]["metadata"])
        path = safe_regular_path(root, path)
        dark: dict[int, list] = {}   # bin -> [dark-frame count per pixel, frames, opening sum]
        for local, rgb in iter_episode_frames(path, start, len(states), stride):
            near = openings[max(0, local - OPENING_WINDOW_FRAMES): local + OPENING_WINDOW_FRAMES + 1]
            index = opening_bin(edges, float(openings[local]))
            steady = float(near.max() - near.min()) <= STILL_STEP
            if fine is not None and not (steady and index in goals):
                _check_fine_frame(fine, rgb, openings, local, steady, kinds, FINE_WINDOW, to_gray, edges, goals)
            if index not in goals or not steady:
                continue
            entry = dark.setdefault(index, [np.zeros(rgb.shape[:2], dtype=np.int32), 0, 0.0])
            entry[0] += to_gray(rgb) < 90.0
            entry[1] += 1
            entry[2] += float(openings[local])
        lease()
        for index, (count, frames, total) in sorted(dark.items()):
            if frames < CHECK_MIN_FRAMES:
                continue
            drawn = render(total / frames)
            short = finger_reach(drawn, count >= CHECK_DARK_SHARE[0] * frames, corridor_px=CHECK_CORRIDOR_PX / per_px)
            wide = finger_reach(drawn, count >= CHECK_DARK_SHARE[1] * frames, corridor_px=CHECK_CORRIDOR_PX / per_px)
            if short is None or wide is None:
                continue
            rows.append({"episode": int(episode_index), "bin": int(index), "frames": int(frames),
                         "opening": round(total / frames, 4),
                         "short_px": round(float(np.median(short["short"])) * per_px, 1),
                         "wide_px": round(float(np.median(wide["wide"])) * per_px, 1)})
    short_share = sum(row["short_px"] > CHECK_SHORT_PX for row in rows) / len(rows) if rows else None
    wide_px = max((row["wide_px"] for row in rows), default=None)
    warnings = []
    if not rows:
        warnings.append("episode_check_empty")       # no evidence: no still lookup
    elif short_share > CHECK_SHORT_SHARE:
        warnings.append("episode_fingers_outside")   # the still lookup would leave less than its margin there
    if rows and wide_px > CHECK_WIDE_PX:
        warnings.append("episode_render_wide")       # the render is wider than some episode's fingers (another robot?)
    result = {"episodes": rows, "short_share": None if short_share is None else round(short_share, 3), "wide_px": wide_px,
              "still_ok": bool(rows) and short_share <= CHECK_SHORT_SHARE, "warnings": warnings}
    if fine is not None:
        result["fine"], more = _fine_summary(kinds)
        warnings += more
    return result


def _fine_summary(kinds: dict) -> tuple[dict[str, Any], list[str]]:
    """The v4 part of the episode check from the counters of `_check_fine_frame`: per kind frames, outside / image /
    unseen shares, the hold_bins, and the warnings they give."""
    summary: dict[str, Any] = {}
    warnings: list[str] = []
    for kind in ("holding", "moving"):
        frames, outside, image, unseen = kinds[kind]
        share = round(outside / frames, 3) if frames else None
        unseen_share = round(unseen / (frames + unseen), 3) if frames + unseen else None
        summary[kind] = {"frames": frames, "outside_share": share,
                         "image_share": round(image / frames, 3) if frames else None,
                         "unseen_frames": unseen, "unseen_share": unseen_share}
        if frames >= CHECK_KIND_MIN_FRAMES and share > CHECK_OUTSIDE_SHARE:
            warnings.append(f"episode_{kind}_outside")   # the picture's fingers leave the applied mask there
        if frames + unseen >= CHECK_KIND_MIN_FRAMES and unseen_share > CHECK_UNSEEN_SHARE[kind]:
            warnings.append(f"episode_{kind}_unseen")    # the image check cannot see the fingers there
    offsets = np.asarray(kinds["offsets"], dtype=float).reshape(-1, 2)
    summary["hold_bins"] = (
        [int(np.floor(np.percentile(offsets[:, 0], HOLD_BINS_PERCENT[0]))),
         int(np.ceil(np.percentile(offsets[:, 1], HOLD_BINS_PERCENT[1])))]
        if len(offsets) >= CHECK_KIND_MIN_FRAMES else None)
    return summary, warnings


def _check_fine_frame(fine, rgb, openings, local, steady, kinds, window, to_gray, edges, goals) -> None:
    """One sampled holding or moving frame of the v4 episode check (see `_episode_check`): a frame whose picture
    shows no fingers counts as unseen; a steady holding frame whose picture shows them adds the picture's bins minus
    the state's bin to kinds["offsets"] (-> hold_bins)."""
    from PIL import Image

    from datasetui.robot_body.lut import held_range

    kind = "holding" if steady else "moving"
    near = openings[max(0, local - window[0]): local + window[1] + 1]
    low, high = float(near.min()), float(near.max())
    gray = to_gray(rgb)
    size = next(iter(fine.masks.masks.values())).shape
    if gray.shape != size:
        gray = np.asarray(Image.fromarray(gray.astype(np.float32), mode="F").resize((size[1], size[0]), Image.Resampling.BILINEAR))
    first, last, source = fine.window_range(low, high, gray, held=held_range(edges, goals, low, high))
    seen = fine.seen(gray, low)
    entry = kinds[kind]
    if seen is None:
        entry[3] += 1   # no fingers visible enough to judge
        return
    _, near_low, near_high = seen
    entry[0] += 1
    entry[1] += int(near_high < first - CHECK_OUTSIDE_BINS or near_low > last + CHECK_OUTSIDE_BINS)
    entry[2] += int(source == "image")
    if steady:
        kinds["offsets"].append((near_low - fine.bin(low), near_high - fine.bin(high)))


def _keep_bin_frame(store: dict[int, list], index: int, item, cap: int = SHEET_BIN_FRAMES) -> None:
    """Keep an evenly thinned run of at most `cap` decoded frames per opening bin (no extra video reads for
    the sheet): every `step`-th frame of the bin, and the step doubles whenever the run outgrows `cap`."""
    entry = store.setdefault(index, [0, 1, []])
    if entry[0] % entry[1] == 0:
        entry[2].append(item)
        if len(entry[2]) > cap:
            entry[2] = entry[2][::2]
            entry[1] *= 2
    entry[0] += 1


def _finger_renderer(renderer, robot, profile: RobotProfile, spec, fit):
    """opening -> bool silhouette of the gripper body and fingers with a wrist fit's pose and finger stroke."""
    from datasetui.robot_body.fit import _ee_links, shaped_poses
    from datasetui.robot_body.kinematics import finger_values, pose_matrix

    links = _ee_links(robot, profile, spec.side)
    T_ee_cam = pose_matrix(fit.rpy_deg_ee_to_cam, fit.t_ee_cam_m)

    def render(opening: float) -> np.ndarray:
        q = finger_values(profile, spec.side, opening, offset_m=fit.finger_offset_m, stroke_m=fit.finger_stroke_m)
        poses = shaped_poses(robot.fk(q), robot, profile, spec.side, getattr(fit, "finger_scale", None))
        return renderer.silhouette(q, np.linalg.inv(poses[spec.link] @ T_ee_cam), links=links, poses=poses)

    return render


def _bin_opening(edges, index: int) -> float:
    return float(0.5 * (edges[index] + min(edges[index + 1], 1.0)))


def _fit_bins(accumulator, targets: dict[int, np.ndarray], dense_frames: int, corridor: np.ndarray | None = None):
    """The fit targets of finger fit v2: the most closed and the most open bin with dark fingers. The bins in
    between are where the gripper holds the part, and the part's dark pixels beside one finger pull the
    fit into a pose rotated about the view axis. A fully closed bin counts from CLOSED_BIN_MIN_FRAMES frames."""
    from datasetui.robot_body.lut import finger_targets

    chosen = dict(targets)
    if 0 not in chosen and int(accumulator.counts[0]) >= min(CLOSED_BIN_MIN_FRAMES, dense_frames):
        closed = finger_targets(accumulator, dense_frames=min(CLOSED_BIN_MIN_FRAMES, dense_frames), corridor=corridor)
        if 0 in closed:
            chosen[0] = closed[0]
    if len(chosen) <= 2:
        return chosen
    return {index: chosen[index] for index in (min(chosen), max(chosen))}


def _open_tops(goals: dict[int, np.ndarray]):
    """(open bin, its target's finger tops) when the most open target shows two fingers, else None."""
    from datasetui.robot_body.lut import finger_tops

    if len(goals) < 2:
        return None
    index = max(goals)
    tops = finger_tops(goals[index])
    return (index, tops) if tops else None


def _open_check(render, accumulator, goals: dict[int, np.ndarray], scale: float) -> dict[str, Any] | None:
    """Open-bin finger tops of a fit's render vs. the dark fingers: tilt of the top line and top offsets."""
    from datasetui.robot_body.lut import finger_tops, tops_tilt_deg

    found = _open_tops(goals)
    if found is None:
        return None
    index, goal = found
    tops = finger_tops(render(accumulator.mean_opening(index)))
    if tops is None:
        return {"bin": int(index), "ok": False, "target_tilt_deg": round(tops_tilt_deg(goal), 2)}
    tilt = tops_tilt_deg(tops) - tops_tilt_deg(goal)
    offsets = [int(tops[k][0] - goal[k][0]) for k in (0, 1)]
    return {
        "bin": int(index),
        "target_tilt_deg": round(tops_tilt_deg(goal), 2),
        "render_tilt_deg": round(tops_tilt_deg(tops), 2),
        "top_offset_px": offsets,
        "ok": bool(abs(tilt) <= OPEN_CHECK_TILT_DEG and max(map(abs, offsets)) <= OPEN_CHECK_TOP_PX * scale**0.5),
    }


def _fit_wrist_fingers(renderer, robot, profile: RobotProfile, spec, accumulator, dense_frames: int, scale: float,
                       *, on_round=None):
    """Finger fit (v2) on the most closed and the most open bin (`_fit_bins`). Pass 1 (coordinate pattern
    search) from the profile's start poses against every dark component of those bins; pass 2 (Nelder-Mead,
    which moves the coupled camera distance and finger offset together) from that pose against the dark
    pixels within FINGER_CORRIDOR_PX of its rendered fingers, which drops the robot body or a held cable that
    stayed dark in a bin; pass 3 (Nelder-Mead from pass 2) also holds the open bin's finger tops to the dark
    fingers' (`fit.tops_penalty`), which the IoU alone leaves loose (a pose rotated about the view axis);
    v3 (`_fit_finger_shape`) only when the targets have an open bin (`_open_bin`).
    Returns (fit, {bin index: target mask}, dense bins with dark fingers)."""
    from datasetui.robot_body.fit import fit_wrist_from_lut
    from datasetui.robot_body.fuse import dilate
    from datasetui.robot_body.lut import finger_targets

    def opening_of(index: int) -> float:
        return _bin_opening(accumulator.edges, index)

    targets = finger_targets(accumulator, dense_frames=dense_frames) or finger_targets(accumulator, dense_frames=1)
    if not targets:
        raise RobotBodyError("손가락 피팅에 쓸 어두운 손가락 픽셀이 없습니다.")
    dense_bins = sorted(targets)
    goals = _fit_bins(accumulator, targets, dense_frames)
    first = fit_wrist_from_lut(renderer, robot, profile, spec, {opening_of(i): m for i, m in goals.items()}, on_round=on_round)
    render = _finger_renderer(renderer, robot, profile, spec, first)
    corridor = np.zeros((accumulator.height, accumulator.width), dtype=bool)
    for index in goals:
        corridor |= render(opening_of(index))
    corridor = dilate(corridor, FINGER_CORRIDOR_PX * scale**0.5)
    refined = finger_targets(accumulator, dense_frames=min(dense_frames, max(int(accumulator.counts[i]) for i in goals)),
                             corridor=corridor)
    refined = {index: mask for index, mask in _fit_bins(accumulator, refined, dense_frames, corridor).items() if index in goals}
    if not refined:
        return first, goals, dense_bins
    goal = {opening_of(i): m for i, m in refined.items()}
    steps = (4.0, 4.0, 4.0, 0.01, 0.01, 0.01, 0.006, 0.006)
    second = fit_wrist_from_lut(renderer, robot, profile, spec, goal, steps=steps, starts=[_fit_params(first)],
                                method="simplex", on_round=on_round)
    found = _open_tops(refined)
    third = second
    if found is not None:
        # from the best IoU pose, hold the open fingers' tops to the dark fingers' (a penalty-free pose stays put)
        third = fit_wrist_from_lut(renderer, robot, profile, spec, goal, steps=steps, starts=[_fit_params(second)],
                                   method="simplex", tops=(opening_of(found[0]), found[1]), on_round=on_round)
    if _open_bin(accumulator, refined) is None:
        # no open bin to hold the fingers' tops: no last stage and no still lookup
        return third, refined, dense_bins
    return _fit_finger_shape(renderer, robot, profile, spec, accumulator, refined, third, on_round=on_round), refined, dense_bins


def _open_bin(accumulator, goals: dict[int, np.ndarray]):
    """(open bin, its target's finger tops) for finger fit v3: the most open target shows two fingers apart and its
    frames are at least OPEN_BIN_MIN_OPENING open on average; else None (a wrist whose most open dense bin holds the
    part: a fit against it is no finger fit)."""
    found = _open_tops(goals)
    if found is None or accumulator.mean_opening(found[0]) < OPEN_BIN_MIN_OPENING:
        return None
    return found


def _fit_finger_shape(renderer, robot, profile: RobotProfile, spec, accumulator, goals: dict[int, np.ndarray], start,
                      *, on_round=None):
    """Finger fit v3, last stage: from `start`, the pose and finger offset/stroke with the fingers rendered at the
    profile's finger thickness and width (`finger_shape_scale`, fixed: fitted free per calibration it trades off
    against the camera distance), against the same targets placed at the mean opening of their bins' frames (the
    closed bin's frames sit near 0, not at its centre), with the open fingers' tops held. A short Nelder-Mead from
    each of SHAPE_ROLL_STARTS_DEG, then a full one from the best: the IoU has more than one optimum in the roll."""
    from datasetui.robot_body.fit import fit_wrist_from_lut

    goal = {accumulator.mean_opening(index): mask for index, mask in goals.items()}
    found = _open_bin(accumulator, goals)
    tops = (accumulator.mean_opening(found[0]), found[1]) if found else None
    scale = profile.finger_shape_scale
    # the pose of the mesh as modelled is a poor start for the shaped fingers (IoU 0.72-0.78; a Nelder-Mead from there
    # can stop at 0.86 where 0.95 exists): a coordinate search adapts it first
    adapted = fit_wrist_from_lut(renderer, robot, profile, spec, goal, steps=SHAPE_ADAPT_STEPS, starts=[_fit_params(start)],
                                 tops=tops, finger_scale=scale, on_round=on_round)
    base = _fit_params(adapted)
    starts = [[base[0] + roll, *base[1:]] for roll in SHAPE_ROLL_STARTS_DEG]
    short = fit_wrist_from_lut(renderer, robot, profile, spec, goal, steps=SHAPE_STEPS, starts=starts, refine_top=len(starts),
                               method="simplex", tops=tops, finger_scale=scale, max_evaluations=SHAPE_START_EVALUATIONS,
                               on_round=on_round)
    return fit_wrist_from_lut(renderer, robot, profile, spec, goal, steps=SHAPE_STEPS, starts=[_fit_params(short)],
                              method="simplex", tops=tops, finger_scale=scale, on_round=on_round)


def _fit_params(fit) -> list[float]:
    return [*fit.rpy_deg_ee_to_cam, *fit.t_ee_cam_m, fit.finger_offset_m, fit.finger_stroke_m]


def _write_sheet(path: Path, tiles: list[tuple[str, np.ndarray, np.ndarray, np.ndarray]]) -> None:
    """Contact sheet: target (orange) and prediction (green) over the frame, up to 6 per row."""
    from PIL import Image, ImageDraw

    if not tiles:
        Image.new("RGB", (64, 64), "black").save(path, format="JPEG", quality=85)
        return
    columns = 6
    rows = (len(tiles) + columns - 1) // columns
    tile_width = max(t[1].shape[1] for t in tiles)
    tile_height = max(t[1].shape[0] for t in tiles)
    sheet = Image.new("RGB", (tile_width * columns, tile_height * rows), "black")
    for index, (title, rgb, target, prediction) in enumerate(tiles):
        canvas = np.asarray(rgb, dtype=np.float32).copy()
        canvas[target] = canvas[target] * 0.5 + np.array([255.0, 140.0, 40.0]) * 0.5
        canvas[prediction] = canvas[prediction] * 0.5 + np.array([60.0, 220.0, 60.0]) * 0.5
        image = Image.fromarray(canvas.astype(np.uint8), mode="RGB")
        ImageDraw.Draw(image).text((6, 6), title, fill=(255, 255, 255))
        sheet.paste(image, ((index % columns) * tile_width, (index // columns) * tile_height))
    sheet.save(path, format="JPEG", quality=85)
