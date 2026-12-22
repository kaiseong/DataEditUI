from __future__ import annotations

import json
import ipaddress
import math
import re
import unicodedata
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StrictInt,
    field_serializer,
    field_validator,
    model_serializer,
    model_validator,
)

from datasetui.huggingface import validate_dataset_name


PROFILE_NAME_PATTERN = re.compile(r"^[^\x00-\x1f\x7f]+$")
JobStatus = Literal[
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "interrupted",
]
StorageArea = Literal["raw", "derived"]
DatasetReadiness = Literal["ready", "incomplete", "unsupported", "invalid"]
HuggingFaceDatasetStatus = Literal[
    "not_downloaded",
    "queued",
    "downloading",
    "ready",
    "update_available",
    "incomplete",
    "validation_failed",
]


def normalize_profile_name(value: str) -> str:
    name = " ".join(unicodedata.normalize("NFKC", value).strip().split())
    if not name:
        raise ValueError("profile name cannot be empty")
    if len(name) > 80:
        raise ValueError("profile name must be at most 80 characters")
    if not PROFILE_NAME_PATTERN.fullmatch(name):
        raise ValueError("profile name cannot contain control characters")
    return name


def normalize_recipe_name(value: str) -> str:
    name = " ".join(unicodedata.normalize("NFKC", value).strip().split())
    if not name:
        raise ValueError("recipe name cannot be empty")
    if len(name) > 100:
        raise ValueError("recipe name must be at most 100 characters")
    if not PROFILE_NAME_PATTERN.fullmatch(name):
        raise ValueError("recipe name cannot contain control characters")
    return name


def normalize_dataset_name(value: str) -> str:
    name = value.strip()
    if not name:
        raise ValueError("dataset name cannot be empty")
    if len(name) > 120:
        raise ValueError("dataset name must be at most 120 characters")
    if any(unicodedata.category(character) == "Cc" for character in name):
        raise ValueError("dataset name cannot contain control characters")
    return name


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProfileCreate(StrictModel):
    name: str

    _normalize_name = field_validator("name")(normalize_profile_name)


class ProfileUpdate(StrictModel):
    name: str | None = None
    archived: bool | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        return normalize_profile_name(value) if value is not None else None

    @model_validator(mode="after")
    def require_change(self) -> "ProfileUpdate":
        if self.name is None and self.archived is None:
            raise ValueError("name or archived is required")
        return self


class Profile(StrictModel):
    id: str
    name: str
    created_at: str
    updated_at: str
    archived_at: str | None


class JobCreate(StrictModel):
    kind: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9._-]*$")
    profile_id: str
    payload: dict[str, Any] = Field(default_factory=dict)
    idempotency_key: str = Field(min_length=1, max_length=120)


class JobCancel(StrictModel):
    profile_id: str = Field(min_length=1)


class JobAcknowledgeMany(StrictModel):
    profile_id: str = Field(min_length=1)
    # One page of the job history at most.
    job_ids: list[str] = Field(min_length=1, max_length=200)


class HuggingFaceDeleteCreate(StrictModel):
    profile_id: str = Field(min_length=1)
    expected_repo_id: str = Field(min_length=1, max_length=160)
    expected_commit_sha: str = Field(pattern=r"^[0-9a-f]{40}$")
    confirmed: Literal[True]
    idempotency_key: str = Field(min_length=1, max_length=120)


class TrashPurgeItem(StrictModel):
    dataset_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    expected_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")


class DatasetTrashEmptyCreate(StrictModel):
    profile_id: str = Field(min_length=1)
    items: list[TrashPurgeItem] = Field(min_length=1, max_length=500)
    confirmed: Literal[True]
    idempotency_key: str = Field(min_length=1, max_length=120)


