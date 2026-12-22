from __future__ import annotations

import hashlib
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest
from PIL import Image

import datasetui.segmentation.engine as sam3_engine
from datasetui.segmentation.engine import Sam3Engine, Sam3InferenceError, Sam3UnavailableError


def _settings(checkpoint: Path, *, expected_sha: str | None = None):
    sha = hashlib.sha256(checkpoint.read_bytes()).hexdigest()
    return SimpleNamespace(
        sam3_checkpoint=checkpoint,
        sam3_checkpoint_sha256=expected_sha or sha,
        segmentation_max_frames=8,
    )


class FakePredictor:
    def __init__(self, outputs_by_session: list[list[dict]]):
        self.outputs_by_session = outputs_by_session
        self.sessions: list[str] = []
        self.start_requests: list[dict] = []
        self.closed: list[str] = []
        self.prompts: list[dict] = []
        self.stream_requests: list[dict] = []
        self.shutdown_called = False

    def handle_request(self, request: dict):
        if request["type"] == "start_session":
            self.start_requests.append(request)
            session_id = f"session-{len(self.sessions)}"
            self.sessions.append(session_id)
            return {"session_id": session_id}
        if request["type"] == "add_prompt":
            self.prompts.append(request)
            return {
                "frame_index": request["frame_index"],
                "outputs": {"out_obj_ids": np.asarray([1])},
            }
        if request["type"] == "close_session":
            self.closed.append(request["session_id"])
            return {"is_success": True}
        raise AssertionError(request)

    def handle_stream_request(self, request: dict):
        self.stream_requests.append(request)
        index = int(request["session_id"].split("-")[-1])
        yield from self.outputs_by_session[index]

    def shutdown(self):
        self.shutdown_called = True


def _frame(
    frame_index: int,
    mask: np.ndarray,
    *,
    object_id: int = 1,
    discovered_mask: np.ndarray | None = None,
) -> dict:
    object_ids = [object_id]
    masks = [mask]
    if discovered_mask is not None:
        object_ids.append(999)
        masks.append(discovered_mask)
    return {
        "frame_index": frame_index,
        "outputs": {
            "out_obj_ids": np.asarray(object_ids),
            "out_binary_masks": np.stack(masks),
        },
    }


def test_propagate_unions_independent_prompt_sessions_and_writes_all_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"licensed checkpoint")
    video = tmp_path / "episode.mp4"
    video.write_bytes(b"predictor-owned fake video")
    left = np.asarray([[1, 0], [0, 0]], dtype=bool)
    right = np.asarray([[0, 1], [0, 0]], dtype=bool)
    empty = np.zeros((2, 2), dtype=bool)
    predictor = FakePredictor(
        [
            [
                _frame(0, left),
                _frame(1, empty, discovered_mask=np.ones_like(empty)),
                _frame(2, empty),
            ],
            [
                _frame(0, right, discovered_mask=np.ones_like(right)),
                _frame(1, right),
                _frame(2, empty),
            ],
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda checkpoint: predictor)
    lease_checks: list[None] = []

    result = Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[
            {
                "frame_index": 0,
                "target": "replace",
                "text": "table",
                "box": None,
            },
            {
                "frame_index": 1,
                "target": "replace",
                "text": "",
                "points": [
                    {"x": 0.75, "y": 0.25, "label": 1},
                    {"x": 0.25, "y": 0.75, "label": 0},
                ],
                "box": [0.5, 0.0, 0.5, 0.5],
            },
        ],
        frame_count=3,
        output_dir=tmp_path / "masks",
        check_lease=lambda: lease_checks.append(None),
    )

    assert result["engine"] == "sam3.1-multiplex"
    assert result["upstream_commit"] == sam3_engine.SAM3_UPSTREAM_COMMIT
    assert result["dimensions"] == {"width": 2, "height": 2}
    assert predictor.closed == predictor.sessions == ["session-0", "session-1"]
    assert [request["start_frame_index"] for request in predictor.stream_requests] == [
        0,
        1,
        1,
    ]
    assert all(
        request["offload_video_to_cpu"] is True for request in predictor.start_requests
    )
    assert predictor.shutdown_called is True
    assert predictor.prompts[2]["point_labels"] == [2, 3, 1, 0]
    assert predictor.prompts[1]["bounding_boxes"] == [[0.5, 0.0, 0.5, 0.5]]
    assert predictor.prompts[2]["bounding_boxes"] is None
    assert predictor.prompts[2]["text"] is None
    assert len(lease_checks) >= 6

    replace = np.asarray(Image.open(tmp_path / "masks/replace/000000.png"))
    protect = np.asarray(Image.open(tmp_path / "masks/protect/000000.png"))
    # Text sessions accept a newly discovered matching object on a later frame,
    # while the point-only session remains fenced to its prompted object ID.
    assert replace.tolist() == [[255, 255], [0, 0]]
    assert np.asarray(Image.open(tmp_path / "masks/replace/000001.png")).tolist() == [
        [255, 255],
        [255, 255],
    ]
    assert set(np.unique(replace)) <= {0, 255}
    assert np.count_nonzero(protect) == 0
    assert sorted(path.name for path in (tmp_path / "masks/replace").glob("*.png")) == [
        "000000.png",
        "000001.png",
        "000002.png",
    ]
    assert sorted(path.name for path in (tmp_path / "masks/protect").glob("*.png")) == [
        "000000.png",
        "000001.png",
        "000002.png",
    ]


def test_checkpoint_is_verified_before_predictor_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"wrong checkpoint")
    video = tmp_path / "episode.mp4"
    video.write_bytes(b"video")
    loaded = False

    def load(_checkpoint: Path):
        nonlocal loaded
        loaded = True

    monkeypatch.setattr(sam3_engine, "_build_predictor", load)
    with pytest.raises(Sam3UnavailableError, match="SHA-256"):
        Sam3Engine(_settings(checkpoint, expected_sha="0" * 64)).propagate(
            video_path=video,
            prompts=[{"frame_index": 0, "target": "replace", "text": "table"}],
            frame_count=1,
            output_dir=tmp_path / "masks",
            check_lease=lambda: None,
        )
    assert loaded is False


def test_same_object_keyframes_use_one_track_and_latest_frame_result(
    tmp_path, monkeypatch
):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "video.mp4"
    video.write_bytes(b"test clip")
    old = np.asarray([[1, 0], [0, 0]], dtype=bool)
    corrected = np.asarray([[0, 1], [0, 0]], dtype=bool)
    predictor = FakePredictor(
        [[_frame(0, old), _frame(1, corrected), _frame(0, corrected)]]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: predictor)
    result = Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[
            {
                "object_id": 7,
                "frame_index": 0,
                "target": "protect",
                "points": [{"x": 0.1, "y": 0.1}],
            },
            {
                "object_id": 7,
                "frame_index": 1,
                "target": "protect",
                "points": [{"x": 0.8, "y": 0.1}],
            },
        ],
        frame_count=2,
        output_dir=tmp_path / "masks",
        check_lease=lambda: None,
    )
    assert result["session_count"] == 1
    assert len(predictor.prompts) == 2 and len(predictor.stream_requests) == 1
    assert predictor.stream_requests[0]["start_frame_index"] == 1
    assert predictor.prompts[0]["session_id"] == predictor.prompts[1]["session_id"]
    assert predictor.prompts[0]["obj_id"] == predictor.prompts[1]["obj_id"]
    actual = np.asarray(Image.open(tmp_path / "masks/protect/000000.png")) > 0
    assert np.array_equal(actual, corrected)
    assert result["candidates"][0]["candidate_id"] == "7-1"


