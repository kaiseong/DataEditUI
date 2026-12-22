"""Signal counts in summary polls, why a batch's source is stale, light
binds, reuse warnings before a batch, and template archive, restore and
unsaved-change checks."""

from __future__ import annotations

import json
from dataclasses import replace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from datasetui.database import RecipeRevisionMismatchError
from datasetui.segmentation import workflows as workflow
from datasetui.segmentation.errors import SOURCE_MISMATCH_MESSAGE, SourceContentChangedError
from datasetui.api.segmentation_workflows import create_segmentation_workflow_router
from datasetui.segmentation.workflow_contract import TemplateSave
from test_segmentation_workflows import (  # noqa: F401
    _approve_all,
    _batch,
    _finish,
    _no_file_reads,
    _template,
    context,
)

TOP = "observation.images.top"
SIDE = "observation.images.side"


def _client(context):
    settings, database, _, _, _, dispatcher = context
    app = FastAPI()
    app.include_router(create_segmentation_workflow_router(database, dispatcher, settings))
    return TestClient(app)


def _cameras(*, point_x=0.5, policy="text_by_default"):
    """A fixed top camera: object 1 by text, object 2 by a point only."""
    return [
        {
            "video_key": TOP,
            "camera_mode": "fixed",
            "reuse_policy": policy,
            "mode": "object_selection",
            "prompts": [
                {"object_id": 1, "frame_index": 0, "target": "protect", "text": "gripper"},
                {
                    "object_id": 2,
                    "frame_index": 0,
                    "target": "protect",
                    "points": [{"x": point_x, "y": 0.5, "label": 1}],
                },
            ],
        }
    ]


def _save(context, cameras):
    settings, database, _, dataset, profile, _ = context
    return workflow.save_template(
        database,
        settings,
        TemplateSave.model_validate(
            {
                "profile_id": profile["id"],
                "name": "Two objects",
                "dataset_id": dataset["id"],
                "fingerprint": dataset["fingerprint"],
                "cameras": cameras,
            }
        ),
    )


def test_summary_polls_count_review_signals(context):
    """The review list sorts and badges rows from a summary poll. A
    result from before the stored counts has its signal list counted."""
    _, database, _, _, profile, _ = context
    batch = _batch(context)
    first, second = batch["items"]
    signals = [
        {"frame_index": 3, "reason": "auto_selected", "candidate_id": "1-0"},
        {"frame_index": 9, "reason": "abrupt_area_change"},
        {"frame_index": 12, "reason": "abrupt_area_change"},
    ]
    # The shape a preview result had before it kept its counts.
    _finish(context, first["preview_id"], review_signals=signals, review_warnings=signals)
    _finish(context, second["preview_id"])
    summary = workflow.get_batch(database, batch["id"], profile["id"], detail="summary")
    results = {item["id"]: item["result"] for item in summary["items"]}
    assert results[first["id"]]["review_signal_counts"] == {
        "auto_selected": 1,
        "abrupt_area_change": 2,
    }
    # A result without signals counts none, rather than leaving them unknown.
    assert results[second["id"]]["review_signal_counts"] == {}
    # Preview results have no warning list: nothing claims to count one.
    assert all("warning_count" not in result for result in results.values())
    # The full detail keeps the signals themselves.
    full = workflow.get_batch(database, batch["id"], profile["id"])
    loaded = next(item for item in full["items"] if item["id"] == first["id"])
    assert len(loaded["result"]["review_signals"]) == 3


def test_summary_polls_read_the_counts_a_result_keeps(context):
    """A result that keeps its counts is not counted again per poll;
    its signal list (one per frame at worst) is not even read."""
    _, database, _, _, profile, _ = context
    batch = _batch(context)
    first, _ = batch["items"]
    from datasetui.segmentation.preview import review_signal_counts

    signals = [{"frame_index": index, "reason": "empty_mask"} for index in range(900)]
    signals.append({"frame_index": 4, "reason": "reentry"})
    assert review_signal_counts(signals) == {"empty_mask": 900, "reentry": 1}
    assert review_signal_counts(None) == {}
    # Counts that disagree with the list show which one the summary reads.
    _finish(
        context,
        first["preview_id"],
        review_signals=signals,
        review_signal_counts={"empty_mask": 2},
    )
    summary = workflow.get_batch(database, batch["id"], profile["id"], detail="summary")
    counted = next(item for item in summary["items"] if item["id"] == first["id"])
    assert counted["result"]["review_signal_counts"] == {"empty_mask": 2}