class Job(StrictModel):
    @field_serializer("payload")
    def public_payload(self, value: dict[str, Any]) -> dict[str, Any]:
        if self.kind not in {
            "segmentation.preview",
            "segmentation.sample",
        } or not isinstance(value.get("spec"), dict):
            return value
        return {
            **value,
            "spec": {
                key: item
                for key, item in value["spec"].items()
                if key != "background_base64"
            },
        }

    id: str
    kind: str
    queue_name: str
    status: JobStatus
    profile_id: str
    payload: dict[str, Any]
    result: dict[str, Any] | None
    # "summary" when a list request asked for compact results (large lists dropped).
    result_detail: Literal["full", "summary"] = "full"
    progress: dict[str, Any] | None = None
    error_code: str | None
    error_message: str | None
    idempotency_key: str
    rq_job_id: str | None
    created_at: str
    enqueued_at: str | None
    started_at: str | None
    finished_at: str | None
    cancellation_requested: bool = False
    cancellation_requested_at: str | None = None
    cancellation_guarded_at: str | None = None
    validation_job_id: str | None = None
    wait_reason: str | None = None
    queue_position: int | None = None
    profile_name: str | None = None
    # Claims so far; above 1 the job is being retried after its worker stopped.
    attempt: int = 0
    # The owner marked this failure as seen (it leaves "확인 필요").
    acknowledged_at: str | None = None
    # Name of the dataset the job works on (list responses only).
    dataset_name: str | None = None
    # A folded segmentation batch (list with fold_batches=true): batch_id, total,
    # counts per status of its current previews, failures not yet acknowledged
    # ("attention") and the batch's state ("status", also the row's status).
    batch_summary: dict[str, Any] | None = None
    # A queued job's wait (list responses): kind, status and profile_name of the
    # job just ahead of it, or of the job its worker runs when it is next.
    queue_ahead: dict[str, Any] | None = None


class JobEvent(StrictModel):
    sequence: int
    event_type: str
    payload: dict[str, Any]
    created_at: str


class SystemVersion(StrictModel):
    release: str
    commit: str


class QueueWorkers(StrictModel):
    queue: str
    workers: int
    # False: new jobs of this queue wait until a worker (or the adaptive pool) runs.
    served: bool


class MaintenanceNotice(StrictModel):
    message: str
    until: str


class SystemHealth(StrictModel):
    ok: bool
    service: str
    database: Literal["ok", "error"]
    queue: Literal["ok", "error"]
    schema_versions: list[int]
    version: SystemVersion
    queues: list[QueueWorkers] = []
    notice: MaintenanceNotice | None = None


class DatasetFileProblem(StrictModel):
    """A file count that does not match the dataset's metadata: ``exact``
    expects exactly ``expected``, otherwise (v3.0 without its meta/episodes
    read) at least that many. ``basis`` "info" counts against
    meta/info.json's total_episodes, "episodes" against the files a v3.0
    meta/episodes points to; ``what`` "episodes" is the number of episodes
    meta/episodes lists. ``cut``: data files there whose end is not a
    parquet footer."""

    what: Literal["data", "video", "episodes"]
    key: str | None
    files: int
    expected: int
    exact: bool
    basis: Literal["info", "episodes"] = "info"
    cut: int = 0


class DatasetFileCheck(StrictModel):
    data_files: int
    video_files: dict[str, int]
    problems: list[DatasetFileProblem]


class Dataset(StrictModel):
    id: str
    storage_area: StorageArea
    relative_path: str
    name: str
    codebase_version: str | None
    readiness: DatasetReadiness
    robot_type: str | None
    total_episodes: int | None
    total_frames: int | None
    total_tasks: int | None
    fps: float | None
    fingerprint: str
    scan_error: str | None
    first_seen_at: str
    last_seen_at: str
    available: bool
    # Bytes of the dataset's files at its last scan; None until scanned again.
    total_bytes: int | None = None
    # Data and video files found at the last scan against meta/info.json;
    # None until scanned again (or not ready). A warning only.
    file_check: DatasetFileCheck | None = None


class DerivedDataset(StrictModel):
    """A dataset made from another one: its registry row as it is now
    and the newest job that made it (merge, curation, conversion, export)."""

    dataset: Dataset
    trashed: bool
    job_id: str
    kind: str
    finished_at: str | None