def test_text_correction_resolves_one_instance_from_current_session_geometry(
    tmp_path, monkeypatch
):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "video.mp4"
    video.write_bytes(b"test clip")
    left = np.asarray([[1, 0], [0, 0]], dtype=bool)
    right = np.asarray([[0, 1], [0, 0]], dtype=bool)

    class MultiplePredictor(FakePredictor):
        def handle_request(self, request):
            response = super().handle_request(request)
            if request["type"] == "add_prompt" and request["text"]:
                response["outputs"]["out_obj_ids"] = np.asarray([1, 999])
            return response

    predictor = MultiplePredictor(
        [
            [
                _frame(0, left, discovered_mask=right),
                _frame(1, left, discovered_mask=right),
            ]
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: predictor)
    result = Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[
            {"object_id": 1, "frame_index": 0, "target": "protect", "text": "plug"},
            {
                "object_id": 1,
                "frame_index": 1,
                "target": "protect",
                "points": [{"x": 0.99, "y": 0.01}],
            },
        ],
        frame_count=2,
        output_dir=tmp_path / "masks",
        check_lease=lambda: None,
    )
    assert len(predictor.sessions) == 1
    assert predictor.prompts[1]["obj_id"] == 999
    assert len(predictor.stream_requests) == 3
    assert [candidate["candidate_id"] for candidate in result["candidates"]] == [
        "1-999"
    ]
    assert np.array_equal(
        np.asarray(Image.open(tmp_path / "masks/protect/000000.png")) > 0, right
    )


def test_missing_frame_is_rejected_and_session_is_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"licensed checkpoint")
    video = tmp_path / "episode.mp4"
    video.write_bytes(b"video")
    mask = np.ones((2, 2), dtype=bool)
    predictor = FakePredictor([[_frame(0, mask)]])
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda checkpoint: predictor)

    with pytest.raises(Sam3InferenceError, match="every requested frame"):
        Sam3Engine(_settings(checkpoint)).propagate(
            video_path=video,
            prompts=[{"frame_index": 0, "target": "replace", "text": "table"}],
            frame_count=2,
            output_dir=tmp_path / "masks",
            check_lease=lambda: None,
        )
    assert predictor.closed == ["session-0"]
    assert predictor.shutdown_called is True


def test_runtime_rejects_host_without_cuda(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"licensed checkpoint")
    monkeypatch.setitem(
        __import__("sys").modules,
        "torch",
        SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)),
    )
    with pytest.raises(Sam3UnavailableError, match="CUDA GPU"):
        sam3_engine._build_predictor(checkpoint)


@pytest.mark.parametrize("reject_weights", [False, True])
def test_runtime_uses_pinned_multiplex_builder_without_weight_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reject_weights: bool
) -> None:
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"licensed checkpoint")
    captured: dict = {}
    state_loads = []
    closed = []

    def load_state(state, strict):
        state_loads.append((state, strict))
        if reject_weights:
            raise RuntimeError("Missing trained checkpoint parameters")

    expected_predictor = SimpleNamespace(
        model=SimpleNamespace(load_state_dict=load_state),
        shutdown=lambda: closed.append(True),
    )
    tracker_loads = []

    def build(**kwargs):
        captured.update(kwargs)
        model_builder.build_sam3_multiplex_video_model(
            checkpoint_path=kwargs["checkpoint_path"], load_from_HF=False
        )
        return expected_predictor

    sam3_package = ModuleType("sam3")
    sam3_package.__path__ = []
    model_builder = ModuleType("sam3.model_builder")
    model_builder.build_sam3_multiplex_video_predictor = build

    def original_tracker(**kwargs):
        tracker_loads.append(kwargs)

    model_builder.build_sam3_multiplex_video_model = original_tracker
    monkeypatch.setitem(
        sys.modules,
        "torch",
        SimpleNamespace(
            cuda=SimpleNamespace(is_available=lambda: True),
            load=lambda *args, **kwargs: {
                "model": {"detector.weight": "verified", "tracker.weight": "verified"}
            },
        ),
    )
    monkeypatch.setitem(sys.modules, "sam3", sam3_package)
    monkeypatch.setitem(sys.modules, "sam3.model_builder", model_builder)
    monkeypatch.setenv("DATASETUI_SAM3_COMMIT", sam3_engine.SAM3_UPSTREAM_COMMIT)

    if reject_weights:
        with pytest.raises(Sam3UnavailableError, match="verified checkpoint"):
            sam3_engine._build_predictor(checkpoint)
        assert closed == [True]
    else:
        adapter = sam3_engine._build_predictor(checkpoint)
        assert adapter.predictor is expected_predictor
    assert tracker_loads == [{"checkpoint_path": None, "load_from_HF": False}]
    assert state_loads == [
        ({"detector.weight": "verified", "tracker.weight": "verified"}, True)
    ]
    assert model_builder.build_sam3_multiplex_video_model is original_tracker
    assert captured == {
        "checkpoint_path": str(checkpoint),
        "use_fa3": False,
        "use_rope_real": False,
        "compile": False,
        "warm_up": False,
        "async_loading_frames": False,
    }


def test_multiplex_adapter_does_not_forward_unsupported_state_offload():
    received = []
    exited = []

    def init_state(*, resource_path, offload_video_to_cpu, async_loading_frames):
        received.append((resource_path, offload_video_to_cpu, async_loading_frames))
        return {"frames": 4}

    predictor = SimpleNamespace(
        model=SimpleNamespace(init_state=init_state),
        async_loading_frames=False,
        _all_inference_states={},
        shutdown=lambda: None,
        bf16_context=SimpleNamespace(__exit__=lambda *args: exited.append(args)),
    )
    adapter = sam3_engine._MultiplexCompatibilityAdapter(predictor)
    result = adapter.handle_request(
        {
            "type": "start_session",
            "resource_path": "/clip.mp4",
            "offload_video_to_cpu": True,
        }
    )
    assert received == [("/clip.mp4", True, False)]
    assert predictor._all_inference_states[result["session_id"]]["state"] == {
        "frames": 4
    }
    with pytest.raises(Sam3InferenceError, match="state offload"):
        adapter.handle_request(
            {
                "type": "start_session",
                "resource_path": "/clip.mp4",
                "offload_state_to_cpu": True,
            }
        )
    adapter.shutdown()
    adapter.shutdown()
    assert len(exited) == 1


def test_box_keyframe_becomes_instance_corner_points_without_semantic_reset(
    tmp_path, monkeypatch
):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"test clip")
    predictor = FakePredictor(
        [
            [
                _frame(0, np.ones((2, 2), dtype=bool)),
                _frame(1, np.ones((2, 2), dtype=bool)),
            ]
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: predictor)
    Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[
            {
                "object_id": 1,
                "frame_index": 0,
                "target": "protect",
                "points": [{"x": 0.5, "y": 0.5}],
            },
            {
                "object_id": 1,
                "frame_index": 1,
                "target": "protect",
                "box": [0.25, 0.25, 0.5, 0.5],
            },
        ],
        frame_count=2,
        output_dir=tmp_path / "masks",
        check_lease=lambda: None,
    )
    corrected = predictor.prompts[1]
    assert corrected["bounding_boxes"] is None and corrected["text"] is None
    assert corrected["points"] == [[0.25, 0.25], [0.75, 0.75]]
    assert corrected["point_labels"] == [2, 3]
    assert corrected["obj_id"] == predictor.prompts[0]["obj_id"]


