"""Korean request-refusal sentences the registry routes share.

Each says what went wrong and what to do. The web shows a string detail as it
is, except for some English sentences and bare HTTP status texts it rewrites
(src/lib/request-errors.ts knownDetailMessage / jobRefusalMessage). A sentence
both sides hold is the same, character for character, on both
(tests/test_request_refusals.py pins them here). Two Recipe sentences the web
compares word for word stay in English where they are raised
(curation-form.ts): "A recipe with this name already exists" (save) and "The
recipe belongs to a different dataset revision" (PATCH of a recipe only); the
run and snapshot routes answer RECIPE_REVISION_CHANGED below.
"""

import re

from datasetui.database.errors import (
    IDEMPOTENCY_CONFLICT_MESSAGE,
    DatasetNotFoundError,
    DatasetTrashConflictError,
    ProfileNotFoundError,
)

DATASET_NOT_FOUND = (
    "데이터셋을 찾을 수 없습니다. 지워졌거나 주소가 바뀌었을 수 있으니 "
    "라이브러리에서 다시 고르세요."
)
PROFILE_NOT_FOUND = (
    "사용자를 찾을 수 없습니다. 보관되었거나 지워졌을 수 있으니 "
    "사용자 화면에서 다시 고르세요."
)
DATASET_OR_PROFILE_NOT_FOUND = (
    "데이터셋 또는 사용자를 찾을 수 없습니다. 라이브러리와 사용자 화면을 "
    "새로 고친 뒤 다시 고르세요."
)
RECIPE_NOT_FOUND = (
    "Recipe를 찾을 수 없습니다. 숨겨졌거나 다른 사용자의 Recipe일 수 있으니 "
    "「다시 불러오기」로 목록을 새로 읽은 뒤 다시 고르세요."
)
RECIPE_REVISION_CHANGED = (
    "Recipe를 저장한 뒤 원본 데이터셋이 바뀌었거나 지금 쓸 수 없습니다. "
    "「다시 불러오기」로 상태를 새로 읽으세요. 원본이 바뀌었다면 이 Recipe는 "
    "「이전 리비전 Recipe」로 옮겨지니, 거기서 「불러오기」로 열어 현재 원본에 "
    "맞춰 새로 저장한 뒤 실행하세요."
)
JOB_NOT_FOUND = "작업을 찾을 수 없습니다. 작업 목록을 새로 고치세요."
DATASET_NOT_READY = (
    "데이터셋이 아직 준비되지 않았거나 지금 읽을 수 없습니다. "
    "라이브러리에서 상태를 확인한 뒤 다시 시도하세요."
)
MERGE_SOURCES_NOT_READY = (
    "합칠 원본 중 준비되지 않았거나 읽을 수 없는 데이터셋이 있습니다. "
    "라이브러리에서 원본 상태를 확인한 뒤 다시 요청하세요."
)
QUEUE_UNAVAILABLE = (
    "작업 대기열에 연결할 수 없어 작업을 시작하지 못했습니다. "
    "잠시 후 다시 시도하세요. 반복되면 관리자에게 알려 주세요."
)
# One sentence for every route; the database layer raises it too.
IDEMPOTENCY_CONFLICT = IDEMPOTENCY_CONFLICT_MESSAGE
PROFILE_NAME_EXISTS = (
    "같은 이름의 사용자가 이미 있습니다(보관된 사용자 포함). 다른 이름을 쓰거나, "
    "보관된 사용자라면 사용자 화면에서 되살리세요."
)
FLAG_CONFLICT = (
    "다른 창이나 다른 사용자가 검토 표시(Flag)를 먼저 바꿨습니다. "
    "화면을 새로 고쳐 최신 표시를 불러온 뒤 다시 바꾸세요."
)
# Another dataset is being moved to the trash or restored (a few seconds):
# every new job waits for it (database/jobs.py create_job).
TRASH_OPERATION_IN_PROGRESS = (
    "다른 데이터셋을 휴지통으로 옮기거나 복구하는 중입니다. 잠시 후 다시 시도하세요."
)


_HANGUL = re.compile("[가-힣]")


def trash_conflict_detail(exc: DatasetTrashConflictError) -> dict[str, str]:
    """The 409 detail of a job request held by a trash move or restore.

    ``{"code", "message"}``: the web shows ``message`` and keeps ``code``."""
    return {
        "code": exc.code,
        "message": (
            TRASH_OPERATION_IN_PROGRESS
            if exc.code == "trash_operation_in_progress"
            else "휴지통에 보존된 데이터셋 경로와 충돌합니다."
        ),
    }


def not_found_detail(exc: Exception, other: str) -> str:
    """The 404 detail of a lookup that failed: the shared sentence for a
    missing dataset or profile, ``other`` for anything else the route looks
    up (a job, template, calibration or model)."""
    if isinstance(exc, DatasetNotFoundError):
        return DATASET_NOT_FOUND
    if isinstance(exc, ProfileNotFoundError):
        return PROFILE_NOT_FOUND
    return other


def refusal_detail(exc: Exception) -> str:
    """The 409 detail for a refusal raised inside a feature module.

    DatasetUI's own refusal sentences are Korean and pass as they are; an
    English text (a library or an integrity check nobody worded for people)
    gets a Korean sentence saying what to do, with the text kept as the cause
    for whoever reads the report."""
    text = str(exc).strip()
    if _HANGUL.search(text):
        return text
    return (
        "요청을 처리할 수 없습니다. 화면을 새로 고친 뒤 다시 시도하고, "
        f"반복되면 관리자에게 알려 주세요. (원인: {text or type(exc).__name__})"
    )