class DatasetCounts(StrictModel):
    """Rows matching the list filters (all pages): total, viewable (ready and
    present), per storage area and missing."""

    total: int
    ready: int
    raw: int
    derived: int
    missing: int


class DatasetWorkCounts(StrictModel):
    flags: int
    annotations: int
    recipes: int


class DatasetSegmentationUsage(StrictModel):
    profile_id: str
    profile_name: str | None
    workspaces: int
    batches: int
    # Templates (not put away) whose snapshot names the dataset.
    templates: int = 0


class DatasetSameContent(StrictModel):
    id: str
    name: str
    storage_area: StorageArea
    relative_path: str


class DatasetUsage(StrictModel):
    dataset_id: str
    segmentation: list[DatasetSegmentationUsage]
    current_version: DatasetWorkCounts
    previous_versions: DatasetWorkCounts
    same_content: list[DatasetSameContent]


class DatasetUsageRequest(StrictModel):
    dataset_ids: list[str] = Field(min_length=1, max_length=500)


class DatasetUpdate(StrictModel):
    name: str
    expected_name: str

    _normalize_name = field_validator("name")(normalize_dataset_name)


class DatasetTrashCreate(StrictModel):
    profile_id: str
    expected_name: str = Field(min_length=1, max_length=160)
    expected_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")


class DatasetTrashRestore(StrictModel):
    profile_id: str
    expected_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")


class DatasetTrashEntry(StrictModel):
    dataset: Dataset
    original_relative_path: str
    trashed_at: str | None
    state: Literal[
        "moving",
        "trashed",
        "restoring",
        "recovery_required",
        "purge_queued",
        "purging",
        "purged",
    ]
    # Who asked for the last move or restore (a restore records its
    # requester here); trashed_by_* is who moved the dataset to the trash.
    requested_by_profile_id: str
    requested_by_profile_name: str | None = None
    trashed_by_profile_id: str | None = None
    trashed_by_profile_name: str | None = None


class EpisodeFlagChange(StrictModel):
    episode_index: int = Field(ge=0)
    flagged: bool


class EpisodeFlagPatch(StrictModel):
    profile_id: str
    expected_revision: int = Field(ge=0)
    changes: list[EpisodeFlagChange] = Field(min_length=1, max_length=500)

    @field_validator("changes")
    @classmethod
    def require_unique_episodes(
        cls, value: list[EpisodeFlagChange]
    ) -> list[EpisodeFlagChange]:
        indices = [change.episode_index for change in value]
        if len(indices) != len(set(indices)):
            raise ValueError("each episode may appear only once")
        return value


class EpisodeFlags(StrictModel):
    dataset_id: str
    dataset_fingerprint: str
    profile_id: str
    revision: int
    episode_indices: list[int]
    updated_at: str | None


AnnotationRole = Literal["user", "assistant", "system", "tool"]
AnnotationStyle = Literal[
    "task_aug", "subtask", "plan", "memory", "interjection", "vqa"
]


class SayToolArguments(StrictModel):
    text: str = Field(min_length=1, max_length=2000)


class AnnotationToolFunction(StrictModel):
    name: Literal["say"]
    arguments: SayToolArguments


class AnnotationToolCall(StrictModel):
    type: Literal["function"]
    function: AnnotationToolFunction


def _require_text(value: Any, field: str, *, maximum: int = 500) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError(f"VQA {field} must be non-empty text")
    return value


def _require_unit_coordinates(value: Any, field: str, length: int) -> None:
    if not isinstance(value, list) or len(value) != length:
        raise ValueError(f"VQA {field} has an invalid shape")
    if any(
        isinstance(item, bool)
        or not isinstance(item, (int, float))
        or not math.isfinite(float(item))
        or float(item) < 0
        or float(item) > 1
        for item in value
    ):
        raise ValueError(f"VQA {field} coordinates must be between 0 and 1")


