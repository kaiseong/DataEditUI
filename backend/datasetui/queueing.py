from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
import time
from types import MappingProxyType
from typing import Any, Protocol


# The RQ queues; a job stores the name of its queue in jobs.queue_name.
# "io-light" (scans, small metadata work, single-frame renders) and "io-rerender"
# (previews rendered again from saved masks) are taken before "io". With
# compose.server.yaml each has a worker of its own, so they do not wait for a
# running export there. "gpu-interactive" (single-frame samples) is drained before
# "gpu" by the same GPU worker.
QUEUES = (
    "cpu",
    "io",
    "io-light",
    "io-rerender",
    "converter-v21",
    "gpu",
    "gpu-interactive",
)
# RQ default timeout: these queues hold long transfers and GPU runs.
_LONG_TIMEOUT_QUEUES = frozenset(
    {"io", "io-light", "io-rerender", "gpu", "gpu-interactive"}
)
# The queue a priority queue was split from; a request replayed across the
# split (same idempotency key) still matches its stored job.
_QUEUE_FAMILY = {"io-light": "io", "io-rerender": "io", "gpu-interactive": "gpu"}
# Queue positions are read from Redis at most this often per queue.
POSITION_CACHE_SECONDS = 2.0
# Queues drained by the same worker: the single GPU worker takes
# "gpu-interactive" first, then "gpu".
_SHARED_WORKER = {
    "gpu": ("gpu", "gpu-interactive"),
    "gpu-interactive": ("gpu-interactive", "gpu"),
}
# Queues that worker empties before this one: a queued batch preview also waits
# behind every queued sample, so its place counts them.
_DRAINED_FIRST = {"gpu": ("gpu-interactive",)}


def _segmentation_preview_queue(payload: Mapping[str, Any]) -> str:
    """A preview rendered again from an earlier preview's masks ("저장된
    마스크로 다시 렌더링", a confirmed candidate) is taken before the exports;
    SAM prompts need the GPU; a prompt-free render runs on the io worker."""
    spec = payload["spec"]
    if spec.get("source_preview_id"):
        return "io-rerender"
    return "gpu" if spec.get("prompts") else "io"


def _segmentation_sample_queue(payload: Mapping[str, Any]) -> str:
    """Single-frame samples are interactive: the GPU worker drains
    "gpu-interactive" before batch previews, and prompt-free renders are taken
    before the exports."""
    return "gpu-interactive" if payload["spec"].get("prompts") else "io-light"


# The one place a job kind is assigned its queue: every job is stored
# (jobs.queue_name) and dispatched on the queue named here. A value is either
# the queue itself or, for kinds routed by what they render, a function of the
# job payload (its JSON form).
JOB_QUEUES: Mapping[str, str | Callable[[Mapping[str, Any]], str]] = (
    MappingProxyType(
        {
            "phase2.smoke": "cpu",
            # Short library work is taken before the imports and exports in "io".
            "datasets.scan": "io-light",
            "hf.delete": "io-light",
            "hf.import": "io",
            "datasets.empty_trash": "io",
            "datasets.validate": "cpu",
            "datasets.delivery_preflight": "cpu",
            "datasets.merge": "cpu",
            "curation.materialize": "cpu",
            "datasets.convert_v21": "converter-v21",
            "datasets.export_nas": "io",
            "datasets.upload_hf": "io",
            "datasets.copy_pc_key": "io",
            "datasets.copy_pc_password": "io",
            "robot_body.calibrate": "gpu",
            # Training holds the GPU like a batch preview: it waits behind
            # single-frame samples ("gpu-interactive") on the one GPU worker.
            "keep_model.train": "gpu",
            "segmentation.sample": _segmentation_sample_queue,
            "segmentation.preview": _segmentation_preview_queue,
            "segmentation.export": "io",
            "segmentation.batch_prepare": "io",
            "segmentation.batch_export": "io",
        }
    )
)


def job_queue(kind: str, payload: Mapping[str, Any] | None = None) -> str:
    """The queue a new job of ``kind`` (with ``payload``) runs on."""
    try:
        route = JOB_QUEUES[kind]
    except KeyError:
        raise ValueError(f"Unsupported job kind: {kind}") from None
    if isinstance(route, str):
        return route
    if payload is None:
        raise ValueError(f"{kind} is routed by its payload")
    return route(payload)


def same_queue_family(first: str, second: str) -> bool:
    return _QUEUE_FAMILY.get(first, first) == _QUEUE_FAMILY.get(second, second)


def worker_queues(queue_name: str) -> tuple[str, ...]:
    """Queues whose running jobs occupy the worker this queue waits for."""
    return _SHARED_WORKER.get(queue_name, (queue_name,))


class QueueDispatcher(Protocol):
    def enqueue(
        self,
        *,
        job_id: str,
        queue_name: str,
        rq_job_id: str,
        job_timeout: int | None = None,
    ) -> None: ...

    def remove_pending(self, *, rq_job_id: str, queue_name: str) -> None: ...

    def ping(self) -> bool: ...