def test_stale_batches_say_why(context):
    """A missing or unready source comes back by itself; changed content does not."""
    _, database, _, dataset, profile, _ = context
    batch = _batch(context)

    def reason():
        loaded = workflow.get_batch(database, batch["id"], profile["id"], detail="summary")
        assert loaded["source_stale"] is (loaded["source_stale_reason"] is not None)
        return loaded["source_stale_reason"]

    assert reason() is None
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET missing_since=? WHERE id=?",
            ("2026-11-14T00:00:00+00:00", dataset["id"]),
        )
    assert reason() == "unavailable"
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET missing_since=NULL, readiness='incomplete' WHERE id=?",
            (dataset["id"],),
        )
    assert reason() == "not_ready"
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET readiness='ready', fingerprint=? WHERE id=?",
            ("e" * 64, dataset["id"]),
        )
    assert reason() == "changed"


def test_source_mismatch_is_explained_instead_of_the_dataset_id(context):
    """A request against a changed source answers in words."""
    _, database, _, dataset, profile, _ = context
    batch = _batch(context)
    item = batch["items"][0]
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET fingerprint=? WHERE id=?", ("e" * 64, dataset["id"])
        )
    response = _client(context).post(
        f"/api/v1/segmentation/batches/{batch['id']}/items/{item['id']}/preview",
        json={"profile_id": profile["id"], "preview_id": item["preview_id"]},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == SOURCE_MISMATCH_MESSAGE
    assert dataset["id"] not in response.json()["detail"]


def test_preview_requests_explain_an_unavailable_source(tmp_path, database, monkeypatch):
    """A new preview (sharing an object, rerunning) says it in words too."""
    from dataclasses import replace
    from uuid import uuid4

    from datasetui.database import RecipeRevisionMismatchError
    from datasetui.queueing import RecordingDispatcher
    from datasetui.api.segmentation import create_segmentation_router
    from test_segmentation_api import _spec
    from test_transforms import _settings

    def unavailable(_database, dataset_id):
        raise RecipeRevisionMismatchError(dataset_id)

    monkeypatch.setattr("datasetui.segmentation.source.require_ready", unavailable)
    checkpoint = tmp_path / "test-model.pt"
    checkpoint.write_bytes(b"test only")
    settings = replace(
        _settings(tmp_path), sam3_checkpoint=checkpoint, sam3_checkpoint_sha256="b" * 64
    )
    app = FastAPI()
    app.include_router(create_segmentation_router(database, RecordingDispatcher(), settings))
    profile = database.create_profile("Preview author")
    dataset_id = str(uuid4())
    response = TestClient(app).post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile["id"], "idempotency_key": "k", "spec": _spec(dataset_id)},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == SOURCE_MISMATCH_MESSAGE
    assert dataset_id not in response.json()["detail"]


def test_binding_can_answer_with_the_summary(context, monkeypatch):
    """Sharing an object binds many previews; each answer stays small."""
    _, _, _, _, profile, _ = context
    batch = _batch(context)
    item = batch["items"][0]
    url = f"/api/v1/segmentation/batches/{batch['id']}/items/{item['id']}/preview"
    body = {"profile_id": profile["id"], "preview_id": item["preview_id"]}
    client = _client(context)
    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        summary = client.post(f"{url}?detail=summary", json=body)
    assert summary.status_code == 200, summary.text
    assert summary.json()["detail"] == "summary"
    assert all("spec" not in entry for entry in summary.json()["items"])
    full = client.post(url, json=body)
    assert full.json()["detail"] == "full"
    assert all("spec" in entry for entry in full.json()["items"])


def test_reuse_warnings_are_shown_before_the_batch(context):
    """The same warnings the batch would carry, read without creating it."""
    _, _, _, _, profile, _ = context
    template = _save(context, _cameras())
    url = f"/api/v1/segmentation/templates/{template['id']}/reuse-warnings"
    client = _client(context)
    redetected = client.get(
        url, params={"profile_id": profile["id"], "video_keys": [TOP]}
    )
    assert redetected.status_code == 200, redetected.text
    [warning] = redetected.json()["warnings"]
    assert warning.startswith(f"{TOP}: 객체 2는")
    # Same setup confirmed: points and boxes are reused, nothing is lost.
    confirmed = client.get(
        url,
        params={
            "profile_id": profile["id"],
            "video_keys": [TOP],
            "same_camera_setup_confirmed": "true",
        },
    )
    assert confirmed.json()["warnings"] == []
    # A camera that is not selected is not reported.
    assert client.get(
        url, params={"profile_id": profile["id"], "video_keys": [SIDE]}
    ).json()["warnings"] == []
    # Another profile's template is not found.
    other = context[1].create_profile("Other")
    assert client.get(url, params={"profile_id": other["id"]}).status_code == 404


