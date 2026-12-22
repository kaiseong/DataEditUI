"""Few-shot keep-mask models: fine-tune a YOLO segmentation model on the
masks of approved segmentation previews, then apply it to a whole dataset.

  contract      request models (training request, options, application)
  training_set  approved previews -> YOLO-seg images and polygon labels
  train         the `keep_model.train` GPU job and the keep_models registry
  apply         a template and batch whose masks a trained model predicts
  infer         the per-frame predictions of one keep-model object

HTTP routes (/api/v1/segmentation/keep-models): datasetui.api.keep_model.
"""
