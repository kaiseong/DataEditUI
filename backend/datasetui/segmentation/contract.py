"""Validated request models for samples, previews, approval and export."""

from __future__ import annotations

import base64
import binascii
from io import BytesIO
from typing import Annotated, Literal
from uuid import UUID

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

from datasetui.segmentation.errors import SegmentationGuidanceError

Coordinate = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


FrameIndex = Annotated[int, Field(ge=0, le=999_999, strict=True)]


MAX_EDGE_MARGIN_PX = 64
# Solid output backgrounds (render_mode other than "image"), as RGB.
SOLID_BACKGROUNDS = {"black": (0, 0, 0), "white": (255, 255, 255), "gray": (128, 128, 128)}


# Pixels the selected objects grow by when the output is composed. It never
# changes SAM inference, so cached masks are reused when only this changes.
EdgeMargin = Annotated[int, Field(ge=0, le=MAX_EDGE_MARGIN_PX, strict=True)]


def omit_zero_edge_margin(data: dict) -> dict:
    """A spec without a margin leaves the field out: it hashes like a stored spec without it."""
    if not data.get("edge_margin_px"):
        data.pop("edge_margin_px", None)
    return data


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Point(StrictModel):
    x: Coordinate
    y: Coordinate


class PromptPoint(Point):
    label: Literal[0, 1] = 1


class CandidateReference(StrictModel):
    sample_id: UUID
    candidate_id: str = Field(pattern=r"^[0-9]+-[0-9]+$")


class RobotBodyRef(StrictModel):
    """A state-driven robot body object: which robot profile, camera role and calibration."""

    profile_id: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]{1,63}$")  # robot profile, not a user profile
    role: Literal["head", "left_wrist", "right_wrist"]
    calibration_id: UUID


ROBOT_BODY = "robot_body"
# "keep_model": the masks come from a fine-tuned YOLO keep model (datasetui.keep_model).
KEEP_MODEL = "keep_model"
# Objects whose masks another engine produces, not SAM tracking.
ENGINE_SOURCES = frozenset({ROBOT_BODY, KEEP_MODEL})


class KeepModelRef(StrictModel):
    """A trained keep model (keep_models row) whose predictions are the object's masks."""

    model_id: UUID
_ROBOT_FORBIDDEN = ("text", "points", "box", "anchor_sha256", "selected_candidates", "member_candidate_id", "tracking", "auto_select")


def omit_default_source(data: dict) -> dict:
    """SAM prompts leave out the robot fields, so recipe hashes and cache keys match stored specs without them."""
    if data.get("source", "sam") == "sam":
        data.pop("source", None)
    if data.get("robot") is None:
        data.pop("robot", None)
    if data.get("keep_model") is None:
        data.pop("keep_model", None)
    return data


