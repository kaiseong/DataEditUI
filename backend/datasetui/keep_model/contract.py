"""Request models for keep-model training."""

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, model_validator

from datasetui.segmentation.contract import StrictModel
from datasetui.segmentation.workflow_contract import ProfileRequest, VideoKey

TRAIN_KIND = "keep_model.train"
# A training request names whole batches; a group of batches counts each one.
MAX_TRAIN_BATCHES = 64
MAX_TRAIN_PREVIEWS = 512

ModelName = Annotated[str, Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f/\\]+$")]


class TrainOptions(StrictModel):
    # Evenly spaced frames taken from each approved preview (episode x camera).
    frames_per_video: int = Field(default=60, ge=4, le=600)
    # Also every frame of the last seconds of each episode (0: evenly spaced only).
    tail_seconds: float = Field(default=3.0, ge=0, le=30)
    # One polygon per frame: separate pieces become separate instances that flicker.
    one_instance: bool = True
    # Frames kept beyond this share are left out (1: none); many of them make training diverge.
    max_keep_share: float = Field(default=0.999, gt=0, le=1)
    # Leave out frames where the approved mask itself breaks for a moment.
    label_check: bool = True
    epochs: int = Field(default=60, ge=1, le=500)
    imgsz: int = Field(default=640, ge=320, le=1920, multiple_of=32)
    batch: int = Field(default=8, ge=1, le=128)
    # Stop when the validation fitness has not improved for this many epochs.
    patience: int = Field(default=20, ge=1, le=500)
    seed: int = Field(default=0, ge=0, le=2**31 - 1)


class TrainCreate(ProfileRequest):
    idempotency_key: str = Field(min_length=1, max_length=160)
    # Batches whose approved previews become the training set; with
    # include_group, every batch of each one's group counts too.
    batch_ids: list[UUID] = Field(default_factory=list, max_length=MAX_TRAIN_BATCHES)
    include_group: bool = True
    # With a base model: also train on its own training previews (still
    # approved) and on the videos corrected and approved in the batches it was
    # applied to (keep_model.train.carry_over_previews).
    carry_over: bool = True
    # Only these cameras (None: every camera that has an approved preview).
    video_keys: list[VideoKey] | None = Field(default=None, min_length=1, max_length=32)
    # Start from this earlier keep model (None: the configured base weights).
    base_model_id: UUID | None = None
    name: ModelName | None = None
    options: TrainOptions = Field(default_factory=TrainOptions)

    @model_validator(mode="after")
    def distinct(self):
        if not self.batch_ids and not (self.base_model_id and self.carry_over):
            raise ValueError("학습할 작업 묶음이나 이어 학습할 모델을 지정하세요.")
        if len(set(self.batch_ids)) != len(self.batch_ids):
            raise ValueError("같은 작업 묶음을 두 번 지정할 수 없습니다.")
        if self.video_keys is not None and len(set(self.video_keys)) != len(self.video_keys):
            raise ValueError("같은 카메라를 두 번 지정할 수 없습니다.")
        if self.name is not None:
            self.name = self.name.strip()
            if not self.name:
                raise ValueError("모델 이름을 입력하세요.")
        return self


class ApplyCreate(ProfileRequest):
    """Apply a trained keep model to a dataset: a template with one keep-model
    object per camera and a batch (a group past one batch) over the episodes."""

    idempotency_key: str = Field(min_length=1, max_length=140)
    dataset_id: UUID
    # None: the cameras the model was trained on that the dataset has.
    video_keys: list[VideoKey] | None = Field(default=None, min_length=1, max_length=16)
    # None: every episode of the dataset.
    episode_indices: list[Annotated[int, Field(ge=0, le=999_999)]] | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def distinct(self):
        if self.video_keys is not None and len(set(self.video_keys)) != len(self.video_keys):
            raise ValueError("같은 카메라를 두 번 지정할 수 없습니다.")
        if self.episode_indices is not None and len(set(self.episode_indices)) != len(self.episode_indices):
            raise ValueError("에피소드를 중복 선택할 수 없습니다.")
        return self


class TrainingPreview(StrictModel):
    """One approved preview recorded by the request; the job checks it again."""

    preview_id: UUID
    batch_id: UUID
    item_id: UUID
    dataset_id: UUID
    episode_index: int = Field(ge=0)
    video_key: VideoKey
    artifact_fingerprint: str = Field(min_length=1, max_length=200)
    # Why it is in the set: approved in a named batch, the base model's own
    # training set, or corrected after the base model was applied.
    origin: Literal["approved", "previous", "corrected"] = "approved"


class TrainPayload(TrainCreate):
    """The queued job: the request plus the previews it resolved to."""

    previews: list[TrainingPreview] = Field(min_length=1, max_length=MAX_TRAIN_PREVIEWS)
