"""A NAS export name that certainly holds other data is refused when
the delivery is requested, not after the preflight and a full hash."""

from __future__ import annotations

import shutil

from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_delivery import _registered

from datasetui.api import create_router
from datasetui.queueing import RecordingDispatcher


def _request(tmp_path):
    settings, database, dataset, profile, source = _registered(tmp_path)
    app = FastAPI()
    app.include_router(
        create_router(database, RecordingDispatcher(), settings=settings)
    )
    client = TestClient(app)
    url = f"/api/v1/datasets/{dataset['id']}/deliveries/nas"

    def post(name: str, key: str):
        return client.post(
            url,
            json={"profile_id": profile["id"], "output_name": name, "idempotency_key": key},
        )

    return settings, database, source, post


def test_other_data_under_the_name_is_refused_before_any_job(tmp_path):
    settings, database, source, post = _request(tmp_path)
    taken = settings.nas_root / "exports/taken"
    shutil.copytree(source, taken)
    (taken / "meta/extra.json").write_text("{}", encoding="utf-8")
    (settings.nas_root / "exports/a-file").write_text("x", encoding="utf-8")
    (settings.nas_root / "exports/a-link").symlink_to(source)

    for name in ("taken", "a-file", "a-link"):
        refused = post(name, f"key-{name}")
        assert refused.status_code == 409, name
        detail = refused.json()["detail"]
        assert detail["code"] == "output_name_exists"
        assert f"exports/{name}" in detail["message"]
    assert database.list_jobs() == []


def test_a_same_looking_export_and_a_free_name_are_left_to_the_job(tmp_path):
    settings, database, source, post = _request(tmp_path)
    # Same file names and sizes: the job hashes both and reuses a match.
    shutil.copytree(source, settings.nas_root / "exports/same")

    assert post("same", "same").status_code == 202
    assert post("free", "free").status_code == 202


def test_a_replay_answers_with_its_job_after_the_name_is_taken(tmp_path):
    settings, database, source, post = _request(tmp_path)
    accepted = post("later-taken", "replay")
    assert accepted.status_code == 202
    taken = settings.nas_root / "exports/later-taken"
    taken.mkdir()
    (taken / "other.txt").write_text("other", encoding="utf-8")

    replay = post("later-taken", "replay")
    assert replay.status_code == 200
    assert replay.json()["id"] == accepted.json()["id"]
