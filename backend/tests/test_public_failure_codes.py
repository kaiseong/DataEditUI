"""Failures that need a different action keep their own error codes."""

from __future__ import annotations

import pytest

from datasetui.delivery.transfer import ExportGateRequiredError
from datasetui.segmentation.errors import (
    SegmentationError,
    SegmentationOutputExistsError,
)
from datasetui.tasks import _public_failure
from datasetui.transform_errors import (
    CurationTransformError,
    DeliveryDestinationExistsError,
    DeliveryNotConfiguredError,
    DeliveryRejectedError,
    MergeCompatibilityError,
    MergeEditsChangedError,
    OutputNameExistsError,
)


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (OutputNameExistsError("NAS export name already exists"), "output_name_exists"),
        (
            SegmentationOutputExistsError("Segmentation output name already exists"),
            "output_name_exists",
        ),
        (DeliveryDestinationExistsError("PC destination already exists"), "destination_exists"),
        (
            DeliveryNotConfiguredError("Hugging Face write access is not configured"),
            "delivery_not_configured",
        ),
        (
            DeliveryRejectedError(
                "Hugging Face refused to create repository rainbowrobotics/pick "
                "(HTTP 403); nothing was created"
            ),
            "delivery_rejected",
        ),
        (MergeCompatibilityError("Merge requires the same FPS"), "merge_incompatible"),
        (
            MergeEditsChangedError(
                "Task overrides changed after the merge was requested; request the merge again"
            ),
            "merge_edits_changed",
        ),
        (CurationTransformError("Trim would create a short episode"), "curation_failed"),
        (SegmentationError("mask missing"), "curation_failed"),
    ],
)
def test_failure_codes_name_the_cause_and_keep_the_message(error, code):
    assert _public_failure(error) == (code, str(error))


def test_earlier_specific_codes_are_unchanged():
    assert _public_failure(ExportGateRequiredError("x"))[0] == "export_gate_required"
    # Subclasses stay CurationTransformErrors for every existing handler.
    assert isinstance(SegmentationOutputExistsError("x"), SegmentationError)
    assert isinstance(MergeCompatibilityError("x"), CurationTransformError)
