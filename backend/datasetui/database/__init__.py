"""SQLite registry: profiles, jobs, datasets, curation and validation state.

`Database` combines one mixin per domain over `DatabaseCore`:
  core         Connection handling, migrations and shared row decoding.
  profiles     Researcher profiles.
  jobs         Job lifecycle: creation, idempotency, leases, cancellation, events.
  huggingface  Hugging Face import jobs and pinned revisions.
  datasets     Dataset registry scans, names, and the recoverable trash.
  curation     Episode flags, annotations, curation recipes and snapshots.
  validation   Validation runs and the content-bound export gate.
  keep_models  YOLO keep models and the datasets each one was applied to.
  robot_body   Robot body calibrations.
  segmentation_batches  Segmentation templates, batches and their review items.
  segmentation_state  Segmentation workspaces, frame snapshots, approvals, source changes.
  feature_tables  Tables of the segmentation features, created by those features.
"""

from datasetui.database.core import DatabaseCore
from datasetui.database.curation import CurationMixin
from datasetui.database.datasets import DatasetsMixin
from datasetui.database.errors import (
    AnnotationRevisionConflictError,
    DatasetNameConflictError,
    DatasetNotFoundError,
    DatasetNotReadyError,
    DatasetTrashConflictError,
    DeliveryInProgressError,
    DuplicateProfileNameError,
    DuplicateRecipeNameError,
    FlagRevisionConflictError,
    IDEMPOTENCY_CONFLICT_MESSAGE,
    IdempotencyConflictError,
    ImmutableRevisionConflictError,
    JobCancellationConflictError,
    JobLeaseLostError,
    JobNotFoundError,
    JobOwnershipError,
    ProfileNotFoundError,
    RecipeNotFoundError,
    RecipeRevisionMismatchError,
    ValidationRunActiveError,
    ValidationRunNotFoundError,
)
from datasetui.database.feature_tables import SEGMENTATION_SCHEMA_VERSIONS, FeatureTablesMixin
from datasetui.database.huggingface import HuggingFaceMixin
from datasetui.database.jobs import JobsMixin
from datasetui.database.keep_models import KeepModelsMixin
from datasetui.database.profiles import ProfilesMixin
from datasetui.database.robot_body import RobotBodyMixin
from datasetui.database.schema import MIGRATIONS, utc_now
from datasetui.database.segmentation_batches import SegmentationBatchesMixin
from datasetui.database.segmentation_state import SegmentationStateMixin
from datasetui.database.validation import ValidationMixin


class Database(
    ProfilesMixin,
    JobsMixin,
    HuggingFaceMixin,
    DatasetsMixin,
    CurationMixin,
    ValidationMixin,
    KeepModelsMixin,
    RobotBodyMixin,
    SegmentationBatchesMixin,
    SegmentationStateMixin,
    FeatureTablesMixin,
    DatabaseCore,
):
    """The registry database; see the mixins for each domain."""


__all__ = [
    "Database",
    "MIGRATIONS",
    "SEGMENTATION_SCHEMA_VERSIONS",
    "utc_now",
    "DuplicateProfileNameError",
    "ProfileNotFoundError",
    "JobNotFoundError",
    "JobLeaseLostError",
    "JobOwnershipError",
    "JobCancellationConflictError",
    "ValidationRunNotFoundError",
    "ValidationRunActiveError",
    "DatasetNotFoundError",
    "DatasetNameConflictError",
    "DatasetTrashConflictError",
    "DeliveryInProgressError",
    "DatasetNotReadyError",
    "FlagRevisionConflictError",
    "AnnotationRevisionConflictError",
    "DuplicateRecipeNameError",
    "RecipeNotFoundError",
    "RecipeRevisionMismatchError",
    "IDEMPOTENCY_CONFLICT_MESSAGE",
    "IdempotencyConflictError",
    "ImmutableRevisionConflictError",
]
