"""Errors raised by segmentation; guidance errors are safe to show users."""

from __future__ import annotations

from datasetui.database import RecipeRevisionMismatchError
from datasetui.transform_errors import (
    CurationTransformError,
    OutputNameExistsError,
    RequestRefusedError,
)


class SegmentationError(CurationTransformError):
    pass


class SourceContentChangedError(RecipeRevisionMismatchError):
    """The source was hashed and its files differ from the version asked for,
    unlike a source that is missing, not ready or unreadable (plain
    RecipeRevisionMismatchError). Jobs report it as "source_content_changed"."""


class SegmentationOutputExistsError(SegmentationError, OutputNameExistsError):
    """Another dataset already uses the export's output name."""


class SegmentationGuidanceError(CurationTransformError, ValueError):
    """A problem the user can fix. Its message is written for the user and shown
    with the job."""


def frame_limit_refusal(
    lengths: dict[int, int], limit: int
) -> RequestRefusedError | None:
    """The refusal of the episodes ({episode index: frame count}) outside the
    segmentation frame limit (DATASETUI_SEGMENTATION_MAX_FRAMES), naming each
    episode and its numbers (the first five); None when all are inside it.
    Requests and jobs say the same."""
    empty = sorted(index for index, count in lengths.items() if count < 1)
    if empty:
        return RequestRefusedError(
            f"에피소드 {', '.join(map(str, empty[:5]))}"
            f"{f' 외 {len(empty) - 5}개' if len(empty) > 5 else ''}에 프레임이 없어 "
            "분할할 수 없습니다. 이 에피소드를 빼고 다시 요청하세요."
        )
    over = sorted(index for index, count in lengths.items() if count > limit)
    if not over:
        return None
    named = ", ".join(f"에피소드 {index}: {lengths[index]:,}프레임" for index in over[:5])
    more = f" 외 {len(over) - 5}개" if len(over) > 5 else ""
    return RequestRefusedError(
        f"분할 제한 {limit:,}프레임을 넘는 에피소드가 있습니다({named}{more}). "
        "이 에피소드를 빼고 다시 요청하거나, 관리자에게 제한"
        "(DATASETUI_SEGMENTATION_MAX_FRAMES) 조정을 요청하세요."
    )


# The batch preparation of 「YOLO로 전체 적용」 (keep_model/apply.py) uses
# this idempotency key prefix; its job refuses with the sentence below.
KEEP_APPLY_KEY_PREFIX = "keep-apply:"


def keep_apply_frame_limit_refusal(
    lengths: dict[int, int], limit: int
) -> RequestRefusedError | None:
    """frame_limit_refusal for 「YOLO로 전체 적용」: that screen applies to
    every episode and cannot leave one out, so the sentence says how many
    episodes stop it, one of them with its frame count, the limit, and the
    one thing that helps. The request and the job say the same."""
    empty = sorted(index for index, count in lengths.items() if count < 1)
    if empty:
        return RequestRefusedError(
            f"프레임이 없는 에피소드가 {len(empty):,}개 있어 YOLO 전체 적용을 할 수 없습니다"
            f"(예: 에피소드 {empty[0]}). 이 화면은 모든 에피소드에 적용하므로, "
            "관리자에게 이 데이터셋의 에피소드 확인을 요청하세요."
        )
    over = sorted(index for index, count in lengths.items() if count > limit)
    if not over:
        return None
    return RequestRefusedError(
        f"분할 제한 {limit:,}프레임을 넘는 에피소드가 {len(over):,}개 있어 YOLO 전체 적용을 "
        f"할 수 없습니다(예: 에피소드 {over[0]}: {lengths[over[0]]:,}프레임). "
        "이 화면은 모든 에피소드에 적용하므로, 관리자에게 제한"
        "(DATASETUI_SEGMENTATION_MAX_FRAMES)을 올려 달라고 요청하세요."
    )


# RecipeRevisionMismatchError carries only the dataset id; requests answer
# with this instead (the registry no longer offers the source as it was).
SOURCE_MISMATCH_MESSAGE = (
    "원본 데이터셋을 지금 사용할 수 없거나 내용이 바뀌었습니다. "
    "원본 연결이 돌아오면 그대로 이어서 할 수 있습니다. 내용이 바뀌었으면 "
    "화면을 새로 고치고, 작업 묶음은 같은 범위로 새로 만드세요."
)