@dataclass(slots=True)
class RQDispatcher:
    redis_url: str
    timeout_seconds: int
    io_timeout_seconds: int
    # queue name -> (read at, queued RQ job ids in order)
    _queued_ids: dict[str, tuple[float, list[str]]] = field(
        default_factory=dict, init=False, repr=False
    )

    def _connection(self):
        from redis import Redis

        return Redis.from_url(self.redis_url)

    def enqueue(
        self,
        *,
        job_id: str,
        queue_name: str,
        rq_job_id: str,
        job_timeout: int | None = None,
    ) -> None:
        from rq import Queue
        from rq.job import Job, JobStatus
        from rq.serializers import JSONSerializer

        connection = self._connection()
        if Job.exists(rq_job_id, connection=connection):
            existing = Job.fetch(
                rq_job_id,
                connection=connection,
                serializer=JSONSerializer,
            )
            existing_status = existing.get_status(refresh=True)
            if existing_status in {
                JobStatus.FAILED,
                JobStatus.STOPPED,
                JobStatus.CANCELED,
                JobStatus.CREATED,
            }:
                raise RuntimeError(
                    f"Existing RQ job cannot resume from {existing_status.value}"
                )
            return

        queue = Queue(
            queue_name,
            connection=connection,
            serializer=JSONSerializer,
            default_timeout=(
                self.io_timeout_seconds
                if queue_name in _LONG_TIMEOUT_QUEUES
                else self.timeout_seconds
            ),
        )
        rq_job = queue.enqueue(
            "datasetui.tasks.run_job",
            job_id,
            job_id=rq_job_id,
            result_ttl=86400,
            failure_ttl=604800,
            **({"job_timeout": job_timeout} if job_timeout is not None else {}),
        )
        if rq_job.id != rq_job_id:
            raise RuntimeError("RQ returned an unexpected job ID")

    def ping(self) -> bool:
        return bool(self._connection().ping())

    def _queued(self, queue_name: str) -> list[str]:
        """Queued RQ job ids of a queue, oldest first."""
        from rq import Queue

        now = time.monotonic()
        cached = self._queued_ids.get(queue_name)
        # Every open job list polls this; a short cache keeps Redis reads
        # per queue bounded no matter how many tabs are open.
        if cached is None or now - cached[0] > POSITION_CACHE_SECONDS:
            queue = Queue(queue_name, connection=self._connection())
            cached = (now, list(queue.job_ids))
            self._queued_ids[queue_name] = cached
        return cached[1]

    def _places(self, jobs: list[dict]) -> dict[str, tuple[int, list[str]]]:
        """0-based place of each job in its worker's order (queues it drains
        first come before its own), with that order."""
        places: dict[str, tuple[int, list[str]]] = {}
        for kind in {job["queue_name"] for job in jobs}:
            ids = [
                rq_id
                for queue in (*_DRAINED_FIRST.get(kind, ()), kind)
                for rq_id in self._queued(queue)
            ]
            index = {rq_id: place for place, rq_id in enumerate(ids)}
            for job in jobs:
                if job["queue_name"] == kind and job["rq_job_id"] in index:
                    places[job["id"]] = (index[job["rq_job_id"]], ids)
        return places

    def positions(self, jobs: list[dict]) -> dict[str, int]:
        return {job_id: place + 1 for job_id, (place, _) in self._places(jobs).items()}

    def ahead_of(self, jobs: list[dict]) -> dict[str, str]:
        """RQ id of the job just ahead of each queued job that is not first."""
        return {
            job_id: ids[place - 1]
            for job_id, (place, ids) in self._places(jobs).items()
            if place > 0
        }

    def remove_pending(self, *, rq_job_id: str, queue_name: str) -> None:
        """Remove a job ID from its queue without cancelling a running job."""

        from rq import Queue
        from rq.serializers import JSONSerializer

        Queue(
            queue_name,
            connection=self._connection(),
            serializer=JSONSerializer,
        ).remove(rq_job_id)

    def queue_workers(self) -> list[dict[str, object]]:
        """How many RQ workers are registered on each queue.

        Read-only: a queue nobody listens on keeps its jobs "queued" forever, so
        the health endpoint reports it.
        """
        from rq import Queue, Worker

        connection = self._connection()
        rows: list[dict[str, object]] = []
        for name in QUEUES:
            workers = Worker.all(queue=Queue(name, connection=connection))
            rows.append({"queue": name, "workers": len(workers)})
        return rows


@dataclass(slots=True)
class RecordingDispatcher:
    """Small deterministic dispatcher used by API tests."""

    available: bool = True
    # Registered workers per queue reported by queue_workers().
    workers: dict[str, int] = field(default_factory=dict)
    enqueued: list[tuple[str, str]] = field(default_factory=list, init=False)
    removed: list[tuple[str, str]] = field(default_factory=list, init=False)

    def enqueue(
        self,
        *,
        job_id: str,
        queue_name: str,
        rq_job_id: str,
        job_timeout: int | None = None,
    ) -> None:
        if not self.available:
            raise ConnectionError("queue unavailable")
        item = (job_id, queue_name)
        if item not in self.enqueued:
            self.enqueued.append(item)

    def ping(self) -> bool:
        return self.available

    def positions(self, jobs: list[dict]) -> dict[str, int]:
        result = {}
        by_id = {job["id"]: job for job in jobs}
        counts: dict[str, int] = {}
        for job_id, queue in self.enqueued:
            job = by_id.get(job_id)
            if job and job["status"] == "queued" and not job.get("wait_reason"):
                counts[queue] = counts.get(queue, 0) + 1
                result[job_id] = counts[queue]
        return result

    def remove_pending(self, *, rq_job_id: str, queue_name: str) -> None:
        if not self.available:
            raise ConnectionError("queue unavailable")
        self.removed.append((rq_job_id, queue_name))

    def queue_workers(self) -> list[dict[str, object]]:
        if not self.available:
            raise ConnectionError("queue unavailable")
        return [
            {"queue": name, "workers": self.workers.get(name, 0)}
            for name in QUEUES
        ]
