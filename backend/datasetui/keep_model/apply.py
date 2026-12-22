"""Apply a trained keep model to a dataset.

One request makes a template whose cameras each hold one keep-model object
(object 1, kept) and queues the usual batch preparation over the chosen
episodes (every episode by default): the preparation job hashes the source and
registers a batch, or a group of batches past MAX_BATCH_ITEMS videos. Each
preview predicts its frames with the model (keep_model.infer), so the batch is
reviewed, corrected and exported like any other. Low-confidence frames are
review signals, so 「신호 없는 검토 대기 일괄 승인」 approves the rest in one step.

The application is recorded (keep_model_applications) so the next training
round finds the videos corrected in its batches (train.carry_over_previews).
"""

from __future__ import annotations

import json
from typing import Any

from datasetui.config import Settings
from datasetui.database import Database
from datasetui.keep_model.contract import ApplyCreate
from datasetui.keep_model.errors import KeepModelError
from datasetui.queueing import QueueDispatcher, job_queue

KEEP_OBJECT_ID = 1


def _existing(database: Database, profile_id: str, idempotency_key: str) -> dict[str, Any] | None:
    row = database.keep_model_application_for_idempotency(profile_id, idempotency_key)
    return database.get_job(row["id"]) if row is not None else None


def keep_camera(video_key: str, model_id: str) -> dict[str, Any]:
    """A template camera whose only object is the keep model's prediction."""
    return {
        "video_key": video_key,
        # No coordinates to reuse: every episode runs the same model.
        "camera_mode": "fixed",
        "mode": "object_selection",
        "prompts": [
            {
                "object_id": KEEP_OBJECT_ID,
                "frame_index": 0,
                "target": "protect",
                "source": "keep_model",
                "keep_model": {"model_id": model_id},
            }
        ],
    }


def apply_model(
    database: Database,
    dispatcher: QueueDispatcher,
    settings: Settings,
    model_id: str,
    request: ApplyCreate,
) -> dict[str, Any]:
    """The queued (or replayed) batch preparation job of one application."""
    from datasetui.delivery.workflow import dispatch_registered_job
    from datasetui.keep_model.train import verify_model
    from datasetui.segmentation.catalog import (
        dataset_catalog,
        refuse_episodes_over_frame_limit,
    )
    from datasetui.segmentation.errors import KEEP_APPLY_KEY_PREFIX
    from datasetui.segmentation.workflow_contract import BatchPrepare, TemplateSave
    from datasetui.segmentation.workflows import save_template

    profile_id = str(request.profile_id)
    database.get_profile(profile_id)
    replay = _existing(database, profile_id, request.idempotency_key)
    if replay is not None:
        return replay
    model, _ = verify_model(database, settings, model_id, profile_id=profile_id)
    catalog = dataset_catalog(database, settings, str(request.dataset_id))
    available = catalog["video_keys"]
    if request.video_keys is not None:
        missing = [key for key in request.video_keys if key not in available]
        if missing:
            raise KeepModelError(f"데이터셋에 없는 카메라입니다: {', '.join(missing)}")
        video_keys = list(request.video_keys)
    else:
        video_keys = [key for key in model["video_keys"] if key in available]
        if not video_keys:
            raise KeepModelError("모델을 학습한 카메라가 이 데이터셋에 없습니다. 적용할 카메라를 고르세요.")
    total = catalog["total_episodes"]
    episodes = list(request.episode_indices) if request.episode_indices is not None else list(range(total))
    if not episodes:
        raise KeepModelError("데이터셋에 에피소드가 없습니다.")
    if any(episode >= total for episode in episodes):
        raise KeepModelError("데이터셋에 없는 에피소드가 있습니다.")
    # From the episode metadata, before the template is saved and before
    # anything is queued or hashed (the job checks the frames again).
    refuse_episodes_over_frame_limit(
        database, settings, str(request.dataset_id), episodes, apply_to_all=True
    )
    # The trash refusals of create_job, before the template is saved: a
    # refused press must not leave a template behind (and a second one after
    # the press that is accepted).
    database.assert_job_creation_allowed(
        {"dataset_id": str(request.dataset_id)}, kind="segmentation.batch_prepare"
    )
    template = save_template(
        database,
        settings,
        TemplateSave.model_validate(
            {
                "profile_id": profile_id,
                "name": f"YOLO · {model['name']}"[:120],
                "dataset_id": str(request.dataset_id),
                "metadata_revision": catalog["metadata_revision"],
                "cameras": [keep_camera(key, model_id) for key in video_keys],
            }
        ),
    )
    payload = BatchPrepare.model_validate(
        {
            "profile_id": profile_id,
            "idempotency_key": f"{KEEP_APPLY_KEY_PREFIX}{request.idempotency_key}",
            "template_id": template["id"],
            "dataset_id": str(request.dataset_id),
            "metadata_revision": catalog["metadata_revision"],
            "episode_indices": episodes,
            "video_keys": video_keys,
            "same_camera_setup_confirmed": True,
        }
    )
    job, _ = database.create_job(
        kind="segmentation.batch_prepare",
        queue_name=job_queue("segmentation.batch_prepare"),
        profile_id=profile_id,
        payload=payload.model_dump(mode="json"),
        idempotency_key=payload.idempotency_key,
    )
    database.insert_keep_model_application(
        job_id=job["id"],
        model_id=model_id,
        profile_id=profile_id,
        dataset_id=str(request.dataset_id),
        template_id=template["id"],
        video_keys_json=json.dumps(video_keys),
        episode_count=len(episodes),
        idempotency_key=request.idempotency_key,
    )
    dispatch_registered_job(database, dispatcher, settings, job)
    return database.get_job(job["id"])
