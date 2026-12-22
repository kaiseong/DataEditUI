import pytest

from test_curation_api import _profile, _register


@pytest.mark.parametrize("trim_enabled,relative_enabled,expected", [
    # A plain curation (Flag-excluded copy, Train/Eval split) still reads and
    # copies the whole source: no 900 s CPU default either.
    (True, False, 86400), (True, True, 86400), (False, False, 86400),
])
def test_trim_dispatch_timeout(client, database, monkeypatch, trim_enabled,
                               relative_enabled, expected):
    from datasetui.queueing import RecordingDispatcher
    seen = []
    original = RecordingDispatcher.enqueue

    def capture(self, **kwargs):
        seen.append(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(RecordingDispatcher, "enqueue", capture)
    dataset = _register(database)
    profile = _profile(client, "Trim timeout")
    recipe = client.post(f"/api/v1/datasets/{dataset['id']}/recipes", json={
        "profile_id": profile["id"], "name": "Trim", "selection_mode": "all",
        "trim_config": {"enabled": trim_enabled},
        "relative_action": {"enabled": relative_enabled,
                            "dimensions": ["joint_1"] if relative_enabled else []},
    })
    assert recipe.status_code == 201
    response = client.post(f"/api/v1/recipes/{recipe.json()['id']}/runs", json={
        "profile_id": profile["id"], "output_name": "trim-timeout",
        "idempotency_key": "trim-timeout",
    })
    assert response.status_code == 202
    assert seen[-1].get("job_timeout") == expected


def test_annotation_run_dispatch_uses_trim_timeout(client, database, monkeypatch):
    """Task-override runs may re-encode (v2 source / codec conversion); never cap them at 15 min."""
    from datasetui.queueing import RecordingDispatcher
    seen = []
    original = RecordingDispatcher.enqueue

    def capture(self, **kwargs):
        seen.append(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(RecordingDispatcher, "enqueue", capture)
    dataset = _register(database)
    profile = _profile(client, "Annotation timeout")
    recipe = client.post(f"/api/v1/datasets/{dataset['id']}/recipes", json={
        "profile_id": profile["id"], "name": "Annotations", "selection_mode": "all",
        "trim_config": {"enabled": False, "recompute_statistics": True},
        "include_annotations": True,
    })
    assert recipe.status_code == 201
    response = client.post(f"/api/v1/recipes/{recipe.json()['id']}/runs", json={
        "profile_id": profile["id"], "output_name": "annotation-timeout",
        "idempotency_key": "annotation-timeout",
    })
    assert response.status_code == 202
    assert seen[-1].get("job_timeout") == 86400


def test_trim_timeout_environment(monkeypatch):
    from datasetui.config import Settings
    monkeypatch.setenv("DATASETUI_TRIM_TIMEOUT_SECONDS", "7200")
    assert Settings.from_env().trim_timeout_seconds == 7200


def test_plain_curation_and_conversion_timeouts_follow_their_settings(
    client, database, monkeypatch
):
    from dataclasses import replace

    from datasetui.config import Settings
    from datasetui.delivery.workflow import dispatch_registered_job
    from datasetui.queueing import RecordingDispatcher

    monkeypatch.setenv("DATASETUI_CURATION_TIMEOUT_SECONDS", "7200")
    monkeypatch.setenv("DATASETUI_CONVERSION_TIMEOUT_SECONDS", "5400")
    configured = Settings.from_env()
    assert configured.curation_timeout_seconds == 7200
    assert configured.conversion_timeout_seconds == 5400
    seen = []

    class Capture(RecordingDispatcher):
        def enqueue(self, **kwargs):
            seen.append(kwargs)

    profile = database.create_profile("Conversion timeout")
    job, _ = database.create_job(
        kind="datasets.convert_v21",
        queue_name="converter-v21",
        profile_id=profile["id"],
        payload={},
        idempotency_key="conversion-timeout",
    )
    dispatch_registered_job(
        database, Capture(), replace(Settings.from_env(), conversion_timeout_seconds=5400), job
    )
    assert seen[-1]["job_timeout"] == 5400