class RegionPrompt(StrictModel):
    object_id: int | None = Field(default=None, ge=1, le=32)
    frame_index: FrameIndex
    target: Literal["replace", "protect"]
    text: str = Field(default="", max_length=256)
    confidence_threshold: Coordinate | None = None
    selected_candidates: list[CandidateReference] = Field(default_factory=list, max_length=32)
    member_candidate_id: str | None = Field(default=None, pattern=r"^[0-9]+-[0-9]+$")
    points: list[PromptPoint] = Field(default_factory=list, max_length=64)
    box: tuple[Coordinate, Coordinate, Coordinate, Coordinate] | None = None
    # A mask the user confirmed on this frame (segmentation/anchors.py).
    anchor_sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    # How the object is followed: "fixed" (camera-attached: found only inside
    # its Box on every frame of every episode), "in_out" (leaves and re-enters:
    # text re-detection joins it again) or "continuous" (tracked from its masks
    # only). None keeps the default.
    tracking: Literal["in_out", "continuous", "fixed"] | None = None
    # How a text object's proposals are chosen when nobody picked candidates
    # on this frame (every episode a template is applied to). None: a choice is
    # required unless the proposals can only be one object. "best": the most
    # confident proposal plus its re-entries. "all": every plausible proposal
    # (several instances of the same kind, e.g. connectors).
    auto_select: Literal["best", "all"] | None = None
    # "robot_body": the masks come from the robot body engine (URDF render +
    # gripper lookup + SAM 3 "robotic arm" fusion) instead of SAM tracking.
    # "keep_model": the masks come from a trained YOLO keep model, frame by frame.
    source: Literal["sam", "robot_body", "keep_model"] = "sam"
    robot: RobotBodyRef | None = None
    keep_model: KeepModelRef | None = None

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        return omit_default_source(handler(self))

    @property
    def is_robot(self) -> bool:
        return self.source == ROBOT_BODY

    @property
    def is_engine(self) -> bool:
        """Masks from the robot body or keep-model engine, not SAM tracking."""
        return self.source in ENGINE_SOURCES

    @model_validator(mode="after")
    def valid_prompt(self):
        self.text = self.text.strip()
        if self.source == KEEP_MODEL:
            if self.keep_model is None:
                raise ValueError("YOLO 보존 모델 객체에는 모델이 필요합니다.")
            if self.object_id is None:
                raise ValueError("YOLO 보존 모델 객체에는 객체 번호가 필요합니다.")
            if self.target != "protect":
                raise ValueError("YOLO 보존 모델 객체는 남기는 대상(protect)만 될 수 있습니다.")
            if self.robot is not None or any(getattr(self, name) for name in _ROBOT_FORBIDDEN):
                raise ValueError("YOLO 보존 모델 객체에는 텍스트·점·박스·확정 마스크·추적 방식을 지정할 수 없습니다.")
            return self
        if self.keep_model is not None:
            raise ValueError("모델 설정은 YOLO 보존 모델 객체에만 지정할 수 있습니다.")
        if self.source == ROBOT_BODY:
            if self.robot is None:
                raise ValueError("로봇 몸체 객체에는 로봇 프로필·카메라 역할·캘리브레이션이 필요합니다.")
            if self.object_id is None:
                raise ValueError("로봇 몸체 객체에는 객체 번호가 필요합니다.")
            if self.target != "protect":
                raise ValueError("로봇 몸체 객체는 남기는 대상(protect)만 될 수 있습니다.")
            if any(getattr(self, name) for name in _ROBOT_FORBIDDEN):
                raise ValueError("로봇 몸체 객체에는 텍스트·점·박스·확정 마스크·추적 방식을 지정할 수 없습니다.")
            return self
        if self.robot is not None:
            raise ValueError("로봇 설정은 로봇 몸체 객체에만 지정할 수 있습니다.")
        if not self.text and not self.points and self.box is None and not self.anchor_sha256:
            raise ValueError("각 영역에 텍스트, 점 또는 박스를 지정하세요.")
        if self.box:
            x, y, width, height = self.box
            if (
                width <= 0
                or height <= 0
                or x + width > 1.000001
                or y + height > 1.000001
            ):
                raise ValueError("박스가 영상 범위를 벗어났습니다.")
        return self


class Correction(StrictModel):
    member_candidate_id: str | None = Field(default=None, pattern=r"^[0-9]+-[0-9]+$")
    object_id: int | None = Field(default=None, ge=1, le=32)
    frame_index: FrameIndex
    target: Literal["replace", "protect"]
    operation: Literal["add", "erase"] = "add"
    radius: float = Field(gt=0, le=0.25, allow_inf_nan=False)
    points: list[Point] = Field(min_length=1, max_length=1000)


class ManualRegion(StrictModel):
    frame_index: FrameIndex | None = None
    box: tuple[Coordinate, Coordinate, Coordinate, Coordinate] | None = None
    points: list[Point] = Field(default_factory=list, max_length=1000)

    @model_validator(mode="after")
    def valid_region(self):
        if (self.box is None) == (not self.points):
            raise ValueError("보호 영역은 박스 또는 다각형 하나로 지정하세요.")
        if self.box:
            x, y, width, height = self.box
            if width <= 0 or height <= 0 or x + width > 1 or y + height > 1:
                raise ValueError("보호 영역이 영상 범위를 벗어났습니다.")
        if self.points and len(self.points) < 3:
            raise ValueError("다각형 보호 영역은 점이 3개 이상 필요합니다.")
        return self


