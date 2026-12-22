import pytest

from datasetui.segmentation.catalog import dataset_catalog, selected_scope
from datasetui.segmentation.frames import read_snapshot_frame
from test_segmentation import _registered


def test_catalog_does_not_load_source_or_video(tmp_path, monkeypatch):
    settings, database, _, dataset = _registered(tmp_path)
    monkeypatch.setattr(
        "datasetui.segmentation.source.load_source", lambda *a, **k: pytest.fail("full source")
    )
    monkeypatch.setattr(
        "datasetui.segmentation.frames.verified_file_sha256",
        lambda *a: pytest.fail("video hash"),
    )
    result = dataset_catalog(database, settings, dataset["id"])
    assert result["total_episodes"] == 1
    assert result["video_keys"] == ["observation.images.top", "observation.images.side"]
    assert "fingerprint" not in result
    assert len(result["metadata_revision"]) == 64


def test_selected_scope_reads_only_selected_video(tmp_path, monkeypatch):
    settings, database, _, dataset = _registered(tmp_path)
    monkeypatch.setattr(
        "datasetui.segmentation.source.load_source", lambda *a, **k: pytest.fail("full source")
    )
    result = selected_scope(
        database, settings, dataset["id"], 0, "observation.images.top"
    )
    assert result["length"] == 4
    assert "fingerprint" not in result
    assert read_snapshot_frame(
        database,
        settings,
        dataset["id"],
        result["frame_token"],
        0,
        "observation.images.top",
        1,
    )
    with pytest.raises(ValueError):
        read_snapshot_frame(
            database,
            settings,
            dataset["id"],
            result["frame_token"],
            1,
            "observation.images.top",
            0,
        )


def test_catalog_rejects_unknown_selection(tmp_path):
    settings, database, _, dataset = _registered(tmp_path)
    with pytest.raises(ValueError):
        selected_scope(database, settings, dataset["id"], 9, "observation.images.top")
    with pytest.raises(ValueError):
        selected_scope(database, settings, dataset["id"], 0, "../bad")


def test_snapshot_rejects_metadata_mutation(tmp_path):
    import json
    from datasetui.database import RecipeRevisionMismatchError

    settings, database, root, dataset = _registered(tmp_path)
    result = selected_scope(
        database, settings, dataset["id"], 0, "observation.images.top"
    )
    path = root / "meta/episodes.jsonl"
    row = json.loads(path.read_text().splitlines()[0])
    row["length"] = 3
    path.write_text(json.dumps(row) + "\n")
    with pytest.raises(RecipeRevisionMismatchError):
        read_snapshot_frame(
            database,
            settings,
            dataset["id"],
            result["frame_token"],
            0,
            "observation.images.top",
            0,
        )


def test_unselected_camera_is_not_opened(tmp_path, monkeypatch):
    settings, database, root, dataset = _registered(tmp_path)
    import datasetui.segmentation.catalog as catalog

    original = catalog.verified_file_sha256
    opened = []

    def hashed(path):
        opened.append(str(path))
        assert "observation.images.side" not in str(path)
        assert "/data/" not in str(path.relative_to(root))
        return original(path)

    monkeypatch.setattr(catalog, "verified_file_sha256", hashed)
    selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    assert any(path.endswith(".mp4") for path in opened)


def test_same_selection_reuses_its_snapshot_and_keeps_old_rows(tmp_path):
    """Choosing the same episode and camera again reuses the stored
    token; a changed file gets a new one and the old row stays."""
    import json

    from datasetui.database import RecipeRevisionMismatchError

    settings, database, root, dataset = _registered(tmp_path)

    def rows():
        with database.connect() as connection:
            return connection.execute(
                "SELECT token FROM segmentation_frame_snapshots ORDER BY created_at"
            ).fetchall()

    first = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    again = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    other = selected_scope(database, settings, dataset["id"], 0, "observation.images.side")
    assert again["frame_token"] == first["frame_token"] != other["frame_token"]
    assert len(rows()) == 2

    path = root / "meta/episodes.jsonl"
    row = json.loads(path.read_text().splitlines()[0])
    path.write_text(json.dumps({**row, "tasks": ["changed"]}) + "\n")
    changed = selected_scope(database, settings, dataset["id"], 0, "observation.images.top")
    assert changed["frame_token"] != first["frame_token"]
    assert [row["token"] for row in rows()][:2] == [
        first["frame_token"],
        other["frame_token"],
    ]
    # The old token keeps failing closed for the changed metadata.
    with pytest.raises(RecipeRevisionMismatchError):
        read_snapshot_frame(
            database, settings, dataset["id"], first["frame_token"], 0,
            "observation.images.top", 0,
        )
    assert read_snapshot_frame(
        database, settings, dataset["id"], changed["frame_token"], 0,
        "observation.images.top", 0,
    )


def test_editor_frames_may_be_cached_by_their_token(tmp_path):
    """A frame token pins the verified video, so the editor's frame
    address may be kept by the browser; 0 restores no-store."""
    from dataclasses import replace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from datasetui.queueing import RecordingDispatcher
    from datasetui.api.segmentation import create_segmentation_router

    settings, database, _, dataset = _registered(tmp_path)

    def client_for(current):
        app = FastAPI()
        app.include_router(
            create_segmentation_router(database, RecordingDispatcher(), current)
        )
        return TestClient(app)

    client = client_for(settings)
    base = f"/api/v1/segmentation/datasets/{dataset['id']}"
    selection = client.get(
        f"{base}/selection",
        params={"episode_index": 0, "video_key": "observation.images.top"},
    ).json()
    params = {
        "frame_token": selection["frame_token"],
        "episode_index": 0,
        "video_key": "observation.images.top",
        "frame_index": 1,
    }
    response = client.get(f"{base}/frame", params=params)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, max-age=86400, immutable"
    # A frame outside the episode is refused and never marked cacheable.
    refused = client.get(f"{base}/frame", params={**params, "frame_index": 99})
    assert refused.status_code == 409
    assert "max-age" not in refused.headers.get("cache-control", "")

    off = client_for(replace(settings, segmentation_frame_cache_seconds=0))
    response = off.get(f"{base}/frame", params=params)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
