"""System health: queues, version and the maintenance notice."""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
import rq
from fastapi import FastAPI
from fastapi.testclient import TestClient

from datasetui import maintenance
from datasetui.api import create_router
from datasetui.config import Settings
from datasetui.queueing import QUEUES, RecordingDispatcher, RQDispatcher
from datasetui.resource_admission import STATUS_FILE, empty_status


def _client(database, dispatcher, settings) -> TestClient:
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    return TestClient(app)


def _healthy_pool(jobs_root) -> None:
    status = empty_status(enabled=True)
    status.update(
        healthy=True,
        decision="no_jobs",
        sampled_at=datetime.now(timezone.utc).isoformat(),
    )
    (jobs_root / STATUS_FILE).write_text(json.dumps(status))


def test_health_reports_version_workers_and_notice(database, tmp_path, monkeypatch):
    monkeypatch.setenv("DATASETUI_ADAPTIVE_ENABLED", "1")
    settings = replace(
        Settings.from_env(),
        jobs_root=tmp_path,
        release="1.4.0",
        commit="abc1234",
    )
    dispatcher = RecordingDispatcher(
        workers={"io": 2, "io-light": 1, "io-rerender": 1, "gpu": 1, "gpu-interactive": 1}
    )
    client = _client(database, dispatcher, settings)

    body = client.get("/api/v1/system/health").json()
    assert body["ok"] is True
    assert body["version"] == {
        "release": "1.4.0",
        "commit": "abc1234",
    }
    assert body["notice"] is None
    served = {row["queue"]: (row["workers"], row["served"]) for row in body["queues"]}
    # No pool snapshot: the CPU queue has nobody to run it.
    assert served == {
        "cpu": (0, False),
        "io": (2, True),
        "io-light": (1, True),
        "io-rerender": (1, True),
        "converter-v21": (0, False),
        "gpu": (1, True),
        "gpu-interactive": (1, True),
    }

    # The adaptive pool starts its RQ workers per job, so a fresh healthy
    # snapshot is what serves the CPU queue.
    _healthy_pool(tmp_path)
    maintenance.write_notice(tmp_path, minutes=5, message="곧 서버를 업데이트합니다.")
    body = client.get("/api/v1/system/health").json()
    assert {row["queue"]: row["served"] for row in body["queues"]}["cpu"] is True
    assert body["notice"]["message"] == "곧 서버를 업데이트합니다."

    dispatcher.available = False
    degraded = client.get("/api/v1/system/health")
    assert degraded.status_code == 503
    assert degraded.json()["queues"] == []
    # The notice still reaches the browser while the queue is down.
    assert degraded.json()["notice"]["message"] == "곧 서버를 업데이트합니다."


def test_queue_worker_failure_does_not_make_the_api_unhealthy(database, tmp_path):
    class Dispatcher(RecordingDispatcher):
        def queue_workers(self):
            raise RuntimeError("worker registry unavailable")

    settings = replace(Settings.from_env(), jobs_root=tmp_path)
    result = _client(database, Dispatcher(), settings).get("/api/v1/system/health")
    assert result.status_code == 200
    assert result.json()["ok"] is True
    assert result.json()["queues"] == []


def test_rq_dispatcher_counts_the_workers_of_every_queue(monkeypatch):
    seen: list[str] = []

    class Queue:
        def __init__(self, name, **kwargs):
            self.name = name

    def all_workers(queue=None, **kwargs):
        seen.append(queue.name)
        return ["worker"] * (2 if queue.name == "io" else 0)

    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: object())
    monkeypatch.setattr(rq, "Queue", Queue)
    monkeypatch.setattr(rq.Worker, "all", staticmethod(all_workers))
    rows = RQDispatcher("redis://unused", 900, 86400).queue_workers()

    assert seen == list(QUEUES)
    assert rows == [
        {"queue": name, "workers": 2 if name == "io" else 0} for name in QUEUES
    ]


def test_notice_expires_and_ignores_unreadable_files(tmp_path):
    now = datetime(2026, 11, 14, 9, 0, tzinfo=timezone.utc)
    maintenance.write_notice(tmp_path, minutes=10, now=now)
    notice = maintenance.read_notice(tmp_path, now=now + timedelta(minutes=9))
    assert notice is not None
    assert notice["message"] == maintenance.DEFAULT_MESSAGE
    assert maintenance.read_notice(tmp_path, now=now + timedelta(minutes=10)) is None

    (tmp_path / maintenance.NOTICE_FILE).write_text("{not json")
    assert maintenance.read_notice(tmp_path) is None
    (tmp_path / maintenance.NOTICE_FILE).write_text(
        json.dumps({"message": "x", "until": "2026-11-14T09:00:00"})  # no timezone
    )
    assert maintenance.read_notice(tmp_path, now=now) is None

    with pytest.raises(ValueError):
        maintenance.write_notice(tmp_path, minutes=0)
    with pytest.raises(ValueError):
        maintenance.write_notice(tmp_path, minutes=5, message="   ")


def test_notice_command_line_turns_the_notice_on_and_off(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("DATASETUI_JOBS_ROOT", str(tmp_path))
    maintenance.main(["on", "--minutes", "15", "--message", "점검 예정"])
    assert maintenance.read_notice(tmp_path)["message"] == "점검 예정"
    maintenance.main(["off"])
    assert maintenance.read_notice(tmp_path) is None
    assert not (tmp_path / maintenance.NOTICE_FILE).exists()
    # Turning it off twice is harmless.
    maintenance.main(["off"])
    assert "maintenance notice off" in capsys.readouterr().out


def test_waiting_notice_does_not_announce_an_immediate_restart(tmp_path, monkeypatch):
    monkeypatch.setenv("DATASETUI_JOBS_ROOT", str(tmp_path))
    maintenance.main(["on", "--minutes", "75", "--waiting"])
    waiting = maintenance.read_notice(tmp_path)["message"]
    assert waiting == maintenance.WAITING_MESSAGE
    assert "작업이 모두 끝나면" in waiting and "곧" not in waiting
    # The next notice replaces it right before the restart.
    maintenance.main(["on", "--minutes", "20"])
    assert maintenance.read_notice(tmp_path)["message"] == maintenance.DEFAULT_MESSAGE
    with pytest.raises(SystemExit):
        maintenance.main(["on", "--waiting", "--message", "둘 다"])
