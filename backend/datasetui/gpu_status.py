"""GPU utilisation and memory for the job-progress display.

`python -m datasetui.gpu_status` (compose service `gpu-monitor`, in a container with
the GPU worker's device) asks `nvidia-smi` every 5 s and writes the answer to
<jobs root>/gpu-status.json; the api reads that file. nvidia-smi reads NVML only:
no CUDA context, no VRAM, and nothing here imports torch. The GPU is shared, so the
numbers are the whole device's, other users' processes included. A failing
nvidia-smi is written down as "not measured" with the reason and asked again at the
next tick; the sampler never exits because of it.
"""

from __future__ import annotations

import json
import logging
import math
import os
import signal
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

LOG = logging.getLogger("datasetui.gpu_status")

STATUS_FILE = "gpu-status.json"
COMMAND = (
    "nvidia-smi",
    "--query-gpu=index,name,utilization.gpu,memory.used,memory.total",
    "--format=csv,noheader,nounits",
)
TIMEOUT_SECONDS = 4.0
POLL_SECONDS = 5.0
# Older than this, the reader says "not measured": the sampler has stopped.
STALE_SECONDS = 30.0
MIB = 1024**2
_NOT_AVAILABLE = {"[N/A]", "N/A", "[Not Supported]", "[Unknown Error]"}


class NotMeasured(Exception):
    """nvidia-smi gave no usable answer; the message is shown in the workbench."""


def _brief(text: str) -> str:
    line = next((line.strip() for line in text.splitlines() if line.strip()), "")
    return line[:160]


def parse(output: str) -> list[dict]:
    """The devices in nvidia-smi's CSV answer (index, name, %, MiB used, MiB total)."""
    devices = []
    for line in output.splitlines():
        if not line.strip():
            continue
        fields = [field.strip() for field in line.split(",")]
        if len(fields) < 5:
            raise NotMeasured(f"nvidia-smi 출력을 읽지 못했습니다: {line.strip()[:80]}")
        index, name = fields[0], ",".join(fields[1:-3]).strip()
        utilization, used, total = fields[-3:]
        try:
            index_number = int(index)
            used_mib, total_mib = float(used), float(total)
            percent = None if utilization in _NOT_AVAILABLE else float(utilization)
        except ValueError:
            if used in _NOT_AVAILABLE or total in _NOT_AVAILABLE:
                raise NotMeasured("nvidia-smi가 VRAM 사용량을 알려 주지 않았습니다.") from None
            raise NotMeasured(f"nvidia-smi 출력을 읽지 못했습니다: {line.strip()[:80]}") from None
        if (
            not all(math.isfinite(n) for n in (used_mib, total_mib))
            or total_mib <= 0
            or not 0 <= used_mib <= total_mib
            or (percent is not None and not (math.isfinite(percent) and 0 <= percent <= 100))
        ):
            raise NotMeasured(f"nvidia-smi 값이 범위를 벗어났습니다: {line.strip()[:80]}")
        devices.append(
            {
                "index": index_number,
                "name": name,
                "utilization_percent": percent,
                "memory_used_bytes": int(used_mib * MIB),
                "memory_total_bytes": int(total_mib * MIB),
            }
        )
    if not devices:
        raise NotMeasured("nvidia-smi가 GPU를 찾지 못했습니다.")
    return devices


