"""Workspace segmentation (SAM 3.1): keep/remove objects, review, export.

Layers (a module imports from the lines above it and from its own line):
  errors, contract, workflow_contract                          request models and errors
  paths, media, source_changes, source, frames, catalog        I/O and source access
  anchors, selection, engine, candidates                       mask rules and inference
  sample, object_cache, start_masks, preview, thumbnails, export   job services
  workspace, workflows                                         editing state and batches

HTTP routes: datasetui.api.segmentation and datasetui.api.segmentation_workflows.
"""