def test_point_only_adapter_preserves_real_masks_without_semantic_cache():
    states = {
        "session": {
            "state": {"num_frames": 3, "cached_frame_outputs": {0: {7: "original"}}}
        }
    }

    def handle(request):
        state = states[request["session_id"]]["state"]
        # Exact upstream merge contract: absent frame returns {} before refine.
        return {
            index: (
                {**state["cached_frame_outputs"][index], 1: "real-model-mask"}
                if index in state["cached_frame_outputs"]
                else {}
            )
            for index in range(3)
        }

    adapter = sam3_engine._MultiplexCompatibilityAdapter(
        SimpleNamespace(_all_inference_states=states, handle_request=handle)
    )
    outputs = adapter.handle_request(
        {"type": "add_prompt", "session_id": "session", "points": [[0.4, 0.5]]}
    )
    assert all(output[1] == "real-model-mask" for output in outputs.values())
    assert outputs[0][7] == "original"
    assert states["session"]["state"]["cached_frame_outputs"][1] == {}


def test_point_track_uses_requested_id_when_initial_postprocessing_is_empty(
    tmp_path, monkeypatch
):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"test clip")

    class DelayedPromptOutput(FakePredictor):
        def handle_request(self, request):
            result = super().handle_request(request)
            if request["type"] == "add_prompt":
                result["outputs"]["out_obj_ids"] = np.asarray([], dtype=np.int64)
            return result

    predictor = DelayedPromptOutput(
        [
            [
                _frame(0, np.ones((2, 2), dtype=bool)),
                _frame(1, np.ones((2, 2), dtype=bool)),
            ]
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: predictor)
    result = Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[
            {
                "object_id": 1,
                "frame_index": 0,
                "target": "protect",
                "points": [{"x": 0.5, "y": 0.5}],
            }
        ],
        frame_count=2,
        output_dir=tmp_path / "masks",
        check_lease=lambda: None,
    )
    assert result["candidates"][0]["candidate_id"] == "1-1"
    assert np.asarray(Image.open(tmp_path / "masks/protect/000001.png")).all()


def test_last_endpoint_runs_backwards_first_but_interior_keeps_bidirectional():
    predictor = SimpleNamespace(
        _all_inference_states={"session": {"state": {"num_frames": 3}}},
        handle_stream_request=lambda request: iter([request["propagation_direction"]]),
    )
    adapter = sam3_engine._MultiplexCompatibilityAdapter(predictor)
    request = {
        "type": "propagate_in_video",
        "session_id": "session",
        "propagation_direction": "both",
        "start_frame_index": 2,
    }
    assert list(adapter.handle_stream_request(request)) == ["backward", "forward"]
    assert list(adapter.handle_stream_request({**request, "start_frame_index": 1})) == [
        "both"
    ]