def validate_vqa_answer(content: str) -> None:
    try:
        answer = json.loads(content)
    except json.JSONDecodeError as exc:
        raise ValueError("VQA assistant content must be valid JSON") from exc
    if not isinstance(answer, dict):
        raise ValueError("VQA assistant content must be a JSON object")
    keys = set(answer)
    if "detections" in answer:
        if keys != {"detections"} or not isinstance(answer["detections"], list):
            raise ValueError("VQA detections answer is invalid")
        if not 1 <= len(answer["detections"]) <= 100:
            raise ValueError("VQA detections must contain 1 to 100 items")
        for detection in answer["detections"]:
            if not isinstance(detection, dict) or not set(detection) <= {
                "label",
                "bbox_format",
                "bbox",
                "camera",
            }:
                raise ValueError("VQA detection is invalid")
            _require_text(detection.get("label"), "label")
            if detection.get("bbox_format") not in {"xyxy", "xywh"}:
                raise ValueError("VQA bbox_format must be xyxy or xywh")
            _require_unit_coordinates(detection.get("bbox"), "bbox", 4)
        return
    if "point" in answer:
        if not {"label", "point_format", "point"} <= keys or not keys <= {
            "label",
            "point_format",
            "point",
            "camera",
        }:
            raise ValueError("VQA keypoint answer is invalid")
        _require_text(answer.get("label"), "label")
        if answer.get("point_format") != "xy":
            raise ValueError("VQA point_format must be xy")
        _require_unit_coordinates(answer.get("point"), "point", 2)
        return
    if "count" in answer:
        if not {"label", "count"} <= keys or not keys <= {"label", "count", "note"}:
            raise ValueError("VQA count answer is invalid")
        _require_text(answer.get("label"), "label")
        count = answer.get("count")
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise ValueError("VQA count must be a non-negative integer")
        if "note" in answer:
            _require_text(answer["note"], "note", maximum=2000)
        return
    if "attribute" in answer:
        if keys != {"label", "attribute", "value"}:
            raise ValueError("VQA attribute answer is invalid")
        _require_text(answer.get("label"), "label")
        _require_text(answer.get("attribute"), "attribute")
        _require_text(answer.get("value"), "value", maximum=2000)
        return
    if "relation" in answer:
        if keys != {"subject", "relation", "object"}:
            raise ValueError("VQA spatial answer is invalid")
        _require_text(answer.get("subject"), "subject")
        _require_text(answer.get("relation"), "relation")
        _require_text(answer.get("object"), "object")
        return
    raise ValueError("VQA assistant answer has an unsupported shape")