class SegmentationSpec(StrictModel):
    dataset_id: UUID
    fingerprint: str = Field(pattern=r"^[a-f0-9]{64}$")
    episode_index: FrameIndex
    video_key: str = Field(min_length=1, max_length=240, pattern=r"^[A-Za-z0-9_.-]+$")
    mode: Literal["replace_background", "protect_foreground", "object_selection"] = (
        "protect_foreground"
    )
    render_mode: Literal["black", "white", "gray", "image"] | None = None
    background_base64: str | None = Field(
        default=None, min_length=4, max_length=14_000_000
    )
    camera_mode: Literal["fixed", "wrist"] = "fixed"
    edge_margin_px: EdgeMargin = 0
    manual_regions: list[ManualRegion] = Field(default_factory=list, max_length=100)
    source_preview_id: UUID | None = None
    selected_candidate_ids: list[str] = Field(default_factory=list, max_length=256)
    prompts: list[RegionPrompt] = Field(default_factory=list, max_length=32)
    corrections: list[Correction] = Field(default_factory=list, max_length=100)

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        return omit_zero_edge_margin(handler(self))

    @model_validator(mode="before")
    @classmethod
    def normalize_background(cls, value):
        if isinstance(value, dict) and (
            value.get("render_mode") in SOLID_BACKGROUNDS
            or (
                value.get("background_base64") == ""
                and value.get("render_mode") != "image"
            )
        ):
            return {**value, "background_base64": None}
        return value

    @model_validator(mode="after")
    def primary_prompt(self):
        if self.render_mode is None:
            self.render_mode = "image" if self.background_base64 else "black"
        if self.render_mode == "image" and not self.background_base64:
            raise ValueError("이미지 배경 모드에는 배경 이미지가 필요합니다.")
        if self.render_mode in SOLID_BACKGROUNDS:
            self.background_base64 = None
        if self.camera_mode == "wrist" and any(
            region.frame_index is None for region in self.manual_regions
        ):
            raise ValueError("손목 카메라의 수동 보호 영역은 프레임을 지정하세요.")
        if len(self.selected_candidate_ids) != len(set(self.selected_candidate_ids)):
            raise ValueError("후보 선택이 중복되었습니다.")
        import re

        if any(
            not re.fullmatch(r"[0-9]+-[0-9]+", item)
            for item in self.selected_candidate_ids
        ):
            raise ValueError("객체 후보 ID가 올바르지 않습니다.")
        if self.mode == "object_selection":

            if self.manual_regions:
                raise ValueError(
                    "객체 선택 방식에서는 수동 보호 영역을 사용할 수 없습니다."
                )
            self.prompts = seed_brush_objects(self.prompts, self.corrections)
            validate_initial_guidance(self)
        objects = {
            item.object_id: item.target
            for item in self.prompts
            if item.object_id is not None
        }
        validate_robot_prompts(self.prompts)
        seen_objects = set()
        for prompt in self.prompts:
            if (
                prompt.object_id is not None
                and objects[prompt.object_id] != prompt.target
            ):
                raise ValueError("동일 객체는 같은 보존 대상을 사용해야 합니다.")
            if prompt.object_id is not None:
                if (
                    prompt.object_id in seen_objects
                    and not prompt.points
                    and prompt.box is None
                ):
                    raise ValueError(
                        "동일 객체의 키프레임 보정에는 점 또는 박스를 지정하세요."
                    )
                seen_objects.add(prompt.object_id)
        for correction in self.corrections:
            if (
                correction.object_id is not None
                and objects.get(correction.object_id) != correction.target
            ):
                raise ValueError("보정할 객체를 먼저 지정하세요.")
        primary = "replace" if self.mode == "replace_background" else "protect"
        if not any(
            self.mode == "object_selection" or prompt.target == primary
            for prompt in self.prompts
        ) and not (
            self.mode != "object_selection"
            and primary == "protect"
            and self.manual_regions
        ):
            raise ValueError("선택한 모드에 맞는 영역 프롬프트가 필요합니다.")
        return self