def test_mixed_spatial_hints_use_one_track_and_accumulate_brush(tmp_path, monkeypatch):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"test clip")
    predictor = FakePredictor(
        [
            [
                _frame(0, np.ones((2, 2), dtype=bool)),
                _frame(1, np.ones((2, 2), dtype=bool)),
            ]
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: predictor)
    prompts = [
        {
            "object_id": 2,
            "frame_index": 0,
            "target": "replace",
            "box": [0, 0, 1, 0.2],
            "points": [
                {"x": 0.3, "y": 0.6, "label": 1},
                {"x": 0.9, "y": 0.9, "label": 0},
            ],
        },
        {
            "object_id": 2,
            "frame_index": 0,
            "target": "replace",
            "points": [{"x": 0.4, "y": 0.6, "label": 1}],
        },
        {
            "object_id": 2,
            "frame_index": 0,
            "target": "replace",
            "points": [{"x": 0.8, "y": 0.8, "label": 0}],
        },
        {
            "object_id": 2,
            "frame_index": 1,
            "target": "replace",
            "box": [0.2, 0.2, 0.3, 0.3],
        },
    ]
    result = Sam3Engine(_settings(checkpoint), mixed_spatial=True).propagate(
        video_path=video,
        prompts=prompts,
        frame_count=2,
        output_dir=tmp_path / "out",
        check_lease=lambda: None,
    )
    assert len(predictor.sessions) == 1
    assert len(predictor.prompts) == 4
    assert predictor.prompts[0]["point_labels"] == [2, 3, 1, 0]
    assert predictor.prompts[0]["points"] == [[0, 0], [1, 0.2], [0.3, 0.6], [0.9, 0.9]]
    assert all(
        p["bounding_boxes"] is None and p["text"] is None for p in predictor.prompts
    )
    assert [p.get("clear_old_points", True) for p in predictor.prompts] == [
        True,
        False,
        False,
        True,
    ]
    assert (
        len(predictor.stream_requests) == 1
    )  # no semantic candidate-resolution prerequisite
    assert result["hint_policy"] == sam3_engine.MIXED_HINT_POLICY


def test_mixed_box_only_is_instance_geometry_not_semantic_detection():
    from datasetui.segmentation.contract import RegionPrompt

    predictor = FakePredictor([])
    prompt = RegionPrompt(frame_index=0, target="protect", box=(0, 0, 1, 0.2))
    _, ids = sam3_engine._add_initial_prompt(
        predictor, "session", prompt, 1, lambda: None, mixed_spatial=True
    )
    assert ids == {1}
    assert predictor.prompts[0]["point_labels"] == [2, 3]
    assert predictor.prompts[0]["bounding_boxes"] is None


@pytest.mark.parametrize("matches", [0, 2])
def test_semantic_hint_conflict_reports_object_and_action(matches):
    from datasetui.segmentation.contract import RegionPrompt
    from datasetui.tasks import _public_failure

    mask = np.ones((2, 2), dtype=bool) if matches else np.zeros((2, 2), dtype=bool)
    predictor = FakePredictor(
        [[_frame(0, mask, discovered_mask=mask if matches else None)]]
    )
    prompt = RegionPrompt(
        object_id=2,
        frame_index=0,
        target="replace",
        text="board",
        points=[{"x": 0.5, "y": 0.5}],
    )
    with pytest.raises(Sam3InferenceError) as error:
        sam3_engine._resolve_correction_object(
            predictor, "session-0", prompt, prompt, 1, lambda: None
        )
    code, message = _public_failure(error.value)
    assert code == "segmentation_guidance"
    assert "객체 2" in message and "텍스트" in message
    assert ("없습니다" if matches == 0 else "여러 개") in message
    assert (
        _public_failure(Sam3InferenceError("/private/arbitrary error"))[1]
        == "SAM 3.1이 모든 프레임의 올바른 마스크를 만들지 못해 중단했습니다. 입력 범위를 확인한 뒤 다시 실행하고, 반복되면 관리자에게 작업 ID를 알려 주세요."
    )


def test_detection_score_alignment_and_invalid_values():
    assert sam3_engine._detection_scores({'outputs': {'out_obj_ids': [8, 2], 'out_probs': [.2, .8]}}) == {8:.2, 2:.8}
    for scores in ([.2], [float('nan'), .8], [-1,.8], [1.1,.8]):
        with pytest.raises(Sam3InferenceError):
            sam3_engine._detection_scores({'outputs': {'out_obj_ids': [8,2], 'out_probs': scores}})
    assert sam3_engine._detection_scores({'original_detection_scores': {8:.6}, 'outputs': {'out_obj_ids':[8], 'out_probs':[1.]}}) == {8:.6}


@pytest.mark.parametrize("singleton", [False, True])
def test_selected_group_matches_masks_not_ephemeral_ids_and_refines_one_member(singleton):
    from datasetui.segmentation.contract import RegionPrompt
    left = np.array([[1,0],[1,0]], dtype=bool)
    right = ~left
    response = {'frame_index':0, 'outputs':{'out_obj_ids':np.array([70,91]),
        'out_probs':np.array([.7,.9]), 'out_binary_masks':np.array([left,right])}}
    class Predictor:
        def __init__(self): self.requests=[]
        def handle_request(self, request):
            self.requests.append(request)
            return response
        def handle_stream_request(self, request): yield response
    predictor=Predictor()
    sample='00000000-0000-0000-0000-000000000001'
    prompt=RegionPrompt(object_id=1, frame_index=0, target='protect', text='wire', confidence_threshold=.5,
        selected_candidates=[{'sample_id':sample,'candidate_id':'1-2'},{'sample_id':sample,'candidate_id':'1-3'}],
        member_candidate_id='1-3', points=[{'x':.8,'y':.8,'label':0}])
    if singleton:
        prompt = prompt.model_copy(update={'selected_candidates': prompt.selected_candidates[1:], 'member_candidate_id': None})
    result, ids=sam3_engine._add_initial_prompt(predictor,'session',prompt,1,lambda:None,
        reference_masks={(sample,'1-2'):left, (sample,'1-3'):right})
    assert ids == ({91} if singleton else {70,91})
    assert result['member_ids'] == ({'1-3':91} if singleton else {'1-2':70,'1-3':91})
    assert predictor.requests[-1]['obj_id']==91
    assert result['original_detection_scores']=={70:.7,91:.9}


def _low_score_group(probs, threshold):
    from datasetui.segmentation.contract import RegionPrompt
    left = np.array([[1,0],[1,0]], dtype=bool)
    right = ~left
    response = {'frame_index':0, 'outputs':{'out_obj_ids':np.array([70,91]),
        'out_probs':np.array(probs), 'out_binary_masks':np.array([left,right])}}
    class Predictor:
        def handle_request(self, request): return response
        def handle_stream_request(self, request): yield response
    sample='00000000-0000-0000-0000-000000000001'
    prompt=RegionPrompt(object_id=3, frame_index=0, target='protect', text='black arm', confidence_threshold=threshold,
        selected_candidates=[{'sample_id':sample,'candidate_id':'3-2'},{'sample_id':sample,'candidate_id':'3-3'}])
    return Predictor(), prompt, {(sample,'3-2'):left, (sample,'3-3'):right}


@pytest.mark.parametrize("threshold", [0, .01, .05, .1, .5, 1])
def test_reidentify_gate_never_exceeds_the_selection_gate(threshold):
    assert sam3_engine._reidentify_threshold(threshold) <= threshold


def test_candidates_selected_under_a_low_gate_are_found_again():
    # Chosen at 0.024 and 0.018 under a 0.01 gate.
    predictor, prompt, references = _low_score_group([.024, .018], .01)
    result, ids = sam3_engine._add_initial_prompt(predictor, 'session', prompt, 1, lambda: None,
        reference_masks=references)
    assert ids == {70, 91}
    assert result['member_ids'] == {'3-2': 70, '3-3': 91}


def test_unmatched_selected_candidate_names_the_candidate_not_the_points():
    from datasetui.tasks import _public_failure
    predictor, prompt, references = _low_score_group([.9, .9], .5)
    sample = prompt.selected_candidates[0].sample_id
    references[(str(sample), '3-3')] = np.zeros((2, 2), dtype=bool)
    with pytest.raises(sam3_engine.Sam3CandidateMatchError) as error:
        sam3_engine._add_initial_prompt(predictor, 'session', prompt, 1, lambda: None,
            reference_masks=references)
    code, message = _public_failure(error.value)
    assert code == "segmentation_guidance"
    assert "객체 3" in message and "3-3" in message and "후보 찾기" in message
    assert "포함점" not in message


def test_batched_grounding_chunks_stay_inside_the_video():
    calls = []
    class Detector:
        def forward_video_grounding_batched_multigpu(self, **kwargs):
            calls.append(kwargs)
    model = SimpleNamespace(detector=Detector())
    adapter = sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))  # wraps once
    detect = model.detector.forward_video_grounding_batched_multigpu
    # A 26-frame clip, forward from clip frame 7.
    detect(num_frames=26, max_frame_num_to_track=26, propagate_in_video_start_frame_idx=7, track_in_reverse=False)
    detect(num_frames=26, max_frame_num_to_track=26, propagate_in_video_start_frame_idx=0, track_in_reverse=False)
    detect(num_frames=26, max_frame_num_to_track=26, propagate_in_video_start_frame_idx=7, track_in_reverse=True)
    detect(num_frames=26, max_frame_num_to_track=None, propagate_in_video_start_frame_idx=7, track_in_reverse=False)
    assert [c["max_frame_num_to_track"] for c in calls] == [19, 26, 26, None]
    assert adapter.predictor.model is model

def test_detector_pruning_gates_follow_requested_threshold():
    model=SimpleNamespace(score_threshold_detection=.4,new_det_thresh=.65,image_only_det_thresh=.5)
    adapter=sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    adapter.configure_detection_threshold(None)
    assert model.score_threshold_detection==.4 and model.new_det_thresh==.65
    adapter.configure_detection_threshold(.1)
    assert model.score_threshold_detection==model.new_det_thresh==model.image_only_det_thresh==.1
    adapter.configure_detection_threshold(None)
    assert model.score_threshold_detection==.4 and model.new_det_thresh==.65 and model.image_only_det_thresh==.5


def test_redetected_group_correction_does_not_drop_other_members(tmp_path, monkeypatch):
    from datasetui.segmentation.contract import RegionPrompt
    left=np.array([[1,0],[1,0]],dtype=bool)
    right=~left
    response={'frame_index':0,'outputs':{'out_obj_ids':np.array([1,2]),'out_probs':np.array([.8,.9]),'out_binary_masks':np.array([left,right])}}
    class Predictor(FakePredictor):
        def handle_request(self,request):
            if request['type']=='add_prompt':
                self.prompts.append(request)
                return response
            return super().handle_request(request)
    predictor=Predictor([[response]])
    targets=sam3_engine._prepare_output_directories(tmp_path/'masks')
    result=sam3_engine._propagate_masks(predictor=predictor,video_path=tmp_path/'clip.mp4',frame_count=1,
        target_directories=targets,checkpoint_sha256='a'*64,check_lease=lambda:None,mixed_spatial=True,
        prompts=[RegionPrompt(object_id=1,frame_index=0,target='protect',text='wire',confidence_threshold=.5),
                 RegionPrompt(object_id=1,frame_index=0,target='protect',points=[{'x':0,'y':0,'label':1}])])
    assert {c['sam_object_id'] for c in result['candidates']}=={1,2}
    assert {c['sam_object_id'] for c in result['candidates'] if c['manually_refined']}=={1}