def test_archived_templates_can_be_listed_and_restored(context):
    """"보관" hides a template without deleting it; "되살리기" lists it again."""
    _, database, _, _, profile, _ = context
    template = _template(context)
    batch = _batch(context)
    client = _client(context)
    listed = lambda **query: [  # noqa: E731
        entry["id"]
        for entry in client.get(
            "/api/v1/segmentation/templates",
            params={"profile_id": profile["id"], **query},
        ).json()["templates"]
    ]
    archived = client.post(
        f"/api/v1/segmentation/templates/{template['id']}/archive",
        json={"profile_id": profile["id"]},
    )
    assert archived.status_code == 200
    assert template["id"] not in listed()
    assert listed(archived="true") == [template["id"]]
    # The batch keeps its own snapshot of the template.
    loaded = workflow.get_batch(database, batch["id"], profile["id"])
    assert loaded["template_snapshot"]["name"] == "Work area"
    restore = f"/api/v1/segmentation/templates/{template['id']}/restore"
    other = database.create_profile("Other")
    assert client.post(restore, json={"profile_id": other["id"]}).status_code == 404
    restored = client.post(restore, json={"profile_id": profile["id"]})
    assert restored.status_code == 200, restored.text
    assert restored.json()["archived_at"] is None
    assert restored.json()["cameras"] == template["cameras"]
    assert template["id"] in listed()
    assert listed(archived="true") == []
    # Only an archived template can be restored.
    assert client.post(restore, json={"profile_id": profile["id"]}).status_code == 404


def test_template_compare_reports_unsaved_camera_changes(context, monkeypatch):
    """Step 2 warns when step 1 would save something else."""
    _, _, _, dataset, profile, _ = context
    template = _save(context, _cameras())
    url = f"/api/v1/segmentation/templates/{template['id']}/compare"
    client = _client(context)

    def compare(cameras, **overrides):
        body = {
            "profile_id": profile["id"],
            "name": "Two objects",
            "dataset_id": dataset["id"],
            "fingerprint": dataset["fingerprint"],
            "cameras": cameras,
            **overrides,
        }
        response = client.post(url, json=body)
        assert response.status_code == 200, response.text
        return response.json()["matches"]

    with monkeypatch.context() as patch:
        _no_file_reads(patch)
        assert compare(_cameras()) is True
        # The name and the reuse policy do not change how the batch runs.
        assert compare(_cameras(policy="legacy"), name="Renamed") is True
        assert compare(_cameras(point_x=0.25)) is False
        assert compare([*_cameras(), {**_cameras()[0], "video_key": SIDE}]) is False
    other = context[1].create_profile("Other")
    assert (
        client.post(
            url,
            json={
                "profile_id": other["id"],
                "name": "Two objects",
                "dataset_id": dataset["id"],
                "cameras": _cameras(),
            },
        ).status_code
        == 404
    )


TOP_VIDEO = "videos/chunk-000/observation.images.top/episode_000000.mp4"
EPISODE_DATA = "data/chunk-000/episode_000000.parquet"


def _check(context, fingerprint):
    """What a job does before it reads the source: hash it against a version."""
    from datasetui.segmentation.source import load_source

    settings, database, _, dataset, _, _ = context
    return load_source(database, settings, dataset["id"], fingerprint)


def test_a_job_that_finds_changed_files_tells_the_batch_which(context, monkeypatch):
    """Video or parquet files changed while the registry (meta/info.json)
    did not. The job that hashes the source records it; the batch shows when,
    which files and which of its videos read them, without reading a file."""

    _, database, root, _, profile, _ = context
    batch = _batch(context)  # made on a version whose files were kept
    top, side = (
        next(item for item in batch["items"] if item["video_key"] == key)
        for key in (TOP, SIDE)
    )
    assert batch["source_change"] is None

    def change():
        with monkeypatch.context() as patch:
            _no_file_reads(patch)
            loaded = workflow.get_batch(
                database, batch["id"], profile["id"], detail="summary"
            )
        # The registry is unchanged: the batch is not locked, only told.
        assert loaded["source_stale"] is False
        return loaded["source_change"]

    video = root / TOP_VIDEO
    original = video.read_bytes()
    video.write_bytes(original + b"\0")
    with pytest.raises(SourceContentChangedError) as failure:
        _check(context, batch["fingerprint"])
    # Still the error every caller already handles.
    assert isinstance(failure.value, RecipeRevisionMismatchError)
    found = change()
    assert found["files_recorded"] is True
    assert (found["changed"], found["changed_count"]) == ([TOP_VIDEO], 1)
    assert (found["added"], found["removed"]) == ([], [])
    assert found["affected_item_ids"] == [top["id"]]
    detected_at = found["detected_at"]
    # The same finding again keeps the time it was first made.
    with pytest.raises(SourceContentChangedError):
        _check(context, batch["fingerprint"])
    assert change()["detected_at"] == detected_at
    # The files put back verify as the version again: the change is resolved.
    video.write_bytes(original)
    _check(context, batch["fingerprint"])
    assert change() is None
    # The episode's parquet file is read for every camera of the episode.
    data = root / EPISODE_DATA
    data.write_bytes(data.read_bytes() + b"\0")
    with pytest.raises(SourceContentChangedError):
        _check(context, batch["fingerprint"])
    found = change()
    assert found["changed"] == [EPISODE_DATA]
    assert sorted(found["affected_item_ids"]) == sorted([top["id"], side["id"]])


