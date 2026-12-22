"""Errors of the robot body pipeline."""

from __future__ import annotations

from datasetui.segmentation.errors import SegmentationError, SegmentationGuidanceError


class RobotBodyError(SegmentationError):
    """A robot body step could not complete."""


class RobotBodyUnavailableError(RobotBodyError):
    """A required runtime (open3d, trimesh, SAM 3 image model) is missing or broken.

    Like Sam3UnavailableError, it ends the job.
    """


class RobotBodyGuidanceError(SegmentationGuidanceError):
    """A rejection the user can fix (wrong profile, missing calibration, state shape)."""