def test_unassigned_member_only_resolves_singleton():
    from datasetui.segmentation.errors import SegmentationGuidanceError
    assert sam3_engine._selected_member({'4-0': 91}, None) == 91
    assert sam3_engine._selected_member({'4-0': 91, '4-1': 70}, '4-1') == 70
    for members, candidate in [({}, None), ({'4-0': 91, '4-1': 70}, None), ({'4-0': 91}, '4-2')]:
        with pytest.raises(SegmentationGuidanceError):
            sam3_engine._selected_member(members, candidate)


def test_grounding_identity_survives_corrected_display_mask(tmp_path):
    from datasetui.segmentation.contract import RegionPrompt
    from PIL import Image
    sample = '00000000-0000-0000-0000-000000000001'
    root = tmp_path / 'segmentation-samples' / sample
    root.mkdir(parents=True)
    original = np.array([[1, 0], [0, 0]], dtype=bool)
    corrected = np.ones((2, 2), dtype=bool)
    Image.fromarray(corrected.astype('uint8') * 255).save(root / 'candidate-1-0.png')
    Image.fromarray(original.astype('uint8') * 255).save(root / 'grounding-1-0.png')
    prompt = RegionPrompt(object_id=1, frame_index=0, target='protect', text='board',
        selected_candidates=[dict(sample_id=sample, candidate_id='1-0')])
    masks = sam3_engine._load_candidate_masks(SimpleNamespace(jobs_root=tmp_path), [prompt])
    assert np.array_equal(masks[(sample, '1-0')], original)
    (root / 'grounding-1-0.png').unlink()
    legacy = sam3_engine._load_candidate_masks(SimpleNamespace(jobs_root=tmp_path), [prompt])
    assert np.array_equal(legacy[(sample, '1-0')], corrected)


def test_grounding_snapshot_is_not_mutated_by_refinement():
    mask = np.array([[1, 0], [0, 0]], dtype=bool)
    response = {'frame_index': 0, 'outputs': {'out_obj_ids': np.array([7]),
        'out_binary_masks': np.array([mask])}}
    saved = sam3_engine._grounding_masks(response, 1)
    response['outputs']['out_binary_masks'][:] = True
    assert np.array_equal(saved[7], mask)


@pytest.mark.parametrize("fails", [False, True])
def test_finished_jobs_return_cached_gpu_memory(tmp_path, monkeypatch, fails):
    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    video = tmp_path / "video.mp4"
    video.write_bytes(b"test clip")
    mask = np.asarray([[1, 0], [0, 0]], dtype=bool)
    predictor = FakePredictor([[_frame(0, mask), _frame(1, mask)]])
    built = []

    def build(_):
        built.append(True)
        return predictor

    monkeypatch.setattr(sam3_engine, "_build_predictor", build)
    released = []
    fake_torch = ModuleType("torch")
    fake_torch.cuda = SimpleNamespace(
        is_available=lambda: True, empty_cache=lambda: released.append(True)
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    def lease():
        # Fail mid-inference, after the predictor holds GPU memory.
        if fails and built:
            raise RuntimeError("lease lost")

    run = lambda: Sam3Engine(_settings(checkpoint)).propagate(  # noqa: E731
        video_path=video,
        prompts=[
            {"object_id": 1, "frame_index": 0, "target": "protect",
             "points": [{"x": 0.1, "y": 0.1}]},
        ],
        frame_count=2,
        output_dir=tmp_path / "masks",
        check_lease=lease,
    )
    if fails:
        with pytest.raises(RuntimeError):
            run()
    else:
        run()
    assert released == [True]


def test_failed_job_frees_its_tensors_before_returning_gpu_memory(tmp_path, monkeypatch):
    import gc
    import weakref

    checkpoint = tmp_path / "sam3.pt"
    checkpoint.write_bytes(b"test checkpoint")
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda _: FakePredictor([]))
    video = tmp_path / "video.mp4"
    video.write_bytes(b"test clip")

    class Tensor:  # stands in for a GPU tensor held by a failing frame
        pass

    alive = []

    def failing_propagation(**_):
        held = Tensor()
        alive.append(weakref.ref(held))
        raise RuntimeError("No points are provided; please add points first")

    monkeypatch.setattr(sam3_engine, "_propagate_masks", failing_propagation)
    seen_at_release = []

    def release():
        gc.collect()
        seen_at_release.append(alive[0]() is not None)

    monkeypatch.setattr(sam3_engine, "_release_cached_gpu_memory", release)
    with pytest.raises(RuntimeError) as error:
        Sam3Engine(_settings(checkpoint)).propagate(
            video_path=video,
            prompts=[{"object_id": 1, "frame_index": 0, "target": "protect",
                      "points": [{"x": 0.1, "y": 0.1}]}],
            frame_count=1,
            output_dir=tmp_path / "masks",
            check_lease=lambda: None,
        )
    # Released while the exception was still propagating, yet nothing held it.
    assert seen_at_release == [False]
    assert "failing_propagation" in "".join(
        __import__("traceback").format_tb(error.value.__traceback__)
    )


def test_cuda_out_of_memory_is_reported_even_when_wrapped():
    from datasetui.tasks import _public_failure

    class OutOfMemoryError(RuntimeError):
        pass

    try:
        try:
            raise OutOfMemoryError("CUDA out of memory. Tried to allocate 1.27 GiB")
        except OutOfMemoryError as oom:
            raise sam3_engine.Sam3UnavailableError(
                "SAM 3.1 predictor could not load the verified checkpoint"
            ) from oom
    except sam3_engine.Sam3UnavailableError as wrapped:
        assert _public_failure(wrapped)[0] == "gpu_out_of_memory"
    assert _public_failure(OutOfMemoryError("x"))[0] == "gpu_out_of_memory"
    assert _public_failure(sam3_engine.Sam3UnavailableError("other"))[0] == (
        "segmentation_unavailable"
    )