def test_an_export_that_stops_on_changed_content_leaves_the_record(context):
    """The export job hashes the source first; a file added beside the
    episodes stops it as a content change that reads no episode input."""
    from datasetui.tasks import _public_failure

    settings, database, root, _, profile, _ = context
    batch = _approve_all(context, _batch(context))
    (root / "notes.txt").write_text("added after the batch")
    with pytest.raises(SourceContentChangedError) as failure:
        workflow.verify_batch_approvals(
            database, settings, batch["id"], profile["id"]
        )
    assert _public_failure(failure.value)[0] == "source_content_changed"
    loaded = workflow.get_batch(database, batch["id"], profile["id"])
    found = loaded["source_change"]
    assert (found["added"], found["added_count"]) == (["notes.txt"], 1)
    assert found["changed"] == [] and found["affected_item_ids"] == []
    # Not locked: the files may be put back, and the export checks again.
    assert loaded["ready_to_export"] is True


def test_a_change_of_a_version_whose_files_were_not_kept_is_still_shown(context):
    """Batches made before the file records still learn that their
    source changed, without a file list."""

    _, database, root, _, profile, _ = context
    batch = _batch(context)
    with database.connect() as connection:  # a batch without file records
        connection.execute("DELETE FROM segmentation_source_files")
    (root / TOP_VIDEO).write_bytes(b"replaced")
    with pytest.raises(SourceContentChangedError):
        _check(context, batch["fingerprint"])
    found = workflow.get_batch(database, batch["id"], profile["id"])["source_change"]
    assert set(found) == {"detected_at", "files_recorded"}
    assert found["files_recorded"] is False


def test_only_hashed_differences_are_content_changes(context, monkeypatch):
    """A missing, unready or unreadable source keeps its old code and
    records no change; the version's files are recorded once."""
    from datasetui.tasks import _public_failure

    _, database, _, dataset, profile, _ = context
    batch = _batch(context)
    assert _public_failure(RecipeRevisionMismatchError(dataset["id"]))[0] == (
        "source_revision_changed"
    )
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET missing_since=? WHERE id=?",
            ("2026-11-15T00:00:00+00:00", dataset["id"]),
        )
    with pytest.raises(RecipeRevisionMismatchError) as missing:
        _check(context, batch["fingerprint"])
    assert not isinstance(missing.value, SourceContentChangedError)
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET missing_since=NULL WHERE id=?", (dataset["id"],)
        )
    from datasetui.content_integrity import ContentIntegrityError

    def unreadable(*_args, **_kwargs):
        raise ContentIntegrityError("dataset tree could not be read completely")

    with monkeypatch.context() as patch:
        patch.setattr("datasetui.segmentation.source.dataset_content_manifest", unreadable)
        with pytest.raises(RecipeRevisionMismatchError) as failure:
            _check(context, batch["fingerprint"])
    assert not isinstance(failure.value, SourceContentChangedError)
    loaded = workflow.get_batch(database, batch["id"], profile["id"])
    assert loaded["source_change"] is None
    with database.connect() as connection:
        rows = connection.execute(
            "SELECT dataset_id, fingerprint, recorded_at FROM segmentation_source_files"
        ).fetchall()
    assert [(row["dataset_id"], row["fingerprint"]) for row in rows] == [
        (dataset["id"], batch["fingerprint"])
    ]
    recorded_at = rows[0]["recorded_at"]
    _check(context, batch["fingerprint"])
    with database.connect() as connection:
        again = connection.execute(
            "SELECT recorded_at FROM segmentation_source_files"
        ).fetchall()
    assert [row["recorded_at"] for row in again] == [recorded_at]