def query(run=subprocess.run, timeout: float = TIMEOUT_SECONDS) -> list[dict]:
    """Run nvidia-smi once (no shell, a timeout) and parse its answer."""
    try:
        result = run(
            list(COMMAND),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        raise NotMeasured(
            "nvidia-smi가 없습니다. 이 컨테이너에 GPU 장치가 연결되지 않았습니다."
        ) from None
    except subprocess.TimeoutExpired:
        raise NotMeasured(f"nvidia-smi가 {timeout:g}초 안에 답하지 않았습니다.") from None
    except OSError as exc:
        raise NotMeasured(f"nvidia-smi를 실행하지 못했습니다: {exc.strerror or exc}") from None
    if result.returncode != 0:
        detail = _brief(result.stderr) or _brief(result.stdout)
        raise NotMeasured(
            f"nvidia-smi 실패(종료 코드 {result.returncode})" + (f": {detail}" if detail else "")
        )
    return parse(result.stdout)


def sample(run=subprocess.run) -> dict:
    """What the status file holds: the devices, or no devices and the reason."""
    measured_at = datetime.now(timezone.utc).isoformat()
    try:
        return {"measured_at": measured_at, "devices": query(run), "reason": None}
    except NotMeasured as exc:
        return {"measured_at": measured_at, "devices": [], "reason": str(exc)}


def write_status(root: Path, status: dict) -> None:
    root.mkdir(parents=True, exist_ok=True)
    temporary = root / f".{STATUS_FILE}.{os.getpid()}.tmp"
    temporary.write_text(json.dumps(status, ensure_ascii=False))
    os.replace(temporary, root / STATUS_FILE)


def _valid_device(device) -> bool:
    if not isinstance(device, dict) or not isinstance(device.get("name"), str):
        return False
    used, total = device.get("memory_used_bytes"), device.get("memory_total_bytes")
    percent = device.get("utilization_percent")
    return (
        type(used) is int
        and type(total) is int
        and 0 <= used <= total
        and total > 0
        and (
            percent is None
            or (
                not isinstance(percent, bool)
                and isinstance(percent, (int, float))
                and math.isfinite(percent)
                and 0 <= percent <= 100
            )
        )
    )


def read_gpu_status(jobs_root: Path, now: datetime | None = None) -> tuple[dict | None, str | None]:
    """(the first device's measurement, None), or (None, why it is not measured)."""
    path = jobs_root / STATUS_FILE
    try:
        if path.is_symlink() or path.stat().st_size > 32768:
            return None, "GPU 측정값 파일을 읽지 못했습니다."
        value = json.loads(path.read_text())
    except FileNotFoundError:
        return None, "GPU 측정기(gpu-monitor)가 측정값을 쓰지 않았습니다. 측정기가 실행 중이 아닙니다."
    except (OSError, ValueError):
        return None, "GPU 측정값 파일을 읽지 못했습니다."
    try:
        measured_at = datetime.fromisoformat(value["measured_at"])
        age = ((now or datetime.now(timezone.utc)) - measured_at).total_seconds()
        devices, reason = value["devices"], value["reason"]
    except (KeyError, TypeError, ValueError):
        return None, "GPU 측정값 파일을 읽지 못했습니다."
    if not 0 <= age <= STALE_SECONDS:
        return None, f"GPU 측정값이 {STALE_SECONDS:.0f}초 넘게 갱신되지 않았습니다."
    if not isinstance(devices, list) or not devices:
        return None, reason if isinstance(reason, str) and reason else "GPU 측정값이 없습니다."
    if not all(_valid_device(device) for device in devices):
        return None, "GPU 측정값 파일을 읽지 못했습니다."
    first = devices[0]
    return {
        "name": first["name"],
        "utilization_percent": first["utilization_percent"],
        "memory_used_bytes": first["memory_used_bytes"],
        "memory_total_bytes": first["memory_total_bytes"],
        "measured_at": value["measured_at"],
        "count": len(devices),
    }, None


def run(jobs_root: Path, *, poll_seconds: float = POLL_SECONDS, sample=sample, sleep=time.sleep):
    """Sample forever; logs only when the state, the reason or a write failure changes."""
    last = object()
    last_failure = None
    while True:
        started = time.monotonic()
        status = sample()
        state = status["reason"]
        if state != last:
            if state is None:
                LOG.info("GPU measured: %s", ", ".join(d["name"] for d in status["devices"]))
            else:
                LOG.warning("GPU not measured: %s", state)
            last = state
        try:
            write_status(jobs_root, status)
            failure = None
        except OSError as exc:
            failure = f"{type(exc).__name__}: {exc.strerror or exc}"
        if failure != last_failure:
            if failure is None:
                LOG.info("GPU status file written again: %s", jobs_root / STATUS_FILE)
            else:
                LOG.error("Cannot write the GPU status file %s: %s", jobs_root / STATUS_FILE, failure)
            last_failure = failure
        sleep(max(0.0, poll_seconds - (time.monotonic() - started)))


def _stop(signum, frame):
    """`docker stop`: end at once (as the container's first process, Python
    would otherwise ignore SIGTERM and be killed after the stop timeout)."""
    raise SystemExit(0)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    signal.signal(signal.SIGTERM, _stop)
    run(Path(os.environ.get("DATASETUI_JOBS_ROOT", "/data/jobs")))