class _BucketTracker:
    """Mimics the pinned multiplex tracker's removal and conditioning rules."""

    def __init__(self):
        self.resets = 0

    @staticmethod
    def state(inputs, cond, non_cond):
        ids = list(inputs)
        return {
            "obj_ids": ids,
            "obj_idx_to_id": dict(enumerate(ids)),
            "point_inputs_per_obj": {i: {} for i in range(len(ids))},
            "mask_inputs_per_obj": {i: {f: "mask" for f in inputs[o]} for i, o in enumerate(ids)},
            "output_dict": {"cond_frame_outputs": {f: f"out{f}" for f in cond},
                            "non_cond_frame_outputs": {f: f"out{f}" for f in non_cond}},
            "output_dict_per_obj": {i: {"cond_frame_outputs": {}, "non_cond_frame_outputs": {}}
                                    for i in range(len(ids))},
            "consolidated_frame_inds": {"cond_frame_outputs": set(cond),
                                        "non_cond_frame_outputs": set(non_cond)},
            "frames_already_tracked": {f: {} for f in (*cond, *non_cond)},
        }

    def _reset_tracking_results(self, state):
        self.resets += 1
        for inputs in state["mask_inputs_per_obj"].values():
            inputs.clear()
        state["output_dict"]["cond_frame_outputs"].clear()
        state["output_dict"]["non_cond_frame_outputs"].clear()

    def clear_all_points_in_frame(self, state, frame, obj_id, need_output=False):
        index = state["obj_ids"].index(obj_id)
        state["mask_inputs_per_obj"][index].pop(frame, None)
        if any(frame in inputs for inputs in state["mask_inputs_per_obj"].values()):
            return
        out = state["output_dict"]["cond_frame_outputs"].pop(frame, None)
        state["consolidated_frame_inds"]["cond_frame_outputs"].discard(frame)
        if out is not None:
            state["output_dict"]["non_cond_frame_outputs"][frame] = out
            state["frames_already_tracked"].pop(frame, None)
        if not state["output_dict"]["cond_frame_outputs"]:
            self._reset_tracking_results(state)

    def remove_objects(self, state, obj_ids, strict=False, need_output=True):
        for obj_id in obj_ids:
            index = state["obj_ids"].index(obj_id)
            for frame in list(state["mask_inputs_per_obj"][index]):
                self.clear_all_points_in_frame(state, frame, obj_id)
        keep = [i for i, o in enumerate(state["obj_ids"]) if o not in obj_ids]
        state["mask_inputs_per_obj"] = {n: state["mask_inputs_per_obj"][i] for n, i in enumerate(keep)}
        state["point_inputs_per_obj"] = {n: {} for n in range(len(keep))}
        state["output_dict_per_obj"] = {n: state["output_dict_per_obj"][i] for n, i in enumerate(keep)}
        state["obj_ids"] = [state["obj_ids"][i] for i in keep]
        state["obj_idx_to_id"] = dict(enumerate(state["obj_ids"]))
        return state["obj_ids"], []


def test_removing_a_buckets_conditioning_track_keeps_its_other_objects_trackable():
    # Track 17 holds the bucket's only conditioning frame (458); removing it
    # upstream wipes tracks 20.. and SAM fails "No points are provided".
    tracker = _BucketTracker()
    sam3_engine._keep_bucket_conditioning_on_removal(tracker)
    state = tracker.state({17: [458], 20: [466]}, cond=[458], non_cond=[466])
    tracker.remove_objects(state, [17])
    assert state["obj_ids"] == [20]
    assert state["mask_inputs_per_obj"] == {0: {466: "mask"}}
    assert list(state["output_dict"]["cond_frame_outputs"]) == [466]
    assert 466 in state["consolidated_frame_inds"]["cond_frame_outputs"]
    assert tracker.resets == 0


def test_bucket_removals_that_upstream_handles_are_unchanged():
    tracker = _BucketTracker()
    sam3_engine._keep_bucket_conditioning_on_removal(tracker)
    # Another conditioning frame survives: plain upstream behaviour.
    state = tracker.state({1: [0], 2: [5]}, cond=[0, 5], non_cond=[])
    tracker.remove_objects(state, [1])
    assert list(state["output_dict"]["cond_frame_outputs"]) == [5]
    assert state["output_dict"]["non_cond_frame_outputs"] == {0: "out0"}
    # The whole bucket goes: upstream reset still runs.
    state = tracker.state({3: [7]}, cond=[7], non_cond=[])
    tracker.remove_objects(state, [3])
    assert state["obj_ids"] == [] and tracker.resets == 1
    sam3_engine._keep_bucket_conditioning_on_removal(tracker)  # installs once
    assert tracker.remove_objects.datasetui_patched


def test_object_limit_caps_one_session_and_restores_the_builder_value():
    model = SimpleNamespace(max_num_objects=16)
    adapter = sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    adapter.configure_object_limit(3)
    assert model.max_num_objects == 3
    adapter.configure_object_limit(40)  # never above the builder's limit
    assert model.max_num_objects == 16
    adapter.configure_object_limit(None)
    assert model.max_num_objects == 16
    fresh = sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    fresh.configure_object_limit(None)  # untouched sessions keep the default
    assert model.max_num_objects == 16


def test_groups_without_chosen_candidates_get_the_bounded_object_limit(tmp_path, monkeypatch):
    monkeypatch.delenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, raising=False)
    from datasetui.segmentation.contract import RegionPrompt

    limits = []
    mask = np.asarray([[1, 0], [0, 0]], dtype=bool)
    predictor = FakePredictor([[_frame(0, mask)]])
    predictor.configure_object_limit = limits.append
    sam3_engine._propagate_masks(
        predictor=predictor,
        video_path=tmp_path / "video.mp4",
        prompts=[RegionPrompt(object_id=1, frame_index=0, target="protect",
                              points=[{"x": 0.1, "y": 0.1}])],
        frame_count=1,
        target_directories=sam3_engine._prepare_output_directories(tmp_path / "masks"),
        checkpoint_sha256="a" * 64,
        check_lease=lambda: None,
    )
    assert limits == [None, 6]  # unlimited grounding, then the bounded stray-track cap


@pytest.mark.parametrize(("switch", "expected"), [("", [None, 6]), ("true", [6, 6])])
def test_first_grounding_cap_follows_its_switch(tmp_path, monkeypatch, switch, expected):
    # Off by default (unlimited first grounding); on, an object
    # without chosen pieces is grounded under the bounded cap already.
    monkeypatch.delenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, raising=False)
    monkeypatch.setenv(sam3_engine.CAP_FIRST_GROUNDING_ENV, switch)
    from datasetui.segmentation.contract import RegionPrompt

    limits = []
    mask = np.asarray([[1, 0], [0, 0]], dtype=bool)
    predictor = FakePredictor([[_frame(0, mask)]])
    predictor.configure_object_limit = limits.append
    sam3_engine._propagate_masks(
        predictor=predictor,
        video_path=tmp_path / "video.mp4",
        prompts=[RegionPrompt(object_id=1, frame_index=0, target="protect",
                              points=[{"x": 0.1, "y": 0.1}])],
        frame_count=1,
        target_directories=sam3_engine._prepare_output_directories(tmp_path / "masks"),
        checkpoint_sha256="a" * 64,
        check_lease=lambda: None,
    )
    assert limits == expected


def test_image_positional_encoding_is_stored_once_per_session():
    torch = pytest.importorskip("torch")
    encoding = torch.arange(24, dtype=torch.float32).reshape(1, 2, 3, 4)
    outputs = {
        frame: {"image_pos_enc": encoding.clone(), "pred_masks": torch.zeros(1)}
        for frame in range(3)
    }
    outputs[2]["image_pos_enc"] = encoding + 1  # different values stay as they are
    tracker_state = {
        "output_dict": {"cond_frame_outputs": {0: outputs[0]},
                        "non_cond_frame_outputs": {1: outputs[1], 2: outputs[2]}},
        "output_dict_per_obj": {},
    }
    predictor = SimpleNamespace(
        _all_inference_states={"s": {"state": {"sam2_inference_states": [tracker_state]}}},
        handle_stream_request=lambda request: iter([{"frame_index": 0}]),
        handle_request=lambda request: {"is_success": True},
    )
    adapter = sam3_engine._MultiplexCompatibilityAdapter(predictor)
    list(adapter.handle_stream_request({"session_id": "s", "propagation_direction": "both",
                                        "start_frame_index": 0}))
    assert outputs[0]["image_pos_enc"] is outputs[1]["image_pos_enc"]
    assert torch.equal(outputs[1]["image_pos_enc"], encoding)
    assert torch.equal(outputs[2]["image_pos_enc"], encoding + 1)
    assert outputs[2]["image_pos_enc"] is not outputs[0]["image_pos_enc"]
    adapter.handle_request({"type": "close_session", "session_id": "s"})
    assert adapter.shared_image_pos_enc == {}