def decode_background(encoded: str) -> Image.Image:
    try:
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError("배경 이미지는 10 MiB 이하만 지원합니다.")
        with Image.open(BytesIO(raw)) as source:
            if source.format not in {"PNG", "JPEG", "WEBP"}:
                raise ValueError("PNG, JPEG, WebP 이미지만 지원합니다.")
            if source.width * source.height > 16_000_000:
                raise ValueError("배경 이미지가 1600만 화소를 초과합니다.")
            source.load()
            return source.convert("RGB")
    except (binascii.Error, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("배경 이미지가 올바르지 않습니다.") from exc


class PendingPreviewSpec(SegmentationSpec):
    fingerprint: None = None
    frame_token: UUID


class PreviewCreate(StrictModel):
    profile_id: UUID
    idempotency_key: str = Field(min_length=1, max_length=160)
    spec: SegmentationSpec | PendingPreviewSpec


class PreviewApprove(StrictModel):
    profile_id: UUID
    recipe_hash: str = Field(pattern=r"^[a-f0-9]{64}$")


class SegmentationExport(StrictModel):
    profile_id: UUID
    idempotency_key: str = Field(min_length=1, max_length=160)
    preview_id: UUID | None = None
    approval_token: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    previews: list["ApprovedPreview"] = Field(default_factory=list, max_length=1000)
    recompute_statistics: bool = False
    output_name: str = Field(
        min_length=1,
        max_length=96,
        pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$",
    )

    @model_validator(mode="after")
    def safe_output(self):
        if bool(self.previews) == bool(self.preview_id):
            raise ValueError("하나의 미리보기 또는 승인된 미리보기 목록을 지정하세요.")
        if self.preview_id and not self.approval_token:
            raise ValueError("미리보기 승인 토큰이 필요합니다.")
        if len({item.preview_id for item in self.previews}) != len(self.previews):
            raise ValueError("미리보기 목록에 중복이 있습니다.")
        if ".." in self.output_name:
            raise ValueError("출력 이름에 ..을 사용할 수 없습니다.")
        return self


class ApprovedPreview(StrictModel):
    preview_id: UUID
    approval_token: str = Field(pattern=r"^[a-f0-9]{64}$")


SegmentationExport.model_rebuild()


OBJECT_SELECTION = "object_selection"


def seed_brush_objects(prompts, corrections):

    result = list(prompts)
    objects = {p.object_id for p in result}
    for correction in sorted(corrections, key=lambda c: c.frame_index):
        if correction.object_id is None:
            raise ValueError("브러시 힌트에 객체 번호가 필요합니다.")
        if correction.object_id not in objects and correction.operation == "add":
            point = correction.points[0]
            result.append(
                RegionPrompt(
                    object_id=correction.object_id,
                    frame_index=correction.frame_index,
                    target=correction.target,
                    points=[{"x": point.x, "y": point.y, "label": 1}],
                )
            )
            objects.add(correction.object_id)
    if len(result) > 32:
        raise ValueError("객체 지시는 최대 32개까지 지원합니다.")
    return result


def validate_robot_prompts(prompts) -> None:
    """Robot body objects: one prompt per object, never mixed with SAM prompts of the same object,
    and every other prompt numbered (the per-object cache dispatches by object)."""
    robot_objects: dict[int, int] = {}
    sam_objects: set[int] = set()
    for prompt in prompts:
        if getattr(prompt, "source", "sam") in ENGINE_SOURCES:
            robot_objects[prompt.object_id] = robot_objects.get(prompt.object_id, 0) + 1
        elif prompt.object_id is not None:
            sam_objects.add(prompt.object_id)
    if not robot_objects:
        return
    if any(count > 1 for count in robot_objects.values()):
        raise ValueError("로봇 몸체 객체는 객체당 하나만 지정하세요.")
    if robot_objects.keys() & sam_objects:
        raise ValueError("로봇 몸체 객체에는 SAM 지시(텍스트·점·박스)를 함께 쓸 수 없습니다.")
    if any(prompt.object_id is None for prompt in prompts):
        raise ValueError("로봇 몸체 객체와 함께 쓰는 객체에는 번호가 필요합니다.")


def validate_initial_guidance(parsed):
    if parsed.mode != OBJECT_SELECTION:
        return
    seen = set()
    for index, prompt in enumerate(parsed.prompts):
        key = prompt.object_id if prompt.object_id is not None else -(index + 1)
        if key in seen:
            continue
        seen.add(key)
        if getattr(prompt, "source", "sam") in ENGINE_SOURCES:
            continue
        if (
            not prompt.text
            and prompt.box is None
            and not prompt.anchor_sha256
            and not any(p.label == 1 for p in prompt.points)
        ):
            raise SegmentationGuidanceError(
                f"객체 {prompt.object_id or index + 1}에 제외 힌트만 있습니다. "
                "포함점·Box·텍스트로 먼저 객체를 지정하세요. "
                "다른 객체의 경계를 보정하려면 해당 객체 번호에서 제외점을 찍으세요."
            )
