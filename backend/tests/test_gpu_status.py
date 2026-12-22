"""GPU sampler (nvidia-smi), its status file and /api/v1/system/resources."""

from __future__ import annotations

import ast
import json
import shutil
import subprocess
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from datasetui import gpu_status
from datasetui.api import create_router
from datasetui.config import Settings
from datasetui.gpu_status import (
    COMMAND,
    MIB,
    STATUS_FILE,
    NotMeasured,
    parse,
    query,
    read_gpu_status,
    sample,
    write_status,
)

ONE = "0, NVIDIA RTX A6000, 12, 20458, 49140\n"


def fake_run(stdout="", returncode=0, stderr="", raises=None, calls=None):
    def run(command, **kwargs):
        if calls is not None:
            calls.append((command, kwargs))
        if raises is not None:
            raise raises
        return subprocess.CompletedProcess(command, returncode, stdout, stderr)

    return run


def test_parses_one_device_in_bytes():
    (device,) = parse(ONE)
    assert device == {
        "index": 0,
        "name": "NVIDIA RTX A6000",
        "utilization_percent": 12.0,
        "memory_used_bytes": 20458 * MIB,
        "memory_total_bytes": 49140 * MIB,
    }


def test_parses_two_devices_in_order():
    devices = parse(ONE + "1, NVIDIA A100-SXM4-80GB, 0, 5, 81920\n")
    assert [d["index"] for d in devices] == [0, 1]
    assert devices[1]["name"] == "NVIDIA A100-SXM4-80GB"
    assert devices[1]["utilization_percent"] == 0.0


def test_utilisation_not_available_is_none_but_memory_is_kept():
    (device,) = parse("0, NVIDIA RTX A6000, [N/A], 100, 49140\n")
    assert device["utilization_percent"] is None
    assert device["memory_used_bytes"] == 100 * MIB


@pytest.mark.parametrize(
    ("output", "message"),
    [
        ("", "GPU를 찾지 못했습니다"),
        ("No devices were found\n", "출력을 읽지 못했습니다"),
        ("0, GPU, 12, abc, 49140\n", "출력을 읽지 못했습니다"),
        ("0, GPU, 12, [N/A], [N/A]\n", "VRAM 사용량을 알려 주지 않았습니다"),
        ("0, GPU, 140, 10, 49140\n", "범위를 벗어났습니다"),
        ("0, GPU, 12, 99999, 49140\n", "범위를 벗어났습니다"),
    ],
)
def test_garbage_is_not_measured_with_a_reason(output, message):
    with pytest.raises(NotMeasured, match=message):
        parse(output)


def test_runs_nvidia_smi_without_a_shell_and_with_a_timeout():
    calls = []
    query(fake_run(ONE, calls=calls))
    ((command, kwargs),) = calls
    assert command == list(COMMAND)
    assert command[1] == "--query-gpu=index,name,utilization.gpu,memory.used,memory.total"
    assert kwargs["timeout"] == gpu_status.TIMEOUT_SECONDS
    assert "shell" not in kwargs


@pytest.mark.parametrize(
    ("run", "message"),
    [
        (fake_run(raises=FileNotFoundError(2, "nvidia-smi")), "nvidia-smi가 없습니다"),
        (fake_run(raises=subprocess.TimeoutExpired("nvidia-smi", 4)), "4초 안에 답하지 않았습니다"),
        (
            fake_run(returncode=9, stderr="NVIDIA-SMI has failed because it couldn't communicate\n"),
            "nvidia-smi 실패(종료 코드 9): NVIDIA-SMI has failed",
        ),
    ],
)
def test_failing_nvidia_smi_is_written_down_not_raised(run, message):
    status = sample(run)
    assert status["devices"] == []
    assert message in status["reason"]
    datetime.fromisoformat(status["measured_at"])


def test_timeout_kills_a_hanging_nvidia_smi(tmp_path, monkeypatch):
    fake = tmp_path / "nvidia-smi"
    fake.write_text(f"#!/bin/sh\nexec {shutil.which('sleep')} 30\n")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    started = datetime.now()
    with pytest.raises(NotMeasured, match="0.5초 안에"):
        query(timeout=0.5)
    assert (datetime.now() - started).total_seconds() < 5


def test_sampler_keeps_going_after_failures(tmp_path):
    answers = iter([sample(fake_run(raises=FileNotFoundError())), sample(fake_run(ONE))])
    written = []

    def sleep(_):
        written.append(json.loads((tmp_path / STATUS_FILE).read_text()))
        if len(written) == 2:
            raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        gpu_status.run(tmp_path, sample=lambda: next(answers), sleep=sleep)
    assert written[0]["devices"] == [] and "nvidia-smi가 없습니다" in written[0]["reason"]
    assert written[1]["reason"] is None and written[1]["devices"][0]["index"] == 0
    assert [p.name for p in tmp_path.iterdir()] == [STATUS_FILE]


def test_a_write_failure_is_logged_once_not_at_every_tick(tmp_path, caplog):
    blocked = tmp_path / "not-a-folder"
    blocked.write_text("")  # a file where the jobs root should be: every write fails
    ticks = []

    def sleep(_):
        ticks.append(1)
        if len(ticks) == 4:
            raise KeyboardInterrupt

    with caplog.at_level("INFO", logger="datasetui.gpu_status"), pytest.raises(KeyboardInterrupt):
        gpu_status.run(blocked, sample=lambda: sample(fake_run(ONE)), sleep=sleep)
    failures = [record for record in caplog.records if "Cannot write the GPU status file" in record.getMessage()]
    assert len(failures) == 1 and failures[0].exc_info is None