def test_detector_grounds_four_frames_per_batch():
    model = SimpleNamespace(batched_grounding_batch_size=16)
    sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    assert model.batched_grounding_batch_size == sam3_engine.DETECTION_BATCH_FRAMES == 4


def test_unreproduced_chosen_candidate_restarts_from_its_mask(tmp_path):
    # A chosen candidate from a one-frame search may not be produced again when
    # the frame is grounded inside the episode video; the object then starts
    # from the candidate's mask instead of failing the sample or preview.
    from datasetui.segmentation.contract import RegionPrompt

    chosen = np.zeros((20, 20), dtype=bool)
    chosen[4:16, 6:14] = True
    other = np.zeros((20, 20), dtype=bool)
    other[0:2, 0:2] = True

    def response(obj_id, mask, score=0.9):
        return {"frame_index": 0, "outputs": {"out_obj_ids": np.array([obj_id]),
                "out_probs": np.array([score]), "out_binary_masks": np.array([mask])}}

    class Predictor:
        def __init__(self):
            self.requests = []

        def handle_request(self, request):
            self.requests.append(request)
            if request["type"] == "start_session":
                return {"session_id": f"s{sum(r['type'] == 'start_session' for r in self.requests)}"}
            if request["type"] == "close_session":
                return {"is_success": True}
            if request.get("text"):
                return response(7, other, 0.6)  # grounding: only an unrelated piece
            return response(request["obj_id"], chosen)

        def handle_stream_request(self, request):
            yield response(1, chosen)

    predictor = Predictor()
    sample = "00000000-0000-0000-0000-000000000005"
    prompt = RegionPrompt(object_id=5, frame_index=0, target="protect", text="arm",
                          confidence_threshold=0.1,
                          selected_candidates=[{"sample_id": sample, "candidate_id": "5-5"}])
    provenance = sam3_engine._propagate_masks(
        predictor=predictor, video_path=tmp_path / "v.mp4", prompts=[prompt], frame_count=1,
        target_directories=sam3_engine._prepare_output_directories(tmp_path / "out"),
        checkpoint_sha256="a" * 64, check_lease=lambda: None, mixed_spatial=True,
        candidate_masks={(sample, "5-5"): chosen},
    )
    assert provenance["candidate_fallbacks"] == [{
        "object_id": 5, "frame_index": 0, "candidate_ids": ["5-5"],
        "reason": "candidate_not_reidentified"}]
    second = [r for r in predictor.requests if r["type"] == "add_prompt"][-1]
    assert second["text"] is None and second["point_labels"][:2] == [2, 3]  # box corners
    corners = second["points"][:2]
    assert corners[0] == [6 / 20, 4 / 20] and corners[1] == [14 / 20, 16 / 20]
    assert all(chosen[round(y * 20), round(x * 20)] for x, y in second["points"][2:])
    [candidate] = provenance["candidates"]
    assert candidate["object_id"] == 5 and candidate["area_pixels"] == int(chosen.sum())


def test_object_limit_overflow_admits_no_new_detection_instead_of_asserting():
    import numpy as np

    class Model:
        def _drop_new_det_with_obj_limit(self, new_det_fa_inds, det_scores_np, num_to_keep):
            assert 0 <= num_to_keep <= len(new_det_fa_inds)
            if num_to_keep == 0:
                return np.array([], np.int64)
            if num_to_keep == len(new_det_fa_inds):
                return new_det_fa_inds
            order = np.argsort(det_scores_np[new_det_fa_inds])[::-1]
            return new_det_fa_inds[order[:num_to_keep]]

    model = Model()
    sam3_engine._tolerate_object_limit_overflow(model)
    sam3_engine._tolerate_object_limit_overflow(model)  # installs once
    inds = np.array([0, 1, 2])
    scores = np.array([0.2, 0.9, 0.5])
    assert model._drop_new_det_with_obj_limit(inds, scores, -2).tolist() == []  # 5 tracked, limit 3
    assert model._drop_new_det_with_obj_limit(inds, scores, 2).tolist() == [1, 2]  # in range: unchanged
    assert model._drop_new_det_with_obj_limit(inds, scores, 7).tolist() == [0, 1, 2]
    adapter = sam3_engine._MultiplexCompatibilityAdapter(SimpleNamespace(model=model))
    assert adapter.predictor.model._drop_new_det_with_obj_limit.datasetui_tolerant


def test_uncapped_object_limit_reads_the_environment(monkeypatch):
    monkeypatch.delenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, raising=False)
    assert sam3_engine.uncapped_object_limit() == 6
    monkeypatch.setenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, "10")
    assert sam3_engine.uncapped_object_limit() == 10
    monkeypatch.setenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, "0")
    assert sam3_engine.uncapped_object_limit() == 1
    monkeypatch.setenv(sam3_engine.UNCAPPED_OBJECT_LIMIT_ENV, "x")
    assert sam3_engine.uncapped_object_limit() == 6


def test_tracked_object_count_walks_the_predictor_wrapper_chain():
    states = {"s1": {"state": {"tracker_metadata": {"num_obj_per_gpu": [4]}}}, "s2": {"state": {}}}
    pinned = SimpleNamespace(_all_inference_states=states)
    chain = SimpleNamespace(_predictor=SimpleNamespace(predictor=pinned))  # _CountingPredictor -> adapter -> pinned
    assert sam3_engine._tracked_object_count(chain, "s1") == 4
    assert sam3_engine._tracked_object_count(chain, "s2") == 0
    assert sam3_engine._tracked_object_count(chain, "missing") == 0
    assert sam3_engine._tracked_object_count(SimpleNamespace(), "s1") == 0  # fakes without sessions


def test_revisited_frames_clear_only_tracks_the_response_leaves_out(tmp_path, monkeypatch):
    """A candidate's frame gets an empty mask only when the response for
    that frame does not carry it; the final masks are the same as clearing all
    first (a reverse pass that drops a track still clears its old pixels)."""
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"licensed checkpoint")
    video = tmp_path / "episode.mp4"
    video.write_bytes(b"predictor-owned fake video")

    def mask(*cells):
        value = np.zeros((2, 2), dtype=bool)
        for row, column in cells:
            value[row, column] = True
        return value

    def frame(index, objects):
        return {
            "frame_index": index,
            "outputs": {
                "out_obj_ids": np.asarray(list(objects)),
                "out_binary_masks": np.stack(list(objects.values())),
            },
        }

    predictor = FakePredictor(
        [
            [
                frame(1, {1: mask((0, 0)), 2: mask((1, 1))}),
                frame(0, {1: mask((0, 1)), 2: mask((1, 0))}),
                frame(0, {1: mask((0, 0), (0, 1))}),  # reverse pass drops 2
                frame(1, {2: mask((1, 0), (1, 1))}),  # and 1 here
                frame(2, {1: mask((1, 1))}),
            ]
        ]
    )
    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda checkpoint: predictor)
    cleared: list[str] = []
    original = sam3_engine._write_mask

    def recorded(path, value):
        if path.parent.parent.name == "instances" and not np.any(value):
            cleared.append(f"{path.parent.name}/{path.name}")
        original(path, value)

    monkeypatch.setattr(sam3_engine, "_write_mask", recorded)
    Sam3Engine(_settings(checkpoint)).propagate(
        video_path=video,
        prompts=[{"frame_index": 0, "target": "replace", "text": "cup"}],
        frame_count=3,
        output_dir=tmp_path / "masks",
        check_lease=lambda: None,
    )
    instances = tmp_path / "masks/instances"

    def stored(candidate, index):
        with Image.open(instances / candidate / f"{index:06d}.png") as image:
            return (np.asarray(image) > 0).tolist()

    assert stored("33-1", 0) == mask((0, 0), (0, 1)).tolist()
    assert stored("33-1", 1) == mask().tolist()
    assert stored("33-1", 2) == mask((1, 1)).tolist()
    assert stored("33-2", 0) == mask().tolist()
    assert stored("33-2", 1) == mask((1, 0), (1, 1)).tolist()
    assert stored("33-2", 2) == mask().tolist()
    # Clearing every known track first would write 8 empty masks here.
    assert cleared == ["33-2/000000.png", "33-1/000001.png", "33-2/000002.png"]
    replace = np.asarray(Image.open(tmp_path / "masks/replace/000001.png")) > 0
    assert replace.tolist() == mask((1, 0), (1, 1)).tolist()


