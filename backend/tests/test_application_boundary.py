from __future__ import annotations

from fastapi.testclient import TestClient

from datasetui.application import create_application
from datasetui.database import Database
from datasetui.queueing import RecordingDispatcher


def test_other_origins_do_not_reach_workbench(
    database: Database, dispatcher: RecordingDispatcher
) -> None:
    app = create_application(
        database=database,
        dispatcher=dispatcher,
        allowed_origins=("https://localhost",),
    )
    client = TestClient(app)

    response = client.options(
        "/api/v1/profiles",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert response.status_code in {400, 403}
    assert "access-control-allow-origin" not in response.headers

    mutation = client.post(
        "/api/v1/profiles",
        headers={"Origin": "https://evil.example"},
        json={"name": "Blocked"},
    )
    assert mutation.status_code == 403
    assert database.list_profiles() == []


def test_configured_datasetui_origin_is_allowed(
    database: Database, dispatcher: RecordingDispatcher
) -> None:
    app = create_application(
        database=database,
        dispatcher=dispatcher,
        allowed_origins=("https://localhost",),
    )
    response = TestClient(app).post(
        "/api/v1/profiles",
        headers={"Origin": "https://localhost"},
        json={"name": "Researcher"},
    )
    assert response.status_code == 201
    assert response.headers["access-control-allow-origin"] == "https://localhost"


def test_under_api_only_health_and_v1_are_served(
    database: Database, dispatcher: RecordingDispatcher
) -> None:
    client = TestClient(
        create_application(
            database=database,
            dispatcher=dispatcher,
            allowed_origins=("https://localhost",),
        )
    )
    # The container healthcheck and the proxy read this address.
    health = client.get("/api/health")
    assert health.status_code == 200 and health.json()["ok"] is True
    # Under /api, only /api/v1 is served besides it.
    assert client.get("/api/datasets").status_code == 404
    assert client.post("/api/jobs", json={}).status_code == 404