def test_a_record_that_cannot_be_written_never_decides_the_check(context, monkeypatch):
    """The records are kept beside the check; a database error while
    keeping them is logged and the check still answers."""
    import sqlite3

    from datasetui.segmentation import source_changes

    _, database, root, _, profile, _ = context
    batch = _batch(context)

    class Broken(type(database)):
        def connect(self):
            raise sqlite3.OperationalError("database is locked")

    real = source_changes.record_verified
    with monkeypatch.context() as patch:
        patch.setattr(
            source_changes,
            "record_verified",
            lambda _database, *args, **kwargs: real(Broken(database.path), *args, **kwargs),
        )
        _check(context, batch["fingerprint"])  # still verifies
    real_mismatch = source_changes.record_mismatch
    (root / TOP_VIDEO).write_bytes(b"replaced")
    with monkeypatch.context() as patch:
        patch.setattr(
            source_changes,
            "record_mismatch",
            lambda _database, *args: real_mismatch(Broken(database.path), *args),
        )
        with pytest.raises(SourceContentChangedError):
            _check(context, batch["fingerprint"])
    assert workflow.get_batch(database, batch["id"], profile["id"])["source_change"] is None


def test_changed_files_are_matched_to_the_episodes_that_read_them(tmp_path):
    """A v2.1 episode file belongs to one episode; a v3.0 shard is
    read by every episode it holds. Files beside the episodes match none."""
    from datasetui.content_integrity import dataset_content_manifest
    from datasetui.segmentation.source import _read_source
    from datasetui.segmentation.source_changes import describe_change
    from test_trim_source_codec import _source

    front, left = "observation.images.front", "observation.images.left"

    def digests(root):
        files = dataset_content_manifest(root, include_files=True)["files"]
        return {path: digest for path, (_, digest) in files.items()}

    for version, video, inputs in (
        (
            "v2.1",
            f"videos/chunk-000/{left}/episode_000001.mp4",
            {"1": [left]},
        ),
        (
            "v3.0",
            f"videos/{left}/chunk-000/file-000.mp4",
            {"0": [left], "1": [left]},
        ),
    ):
        root = tmp_path / version
        _source(root, version)
        recorded = digests(root)
        (root / video).write_bytes((root / video).read_bytes() + b"\0")
        (root / "meta/notes.txt").write_text("beside the episodes")
        change = describe_change(recorded, digests(root), lambda: _read_source(root))
        assert change["changed"] == [video] and change["added"] == ["meta/notes.txt"]
        assert (change["inputs"], change["episode_count"]) == (inputs, 2)
        # The parquet file holding the rows counts for every camera.
        data = sorted(
            path for path in recorded if path.startswith("data/")
        )[-1]
        (root / data).write_bytes((root / data).read_bytes() + b"\0")
        change = describe_change(recorded, digests(root), lambda: _read_source(root))
        episodes = {"1"} if version == "v2.1" else {"0", "1"}
        assert {
            episode for episode, read in change["inputs"].items() if "data" in read
        } == episodes
        assert all(front not in read for read in change["inputs"].values())
    # A source that cannot be read is still recorded, without episodes.
    def unreadable():
        raise ValueError("meta/info.json is not an object")

    change = describe_change({"a": "1"}, {"a": "2"}, unreadable)
    assert (change["changed"], change["inputs"], change["episode_count"]) == (
        ["a"],
        None,
        None,
    )


def test_file_lists_are_not_kept_when_turned_off(context, monkeypatch):
    """DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS=0: a version that verifies
    keeps no file list; a later change of it is still recorded, without files."""
    from datasetui.config import Settings
    from datasetui.segmentation.source import load_source

    monkeypatch.delenv("DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS", raising=False)
    assert Settings.from_env().segmentation_source_file_records is True
    monkeypatch.setenv("DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS", "0")
    assert Settings.from_env().segmentation_source_file_records is False
    settings, database, root, dataset, _, _ = context
    off = replace(settings, segmentation_source_file_records=False)
    (root / TOP_VIDEO).write_bytes(b"version two")
    version = load_source(database, off, dataset["id"])[1].segmentation_fingerprint
    (root / TOP_VIDEO).write_bytes(b"version three")
    with pytest.raises(SourceContentChangedError):
        load_source(database, off, dataset["id"], version)
    with database.connect() as connection:
        kept = connection.execute(
            "SELECT COUNT(*) FROM segmentation_source_files WHERE fingerprint=?",
            (version,),
        ).fetchone()[0]
        found = connection.execute(
            "SELECT changes_json FROM segmentation_source_changes WHERE fingerprint=?",
            (version,),
        ).fetchone()
    assert kept == 0
    assert json.loads(found["changes_json"]) == {"files_recorded": False}