class _Tensor:
    """Stands in for a torch tensor in the positional-encoding tests."""

    def __init__(self, value):
        self.value, self.shape, self.dtype, self.device = value, (1, 2), "bf16", "cuda:0"

    def clone(self):
        return _Tensor(self.value)


def _fake_torch(monkeypatch):
    checked: list[int] = []

    def is_tensor(value):
        checked.append(1)
        return isinstance(value, _Tensor)

    module = ModuleType("torch")
    module.is_tensor = is_tensor
    module.equal = lambda left, right: left.value == right.value
    monkeypatch.setitem(sys.modules, "torch", module)
    return checked


def _tracking_session(frames: int, *, other_value_at: int | None = None, frame_names=True):
    """A predictor whose stream adds each frame's tracker outputs (frame-wide
    and per object) the way the pinned tracker does."""
    output_dict = {"cond_frame_outputs": {0: {"image_pos_enc": _Tensor(7)}},
                   "non_cond_frame_outputs": {}}
    per_object = {"cond_frame_outputs": {0: {"image_pos_enc": _Tensor(7)}},
                  "non_cond_frame_outputs": {}}
    tracker_state = {"output_dict": output_dict, "output_dict_per_obj": {1: per_object}}

    def stream(request):
        for frame in range(1, frames):
            value = 8 if frame == other_value_at else 7
            output_dict["non_cond_frame_outputs"][frame] = {"image_pos_enc": _Tensor(value)}
            per_object["non_cond_frame_outputs"][frame] = {"image_pos_enc": _Tensor(value)}
            yield {"frame_index": frame} if frame_names else {}

    predictor = SimpleNamespace(
        _all_inference_states={"s": {"state": {"sam2_inference_states": [tracker_state],
                                               "num_frames": frames}}},
        handle_stream_request=stream,
        handle_request=lambda request: {"is_success": True},
    )
    outputs = [output_dict, per_object]
    return predictor, outputs


def _encodings(outputs):
    return [
        out["image_pos_enc"]
        for container in outputs
        for kind in ("cond_frame_outputs", "non_cond_frame_outputs")
        for out in container[kind].values()
    ]


def test_positional_encoding_is_shared_per_response_frame(monkeypatch):
    """Each response shares only its own frame's outputs (plus a full
    check every POS_ENC_SWEEP_RESPONSES responses), not every frame so far."""
    checked = _fake_torch(monkeypatch)
    frames = 400
    predictor, outputs = _tracking_session(frames, other_value_at=150)
    adapter = sam3_engine._MultiplexCompatibilityAdapter(predictor)
    stream = adapter.handle_stream_request(
        {"session_id": "s", "propagation_direction": "forward", "start_frame_index": 0}
    )
    for response in stream:
        frame = response["frame_index"]
        # Shared as soon as the response for that frame is out.
        assert outputs[0]["non_cond_frame_outputs"][frame]["image_pos_enc"] is (
            outputs[0]["cond_frame_outputs"][0]["image_pos_enc"]
        ) or frame == 150
    encodings = _encodings(outputs)
    shared = encodings[0]
    assert all(value is shared for value in encodings if value.value == 7)
    assert [value.value for value in encodings if value is not shared] == [8, 8]
    # Checking every frame at every response would take 160,398 checks here;
    # it is 2 per response plus a full check every 32 responses and at the end.
    assert len(checked) == 6616


def test_positional_encoding_without_frame_index_checks_every_frame(monkeypatch):
    _fake_torch(monkeypatch)
    predictor, outputs = _tracking_session(40, frame_names=False)
    adapter = sam3_engine._MultiplexCompatibilityAdapter(predictor)
    for _ in adapter.handle_stream_request(
        {"session_id": "s", "propagation_direction": "forward", "start_frame_index": 0}
    ):
        encodings = _encodings(outputs)
        assert all(value is encodings[0] for value in encodings)
    adapter.handle_request({"type": "close_session", "session_id": "s"})
    assert adapter.shared_image_pos_enc == {}


def test_checkpoint_verified_by_another_process_is_not_read_again(tmp_path, monkeypatch):
    """The digest store keeps a verified checkpoint digest for its exact
    file identity, so a new process (the robot detection child, a restarted
    worker) skips the full read; any change to the file reads it again."""
    import os

    checkpoint = tmp_path / "models/sam3.1.pt"
    checkpoint.parent.mkdir()
    checkpoint.write_bytes(b"licensed checkpoint")
    settings = _settings(checkpoint)
    settings.file_digest_cache = True
    settings.cache_root = tmp_path / "cache"
    monkeypatch.delenv("DATASETUI_SAM3_REUSE_PREDICTOR", raising=False)
    reads: list[str] = []
    original = os.open

    def counted(path, *args, **kwargs):
        if str(path) == str(checkpoint):
            reads.append(str(path))
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", counted)

    def verify(current=settings):
        sam3_engine._VERIFIED_CHECKPOINTS.clear()  # as in a new process
        return Sam3Engine(current)._verified_checkpoint(lambda: None)

    expected = settings.sam3_checkpoint_sha256
    assert verify() == (checkpoint, expected) and len(reads) == 1
    assert verify() == (checkpoint, expected) and len(reads) == 1
    # DATASETUI_FILE_DIGEST_CACHE=0: every process reads it.
    settings.file_digest_cache = False
    assert verify() == (checkpoint, expected) and len(reads) == 2
    settings.file_digest_cache = True
    # Rewritten (same bytes): a new identity is read again, then remembered.
    checkpoint.write_bytes(b"licensed checkpoint")
    assert verify() == (checkpoint, expected) and len(reads) == 3
    assert verify() == (checkpoint, expected) and len(reads) == 3
    # A different expected digest does not match the record: read and refused.
    wrong = _settings(checkpoint, expected_sha="0" * 64)
    wrong.file_digest_cache, wrong.cache_root = True, settings.cache_root
    with pytest.raises(Sam3UnavailableError, match="SHA-256"):
        verify(wrong)
    assert len(reads) == 4
