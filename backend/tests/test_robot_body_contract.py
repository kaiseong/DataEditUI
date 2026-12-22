from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from datasetui.segmentation.contract import RegionPrompt, SegmentationSpec  # noqa: E402
from datasetui.segmentation.workflow_contract import BatchCreate, CameraTemplate  # noqa: E402
from datasetui.segmentation.workflows import _instantiate_camera, reuse_warnings  # noqa: E402
from datasetui.segmentation.workspace import ConfirmedObject  # noqa: E402

CAL = "6e5c1d2a-1111-4e9b-9c1c-3b5f1d2e4a11"
DS = "6e5c1d2a-2222-4e9b-9c1c-3b5f1d2e4a11"
ROBOT = {"profile_id": "rby1m-v1.2-high-speed", "role": "left_wrist", "calibration_id": CAL}


def robot_prompt(object_id=1, **extra):
    return {"object_id": object_id, "frame_index": 0, "target": "protect", "source": "robot_body", "robot": ROBOT, **extra}


def test_robot_prompt_rules():
    prompt = RegionPrompt.model_validate(robot_prompt())
    assert prompt.is_robot and prompt.robot.role == "left_wrist"
    # SAM prompts are serialized without the robot fields: stored specs and their hashes stay the same
    sam = RegionPrompt.model_validate({"frame_index": 0, "target": "protect", "text": "board"})
    assert "source" not in sam.model_dump(mode="json") and "robot" not in sam.model_dump(mode="json")
    dumped = prompt.model_dump(mode="json")
    assert dumped["source"] == "robot_body" and dumped["robot"]["calibration_id"] == CAL
    with pytest.raises(ValueError, match="객체 번호"):
        RegionPrompt.model_validate(robot_prompt(object_id=None))
    with pytest.raises(ValueError, match="남기는 대상"):
        RegionPrompt.model_validate(robot_prompt(target="replace"))
    with pytest.raises(ValueError, match="텍스트·점·박스"):
        RegionPrompt.model_validate(robot_prompt(text="arm"))
    with pytest.raises(ValueError, match="로봇 프로필"):
        RegionPrompt.model_validate({"object_id": 1, "frame_index": 0, "target": "protect", "source": "robot_body"})
    with pytest.raises(ValueError, match="로봇 몸체 객체에만"):
        RegionPrompt.model_validate({"frame_index": 0, "target": "protect", "text": "board", "robot": ROBOT})


def _spec(prompts, mode="object_selection"):
    return {"dataset_id": DS, "fingerprint": "a" * 64, "episode_index": 0, "video_key": "observation.images.left",
            "mode": mode, "prompts": prompts}


def test_spec_rules_for_robot_objects():
    spec = SegmentationSpec.model_validate(_spec([robot_prompt(1), {"object_id": 2, "frame_index": 0, "target": "protect", "text": "board"}]))
    assert [p.source for p in spec.prompts] == ["robot_body", "sam"]
    with pytest.raises(ValueError, match="하나만"):
        SegmentationSpec.model_validate(_spec([robot_prompt(1), robot_prompt(1)]))
    with pytest.raises(ValueError, match="함께 쓸 수 없습니다"):
        SegmentationSpec.model_validate(_spec([robot_prompt(1), {"object_id": 1, "frame_index": 3, "target": "protect",
                                                                  "points": [{"x": 0.5, "y": 0.5}]}]))
    with pytest.raises(ValueError, match="번호가 필요"):
        SegmentationSpec.model_validate(_spec([robot_prompt(1), {"frame_index": 0, "target": "protect", "text": "board"}],
                                              mode="protect_foreground"))
    # a robot-only spec satisfies the protect requirement and needs no text
    only = SegmentationSpec.model_validate(_spec([robot_prompt(1)], mode="protect_foreground"))
    assert only.prompts[0].is_robot


def test_wrist_template_accepts_a_robot_only_object_and_carries_it_to_other_episodes():
    camera = CameraTemplate.model_validate(
        {"video_key": "observation.images.left", "camera_mode": "wrist", "mode": "object_selection",
         "source_episode_index": 0,
         "prompts": [robot_prompt(1), {"object_id": 2, "frame_index": 4, "target": "protect", "text": "board",
                                       "points": [{"x": 0.2, "y": 0.3}]}]}
    )
    payload = BatchCreate.model_validate(
        {"profile_id": CAL, "idempotency_key": "b", "dataset_id": DS, "fingerprint": "a" * 64, "template_id": CAL,
         "episode_indices": [0, 3], "video_keys": ["observation.images.left"], "same_camera_setup_confirmed": False}
    )
    other = _instantiate_camera(camera.model_dump(mode="json"), payload, 3)
    sources = sorted((p["object_id"], p.get("source", "sam")) for p in other["prompts"])
    assert sources == [(1, "robot_body"), (2, "sam")]
    robot = next(p for p in other["prompts"] if p.get("source") == "robot_body")
    assert robot["robot"]["calibration_id"] == CAL and robot["frame_index"] == 0
    board = next(p for p in other["prompts"] if p.get("source", "sam") == "sam")
    assert board["points"] == [] and board["text"] == "board"
    # a wrist template with only the robot object is valid (no text needed)
    CameraTemplate.model_validate({"video_key": "observation.images.left", "camera_mode": "wrist",
                                   "mode": "object_selection", "prompts": [robot_prompt(1)]})
    # and it is not reported as an object that cannot be carried over
    warnings = reuse_warnings(
        {"cameras": [{"video_key": "observation.images.left", "camera_mode": "wrist", "prompts": [robot_prompt(1)]}]},
        {"video_keys": ["observation.images.left"]},
    )
    assert warnings == []


def test_confirmed_object_robot_only():
    item = ConfirmedObject.model_validate({"object_id": 1, "name": "로봇", "target": "protect", "prompts": [robot_prompt(1)]})
    assert item.prompts[0].is_robot
    with pytest.raises(ValueError, match="함께 쓸 수 없습니다"):
        ConfirmedObject.model_validate(
            {"object_id": 1, "name": "로봇", "target": "protect",
             "prompts": [robot_prompt(1), {"object_id": 1, "frame_index": 0, "target": "protect", "text": "arm"}]}
        )
    with pytest.raises(ValueError, match="함께 쓸 수 없습니다"):
        ConfirmedObject.model_validate(
            {"object_id": 1, "name": "로봇", "target": "protect", "prompts": [robot_prompt(1)],
             "corrections": [{"object_id": 1, "frame_index": 0, "target": "protect", "radius": 0.1, "points": [{"x": 0.5, "y": 0.5}]}]}
        )