def test_the_sampler_ends_at_once_on_sigterm(tmp_path):
    """As a container's first process Python ignores SIGTERM unless it handles it:
    `docker stop` would wait out its timeout at every restart."""
    import signal
    import sys
    import time

    fake = tmp_path / "bin" / "nvidia-smi"
    fake.parent.mkdir()
    fake.write_text("#!/bin/sh\necho '0, Fake GPU, 1, 10, 100'\n")
    fake.chmod(0o755)
    backend = Path(gpu_status.__file__).resolve().parents[1]
    process = subprocess.Popen(
        [sys.executable, "-m", "datasetui.gpu_status"],
        cwd=backend,
        env={"PATH": f"{fake.parent}:/usr/bin:/bin", "DATASETUI_JOBS_ROOT": str(tmp_path / "jobs"), "PYTHONPATH": str(backend)},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 20
        while not (tmp_path / "jobs" / STATUS_FILE).exists():
            assert time.monotonic() < deadline, "the sampler wrote nothing"
            time.sleep(0.1)
        # The handler is the module's own, not Python's default for SIGTERM.
        handled = int(
            next(line for line in Path(f"/proc/{process.pid}/status").read_text().splitlines() if line.startswith("SigCgt")).split()[1],
            16,
        )
        assert handled & (1 << (signal.SIGTERM - 1))
        started = time.monotonic()
        process.send_signal(signal.SIGTERM)
        assert process.wait(timeout=5) == 0
        assert time.monotonic() - started < 3
    finally:
        if process.poll() is None:
            process.kill()


def test_module_imports_nothing_gpu_specific():
    tree = ast.parse(Path(gpu_status.__file__).read_text())
    names = {
        alias.name.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    } | {
        node.module.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module
    }
    assert names <= {"__future__", "json", "logging", "math", "os", "signal", "subprocess", "time", "datetime", "pathlib"}


def written(tmp_path, *, age=0.0, output=ONE, run=None):
    status = sample(run or fake_run(output))
    status["measured_at"] = (datetime.now(timezone.utc) - timedelta(seconds=age)).isoformat()
    write_status(tmp_path, status)
    return status


def test_reader_gives_the_first_device_of_a_fresh_file(tmp_path):
    status = written(tmp_path, output=ONE + "1, Other, 50, 1, 2\n")
    gpu, reason = read_gpu_status(tmp_path)
    assert reason is None
    assert gpu == {
        "name": "NVIDIA RTX A6000",
        "utilization_percent": 12.0,
        "memory_used_bytes": 20458 * MIB,
        "memory_total_bytes": 49140 * MIB,
        "measured_at": status["measured_at"],
        "count": 2,
    }


def test_reader_says_why_it_is_not_measured(tmp_path):
    assert read_gpu_status(tmp_path) == (
        None,
        "GPU 측정기(gpu-monitor)가 측정값을 쓰지 않았습니다. 측정기가 실행 중이 아닙니다.",
    )
    written(tmp_path, age=31)
    assert read_gpu_status(tmp_path) == (None, "GPU 측정값이 30초 넘게 갱신되지 않았습니다.")
    written(tmp_path, age=29)
    assert read_gpu_status(tmp_path)[0] is not None
    written(tmp_path, run=fake_run(raises=FileNotFoundError()))
    gpu, reason = read_gpu_status(tmp_path)
    assert gpu is None and reason.startswith("nvidia-smi가 없습니다")
    for broken in ("{", "[]", json.dumps({"measured_at": "x", "devices": [], "reason": None})):
        (tmp_path / STATUS_FILE).write_text(broken)
        assert read_gpu_status(tmp_path) == (None, "GPU 측정값 파일을 읽지 못했습니다.")
    status = written(tmp_path)
    status["devices"][0]["memory_used_bytes"] = "lots"
    write_status(tmp_path, status)
    assert read_gpu_status(tmp_path) == (None, "GPU 측정값 파일을 읽지 못했습니다.")


def test_reader_refuses_a_symlink(tmp_path):
    target = tmp_path / "elsewhere.json"
    written(tmp_path)
    (tmp_path / STATUS_FILE).rename(target)
    (tmp_path / STATUS_FILE).symlink_to(target)
    assert read_gpu_status(tmp_path) == (None, "GPU 측정값 파일을 읽지 못했습니다.")


def test_resources_answer_carries_the_gpu_and_nothing_else_changes(
    database, dispatcher, tmp_path, monkeypatch
):
    monkeypatch.setenv("DATASETUI_ADAPTIVE_ENABLED", "1")
    app = FastAPI()
    settings = replace(Settings.from_env(), jobs_root=tmp_path)
    app.include_router(create_router(database, dispatcher, settings=settings))
    with TestClient(app) as client:
        without = client.get("/api/v1/system/resources").json()
        assert without["gpu"] is None
        assert "실행 중이 아닙니다" in without["gpu_reason"]
        written(tmp_path)
        answer = client.get("/api/v1/system/resources").json()
    assert answer["gpu"]["utilization_percent"] == 12.0
    assert answer["gpu"]["memory_total_bytes"] == 49140 * MIB
    assert answer["gpu_reason"] is None
    pool = {key: value for key, value in answer.items() if not key.startswith("gpu")}
    assert set(pool) == set(without) - {"gpu", "gpu_reason"}
    assert pool["decision"] == "unavailable" and pool["healthy"] is False
