import av
import pytest

from datasetui.segmentation.catalog import selected_scope
from datasetui.segmentation.sample import SampleSpec, create_sample, frame_guidance
from datasetui.segmentation.preview import verified_preview
from test_segmentation import _registered, DeterministicEngine


def test_sample_rebases_one_frame_and_rejects_full_preview(tmp_path, monkeypatch):
    settings, database, _, dataset = _registered(tmp_path)
    scope = selected_scope(
        database, settings, dataset["id"], 0, "observation.images.top"
    )
    spec = {
        "dataset_id": dataset["id"],
        "frame_token": scope["frame_token"],
        "episode_index": 0,
        "video_key": "observation.images.top",
        "frame_index": 2,
        "prompts": [
            {"frame_index": 0, "target": "protect", "text": "plug", "object_id": 1},
            {
                "frame_index": 2,
                "target": "protect",
                "object_id": 1,
                "points": [{"x": 0.5, "y": 0.5, "label": 1}],
            },
        ],
    }
    rebased = frame_guidance(SampleSpec.model_validate(spec))
    assert len(rebased.prompts) == 1
    assert rebased.prompts[0].frame_index == 0
    assert rebased.prompts[0].text == "plug"
    assert len(rebased.prompts[0].points) == 1

    class OneFrameEngine(DeterministicEngine):
        def propagate(self, **kwargs):
            assert kwargs["frame_count"] == 1
            with av.open(str(kwargs["video_path"])) as video:
                assert len(list(video.decode(video=0))) == 1
            return super().propagate(**kwargs)

    monkeypatch.setattr(database, "assert_job_lease", lambda *a, **k: None)
    monkeypatch.setattr(database, "update_job_progress", lambda *a, **k: None)
    import uuid

    job_id = str(uuid.uuid4())
    result = create_sample(
        database,
        settings,
        job_id=job_id,
        worker_id="test",
        spec=spec,
        engine=OneFrameEngine(),
    )
    assert result["frame_count"] == 1
    assert result["source_frame_index"] == 2
    assert set(result["artifacts"]) == {"original.png", "mask.png", "composite.png"}
    monkeypatch.setattr(
        database,
        "get_job",
        lambda _: {"kind": "segmentation.sample", "status": "succeeded"},
    )
    with pytest.raises(ValueError, match="미리보기"):
        verified_preview(database, settings, job_id)


def test_sample_never_reuses_other_frame_spatial_hints(tmp_path):
    settings, database, _, dataset = _registered(tmp_path)
    scope = selected_scope(
        database, settings, dataset["id"], 0, "observation.images.top"
    )
    parsed = SampleSpec.model_validate(
        {
            "dataset_id": dataset["id"],
            "frame_token": scope["frame_token"],
            "episode_index": 0,
            "video_key": "observation.images.top",
            "frame_index": 2,
            "prompts": [
                {
                    "frame_index": 0,
                    "target": "protect",
                    "text": "plug",
                    "points": [{"x": 0.5, "y": 0.5, "label": 1}],
                }
            ],
        }
    )
    assert not frame_guidance(parsed).prompts[0].points


def test_sample_leaves_out_objects_chosen_on_another_frame(tmp_path, monkeypatch):
    import uuid

    import datasetui.segmentation.candidates as candidates

    settings, database, _, dataset = _registered(tmp_path)
    scope = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    checked = []
    monkeypatch.setattr(
        candidates, "validate_candidate_references", lambda d, s, spec, p: checked.append(spec)
    )
    monkeypatch.setattr(database, "get_job", lambda _: {"profile_id": "p"})
    monkeypatch.setattr(database, "assert_job_lease", lambda *a, **k: None)
    monkeypatch.setattr(database, "update_job_progress", lambda *a, **k: None)
    seen = []

    class OneFrame(DeterministicEngine):
        def propagate(self, **kwargs):
            seen.append(kwargs)
            return super().propagate(**kwargs)

    spec = {
        "dataset_id": dataset["id"],
        "frame_token": scope["frame_token"],
        "episode_index": 0,
        "video_key": "observation.images.top",
        "frame_index": 3,
        "prompts": [
            {
                "object_id": 1,
                "frame_index": 0,
                "target": "protect",
                "text": "board",
                "confidence_threshold": 0.5,
                "selected_candidates": [{"sample_id": str(uuid.uuid4()), "candidate_id": "1-3"}],
            },
            {"object_id": 1, "frame_index": 3, "target": "protect",
             "points": [{"x": 0.2, "y": 0.2, "label": 1}]},
            {"object_id": 2, "frame_index": 3, "target": "protect",
             "points": [{"x": 0.5, "y": 0.5, "label": 1}]},
        ],
    }
    result = create_sample(
        database, settings, job_id=str(uuid.uuid4()), worker_id="test", spec=spec,
        engine=OneFrame(),
    )
    assert result["omitted_objects"] == [1]
    assert "tracked_clip" not in result
    [call] = seen
    assert call["frame_count"] == 1
    assert {p["object_id"] for p in call["prompts"]} == {2}
    assert checked == []  # no candidate of another frame is re-identified

    # Only objects chosen elsewhere: the reason is named.
    spec["prompts"] = spec["prompts"][:1]
    with pytest.raises(Exception, match="객체 1는 다른 프레임"):
        create_sample(
            database, settings, job_id=str(uuid.uuid4()), worker_id="test", spec=spec,
            engine=OneFrame(),
        )