class LanguageAnnotationAtom(StrictModel):
    role: AnnotationRole
    content: str | None = Field(default=None, max_length=16_000)
    style: AnnotationStyle | None
    timestamp: float = Field(ge=0, le=1_000_000_000, allow_inf_nan=False)
    camera: str | None = Field(default=None, min_length=1, max_length=200)
    tool_calls: list[AnnotationToolCall] | None = Field(default=None, max_length=4)

    @field_validator("content")
    @classmethod
    def reject_control_content(cls, value: str | None) -> str | None:
        if value is not None and ("\x00" in value or "\r" in value):
            raise ValueError("annotation content contains unsupported characters")
        return value

    @field_validator("camera")
    @classmethod
    def validate_camera(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if (
            not value.startswith("observation.")
            or "/" in value
            or "\\" in value
            or any(ord(character) < 32 or ord(character) == 127 for character in value)
        ):
            raise ValueError("annotation camera is invalid")
        return value

    @model_validator(mode="after")
    def validate_atom(self) -> "LanguageAnnotationAtom":
        has_content = self.content is not None and bool(self.content.strip())
        has_tools = bool(self.tool_calls)
        if not has_content and not has_tools:
            raise ValueError("annotation requires content or a tool call")
        if self.style is None:
            if self.role != "assistant" or not has_tools or has_content:
                raise ValueError(
                    "speech annotations require an assistant say tool call"
                )
        elif has_tools:
            raise ValueError("tool calls are allowed only for speech annotations")
        if self.style == "vqa":
            if self.camera is None or self.role not in {"user", "assistant"}:
                raise ValueError(
                    "VQA annotations require a camera and user/assistant role"
                )
            if self.role == "assistant":
                validate_vqa_answer(self.content or "")
        elif self.camera is not None:
            raise ValueError("only VQA annotations may select a camera")
        return self


class EpisodeAnnotationsPut(StrictModel):
    profile_id: str
    expected_revision: int = Field(ge=0)
    task_override: str | None = Field(default=None, max_length=1000)
    atoms: list[LanguageAnnotationAtom] = Field(default_factory=list, max_length=1000)

    @field_validator("task_override")
    @classmethod
    def normalize_task_override(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            return None
        if "\x00" in normalized or "\r" in normalized:
            raise ValueError("task override contains unsupported characters")
        return normalized

    @field_validator("atoms")
    @classmethod
    def require_unique_atoms(
        cls, value: list[LanguageAnnotationAtom]
    ) -> list[LanguageAnnotationAtom]:
        encoded = [atom.model_dump_json() for atom in value]
        if len(encoded) != len(set(encoded)):
            raise ValueError("duplicate annotations are not allowed")
        return value


class EpisodeAnnotations(StrictModel):
    dataset_id: str
    dataset_fingerprint: str
    profile_id: str
    episode_index: int
    revision: int
    task_override: str | None
    atoms: list[LanguageAnnotationAtom]
    updated_at: str | None


CurationSelectionMode = Literal["all", "flagged", "unflagged"]
CurationOperation = Literal["subset", "delete_flagged", "train_eval_split"]


class TrainEvalSplitConfig(StrictModel):
    method: Literal["flagged", "random", "explicit"] = "flagged"
    eval_percent: float = Field(default=20.0, ge=0, le=100, allow_inf_nan=False)
    seed: int = Field(default=0, ge=0, le=2_147_483_647)
    eval_episode_indices: list[StrictInt] | None = None

    @model_serializer(mode="wrap")
    def serialize_membership(
        self, handler: SerializerFunctionWrapHandler
    ) -> dict[str, Any]:
        result = handler(self)
        if self.eval_episode_indices is None:
            result.pop("eval_episode_indices", None)
        return result

    @model_validator(mode="after")
    def validate_explicit_membership(self) -> "TrainEvalSplitConfig":
        if self.method == "explicit":
            indices = self.eval_episode_indices
            if not indices:
                raise ValueError("explicit split requires Eval episode indices")
            if any(index < 0 for index in indices):
                raise ValueError("Eval episode indices must be non-negative")
            if len(indices) != len(set(indices)):
                raise ValueError("Eval episode indices cannot contain duplicates")
        elif self.eval_episode_indices is not None:
            raise ValueError("Eval episode indices require the explicit split method")
        return self


class TrimEpisodeOverride(StrictModel):
    start_frame: int = Field(ge=0)
    end_frame: int = Field(gt=0)

    @model_validator(mode="after")
    def validate_bounds(self) -> "TrimEpisodeOverride":
        if self.end_frame <= self.start_frame:
            raise ValueError("trim end frame must be after start frame")
        return self


class TrimConfig(StrictModel):
    enabled: bool = False
    # Missing fields in existing recipes/clients retain the original behavior.
    recompute_statistics: bool = True
    method: Literal["legacy_motion", "stationary"] = "legacy_motion"
    state_epsilon: float = Field(default=0.0005, gt=0, allow_inf_nan=False)
    threshold: float = Field(default=0.02, ge=0, le=10)
    hold_time_s: float = Field(default=0.5, gt=0, le=30)
    margin_s: float = Field(default=1.0, ge=0, le=60)
    start_hold_time_s: float | None = Field(default=None, gt=0, le=30)
    end_hold_time_s: float | None = Field(default=None, gt=0, le=30)
    start_margin_s: float | None = Field(default=None, ge=0, le=60)
    end_margin_s: float | None = Field(default=None, ge=0, le=60)
    dimensions: list[str] = Field(default_factory=list, max_length=256)
    episode_overrides: dict[int, TrimEpisodeOverride] = Field(
        default_factory=dict, max_length=500
    )

    @field_validator("dimensions")
    @classmethod
    def validate_dimensions(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item or len(item) > 160 for item in cleaned):
            raise ValueError("trim dimensions must be non-empty names")
        if len(cleaned) != len(set(cleaned)):
            raise ValueError("trim dimensions cannot contain duplicates")
        return cleaned

    @model_validator(mode="after")
    def validate_stationary_dimensions(self) -> "TrimConfig":
        if self.method == "stationary" and self.dimensions:
            raise ValueError(
                "stationary trim always uses every observation.state dimension"
            )
        return self


class TrimPreviewRequest(StrictModel):
    trim_config: TrimConfig
    episode_indices: list[int] = Field(min_length=1, max_length=20)


class TrimPreviewEpisode(StrictModel):
    episode_index: int
    length: int | None = None
    start_frame: int | None = None
    end_frame: int | None = None
    method: str | None = None
    error: str | None = None


class TrimPreview(StrictModel):
    episodes: list[TrimPreviewEpisode]


class RelativeScratch(StrictModel):
    limit_bytes: int
    # Recorded length of every episode; empty when the source keeps none.
    episode_lengths: dict[int, int]


class RelativeActionConfig(StrictModel):
    enabled: bool = False
    dimensions: list[str] = Field(default_factory=list, max_length=256)
    chunk_size: int = Field(default=50, ge=1, le=1024, strict=True)

    @field_validator("dimensions")
    @classmethod
    def validate_dimensions(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if any(not item or len(item) > 160 for item in cleaned):
            raise ValueError("relative action dimensions must be non-empty names")
        if len(cleaned) != len(set(cleaned)):
            raise ValueError("relative action dimensions cannot contain duplicates")
        return cleaned

    @model_validator(mode="after")
    def require_dimensions(self) -> "RelativeActionConfig":
        if self.enabled and not self.dimensions:
            raise ValueError("relative action requires at least one dimension")
        return self


class CurationRecipeCreate(StrictModel):
    profile_id: str
    name: str
    selection_mode: CurationSelectionMode
    operation: CurationOperation = "subset"
    trim_config: TrimConfig = Field(default_factory=TrimConfig)
    include_annotations: bool = False
    relative_action: RelativeActionConfig = Field(default_factory=RelativeActionConfig)
    split_config: TrainEvalSplitConfig = Field(
        default_factory=lambda: TrainEvalSplitConfig(method="random")
    )

    _normalize_name = field_validator("name")(normalize_recipe_name)


class CurationRecipeUpdate(StrictModel):
    profile_id: str
    name: str | None = None
    selection_mode: CurationSelectionMode | None = None
    operation: CurationOperation | None = None
    trim_config: TrimConfig | None = None
    include_annotations: bool | None = None
    relative_action: RelativeActionConfig | None = None
    split_config: TrainEvalSplitConfig | None = None
    archived: bool | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str | None:
        return normalize_recipe_name(value) if value is not None else None

    @model_validator(mode="after")
    def require_change(self) -> "CurationRecipeUpdate":
        if all(
            value is None
            for value in (
                self.name,
                self.selection_mode,
                self.operation,
                self.trim_config,
                self.include_annotations,
                self.relative_action,
                self.split_config,
                self.archived,
            )
        ):
            raise ValueError("at least one recipe change is required")
        return self


class CurationRecipe(StrictModel):
    id: str
    dataset_id: str
    dataset_fingerprint: str
    profile_id: str
    name: str
    selection_mode: CurationSelectionMode
    operation: CurationOperation
    trim_config: TrimConfig
    include_annotations: bool
    relative_action: RelativeActionConfig
    split_config: TrainEvalSplitConfig
    created_at: str
    updated_at: str
    archived_at: str | None


class CurationRecipeSnapshotCreate(StrictModel):
    profile_id: str


class CurationRecipeSnapshot(StrictModel):
    id: str
    recipe_id: str
    dataset_id: str
    dataset_fingerprint: str
    profile_id: str
    recipe_name: str
    selection_mode: CurationSelectionMode
    operation: CurationOperation
    trim_config: TrimConfig
    include_annotations: bool
    relative_action: RelativeActionConfig
    split_config: TrainEvalSplitConfig
    annotation_episode_indices: list[int]
    flag_revision: int
    flagged_episode_indices: list[int]
    selected_episode_indices: list[int]
    eval_episode_indices: list[int]
    created_at: str


class CurationRunCreate(StrictModel):
    profile_id: str
    output_name: str = Field(
        min_length=1,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )
    idempotency_key: str = Field(min_length=1, max_length=120)

    @field_validator("output_name")
    @classmethod
    def validate_output_name(cls, value: str) -> str:
        if ".." in value:
            raise ValueError("invalid output name")
        return value


class HuggingFaceDataset(StrictModel):
    repo_id: str
    name: str
    private: bool
    gated: bool
    downloads: int
    likes: int
    last_modified: str | None
    latest_commit_sha: str
    current_commit_sha: str | None
    tags: list[str]
    status: HuggingFaceDatasetStatus


class HuggingFaceRevision(StrictModel):
    name: str
    kind: Literal["branch", "tag"]
    commit_sha: str


class HuggingFaceImportCreate(StrictModel):
    profile_id: str
    dataset_name: str = Field(min_length=1, max_length=96)
    requested_revision: str = Field(min_length=1, max_length=200)
    commit_sha: str = Field(pattern=r"^[0-9a-f]{40}$")
    idempotency_key: str = Field(min_length=1, max_length=120)

    @field_validator("dataset_name")
    @classmethod
    def reject_ambiguous_dataset_name(cls, value: str) -> str:
        return validate_dataset_name(value)

    @field_validator("requested_revision")
    @classmethod
    def validate_revision(cls, value: str) -> str:
        if (
            value.startswith("/")
            or "\\" in value
            or any(part in {"", ".", ".."} for part in value.split("/"))
            or any(ord(character) < 32 or ord(character) == 127 for character in value)
        ):
            raise ValueError("invalid Hugging Face revision")
        return value


class DatasetMergeCreate(StrictModel):
    profile_id: str
    dataset_ids: list[str] = Field(min_length=2, max_length=50)
    output_name: str = Field(
        min_length=1,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )
    robot_type: str = Field(min_length=1, max_length=120)
    idempotency_key: str = Field(min_length=1, max_length=120)
    # Leave the profile's flagged episodes out (off by default); task
    # overrides apply unless DATASETUI_MERGE_APPLY_TASK_OVERRIDES=0.
    exclude_flagged: bool = False

    @field_validator("dataset_ids")
    @classmethod
    def unique_sources(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("merge sources cannot contain duplicates")
        return value

    @field_validator("output_name")
    @classmethod
    def safe_output_name(cls, value: str) -> str:
        if ".." in value:
            raise ValueError("invalid output name")
        return value

    @field_validator("robot_type")
    @classmethod
    def safe_robot_type(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized or any(ord(character) < 32 for character in normalized):
            raise ValueError("invalid robot type")
        return normalized


class MergePreviewRequest(StrictModel):
    profile_id: str
    dataset_ids: list[str] = Field(min_length=1, max_length=50)
    output_name: str | None = Field(
        default=None,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )


class MergeSourceEdits(StrictModel):
    dataset_id: str
    task_overrides: int
    override_tasks: list[str]
    override_task_count: int
    flagged: int
    total_episodes: int | None = None


class MergePreview(StrictModel):
    """What a merge of these sources would apply, and what refuses it now."""

    sources: list[MergeSourceEdits]
    problems: list[str]
    robot_type: str | None = None
    # False with DATASETUI_MERGE_APPLY_TASK_OVERRIDES=0: the overrides counted
    # in ``sources`` are not applied.
    task_overrides_applied: bool = True


ValidationMode = Literal["quick", "full", "export_gate"]


class DatasetValidationCreate(StrictModel):
    profile_id: str
    mode: ValidationMode = "quick"
    idempotency_key: str = Field(min_length=1, max_length=120)


class DatasetConversionCreate(StrictModel):
    profile_id: str
    output_name: str = Field(
        min_length=1,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )
    idempotency_key: str = Field(min_length=1, max_length=120)

    @field_validator("output_name")
    @classmethod
    def safe_output_name(cls, value: str) -> str:
        if ".." in value:
            raise ValueError("invalid output name")
        return value


class ValidationRun(StrictModel):
    progress: dict[str, Any] | None = None
    started_at: str | None = None
    job_id: str
    dataset_id: str
    dataset_fingerprint: str
    mode: ValidationMode
    created_at: str
    status: JobStatus
    result_json: str | None
    result: dict[str, Any] | None
    # "summary": result_json is omitted and result.issues holds only the first
    # issues (result.issues_total has the count).
    result_detail: Literal["full", "summary"] = "full"
    error_code: str | None
    error_message: str | None
    finished_at: str | None
    # Whether the result was checked under the current validator policy, the
    # only ones a delivery reuses; null without a result.
    current_policy: bool | None = None


class NasDeliveryCreate(StrictModel):
    profile_id: str
    output_name: str = Field(
        min_length=1,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )
    idempotency_key: str = Field(min_length=1, max_length=120)

    @field_validator("output_name")
    @classmethod
    def safe_output_name(cls, value: str) -> str:
        if ".." in value:
            raise ValueError("invalid output name")
        return value


class HuggingFaceDeliveryCreate(StrictModel):
    profile_id: str
    repo_name: str = Field(min_length=1, max_length=96)
    visibility: Literal["private", "public"] = "private"
    idempotency_key: str = Field(min_length=1, max_length=120)

    @field_validator("repo_name")
    @classmethod
    def safe_repo_name(cls, value: str) -> str:
        return validate_dataset_name(value)


def _validate_pc_target(host: str, destination: str) -> tuple[str, str]:
    try:
        address = ipaddress.ip_address(host)
    except ValueError as exc:
        raise ValueError("target must be a valid IP address") from exc
    if (
        not address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_unspecified
        or address.is_reserved
    ):
        raise ValueError("target must be a private network address")
    if not destination.startswith("~/"):
        raise ValueError("destination must be inside the user's home directory")
    parts = destination[2:].split("/")
    if any(not part or part in {".", ".."} or len(part) > 255 for part in parts):
        raise ValueError("invalid destination")
    return str(address), destination


class PcKeyDeliveryCreate(StrictModel):
    profile_id: str
    host: str
    port: int = Field(default=22, ge=1, le=65535)
    username: str = Field(
        min_length=1, max_length=64, pattern=r"^[A-Za-z_][A-Za-z0-9_.-]*$"
    )
    destination: str = Field(min_length=3, max_length=1000)
    idempotency_key: str = Field(min_length=1, max_length=120)

    @model_validator(mode="after")
    def validate_target(self) -> "PcKeyDeliveryCreate":
        self.host, self.destination = _validate_pc_target(self.host, self.destination)
        return self


class PcPasswordDeliveryCreate(StrictModel):
    profile_id: str
    host: str
    port: int = Field(default=22, ge=1, le=65535)
    username: str = Field(
        min_length=1, max_length=64, pattern=r"^[A-Za-z_][A-Za-z0-9_.-]*$"
    )
    password: str = Field(min_length=1, max_length=1000)
    destination: str = Field(min_length=3, max_length=1000)
    idempotency_key: str = Field(min_length=1, max_length=120)

    @model_validator(mode="after")
    def validate_target(self) -> "PcPasswordDeliveryCreate":
        self.host, self.destination = _validate_pc_target(self.host, self.destination)
        return self


class PcTransferResult(StrictModel):
    ok: bool
    files: int
    bytes: int
    destination: str
