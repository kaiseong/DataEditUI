"""Errors raised by the registry database."""

from __future__ import annotations

class DuplicateProfileNameError(ValueError):
    pass

class ProfileNotFoundError(LookupError):
    pass

class JobNotFoundError(LookupError):
    pass

class JobLeaseLostError(RuntimeError):
    pass

class JobOwnershipError(PermissionError):
    pass

class JobCancellationConflictError(RuntimeError):
    def __init__(
        self, job_id: str, job_status: str, *, reason: str = "terminal"
    ) -> None:
        super().__init__(job_id)
        self.job_status = job_status
        self.reason = reason

class ValidationRunNotFoundError(LookupError):
    pass

class ValidationRunActiveError(RuntimeError):
    pass

class DatasetNotFoundError(LookupError):
    pass

class DatasetNameConflictError(RuntimeError):
    pass

class DatasetTrashConflictError(RuntimeError):
    def __init__(self, code: str, *, job: dict | None = None) -> None:
        super().__init__(code)
        self.code = code
        # dataset_in_use: the active job that blocks it
        # ({"id", "kind", "status", "profile_name"}).
        self.job = job

class DatasetNotReadyError(RuntimeError):
    pass


class DeliveryInProgressError(RuntimeError):
    """A delivery of the same dataset to the same target is queued or running.

    ``job`` is that delivery ({"id", "kind", "status", "profile_name"})."""

    def __init__(self, job: dict) -> None:
        super().__init__("delivery_in_progress")
        self.job = job


class FlagRevisionConflictError(RuntimeError):
    pass

class AnnotationRevisionConflictError(RuntimeError):
    pass

class DuplicateRecipeNameError(ValueError):
    pass

class RecipeNotFoundError(LookupError):
    pass

class RecipeRevisionMismatchError(RuntimeError):
    pass

# The sentence of a request key reused for another request (shown as it is).
IDEMPOTENCY_CONFLICT_MESSAGE = (
    "같은 요청이 다른 내용으로 이미 접수되어 있습니다. "
    "화면을 새로 고친 뒤 다시 시도하세요."
)


class IdempotencyConflictError(ValueError):
    pass

class ImmutableRevisionConflictError(RuntimeError):
    pass