def test_sample_reuses_object_masks_when_only_the_output_changes(tmp_path, monkeypatch):
    """The same frame and object prompts reuse the SAM masks of an earlier
    sample; background, margin and render changes only recompose. The result
    equals running SAM again, and a changed prompt runs SAM again."""
    import hashlib
    import uuid
    from dataclasses import replace

    import numpy as np

    import datasetui.segmentation.engine as sam3_engine

    settings, database, _, dataset = _registered(tmp_path)
    checkpoint = tmp_path / "sam3.1.pt"
    checkpoint.write_bytes(b"test checkpoint")
    settings = replace(
        settings,
        sam3_checkpoint=checkpoint,
        sam3_checkpoint_sha256=hashlib.sha256(b"test checkpoint").hexdigest(),
    )
    scope = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    sessions: list[dict] = []

    class Predictor:
        def handle_request(self, request):
            if request["type"] == "start_session":
                sessions.append(request)
                return {"session_id": f"session-{len(sessions)}"}
            if request["type"] == "add_prompt":
                return {"frame_index": 0, "outputs": {"out_obj_ids": np.asarray([1])}}
            return {"is_success": True}

        def handle_stream_request(self, request):
            mask = np.zeros((16, 16), dtype=bool)
            mask[4:12, 2:10] = True
            yield {
                "frame_index": 0,
                "outputs": {"out_obj_ids": np.asarray([1]), "out_binary_masks": mask[None]},
            }

        def shutdown(self):
            pass

    monkeypatch.setattr(sam3_engine, "_build_predictor", lambda checkpoint: Predictor())
    monkeypatch.setattr(database, "assert_job_lease", lambda *a, **k: None)
    monkeypatch.setattr(database, "update_job_progress", lambda *a, **k: None)

    def sample(spec, current=settings):
        return create_sample(
            database, current, job_id=str(uuid.uuid4()), worker_id="test", spec=spec
        )

    spec = {
        "dataset_id": dataset["id"],
        "frame_token": scope["frame_token"],
        "episode_index": 0,
        "video_key": "observation.images.top",
        "frame_index": 2,
        "prompts": [{"object_id": 1, "frame_index": 2, "target": "protect", "text": "plug"}],
    }
    first = sample(spec)
    assert len(sessions) == 1
    assert first["model_provenance"]["object_cache"]["tracked"] == [1]

    recomposed = {**spec, "render_mode": "white", "edge_margin_px": 2}
    cached = sample(recomposed)
    assert len(sessions) == 1  # no SAM run
    assert cached["model_provenance"]["object_cache"]["reused"] == [1]
    assert cached["artifacts"]["composite.png"] != first["artifacts"]["composite.png"]

    uncached = sample(recomposed, replace(settings, segmentation_sample_cache=False))
    assert len(sessions) == 2
    assert uncached["artifacts"] == cached["artifacts"]
    assert uncached["candidates"] == cached["candidates"]

    changed = {**spec, "prompts": [{**spec["prompts"][0], "text": "cable"}]}
    sample(changed)
    assert len(sessions) == 3

    monkeypatch.setattr(sam3_engine, "MIXED_HINT_POLICY", "changed-hint-policy")
    sample(spec)
    assert len(sessions) == 4  # another hint policy is another key
