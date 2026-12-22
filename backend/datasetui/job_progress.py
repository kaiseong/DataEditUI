from __future__ import annotations

import time
from collections.abc import Callable, Sequence
from typing import Any, Protocol


class _ProgressDatabase(Protocol):
    def update_job_progress(
        self, job_id: str, *, worker_id: str, progress: dict[str, Any]
    ) -> None: ...


class JobProgressReporter:
    """Persist measured job progress without turning hot loops into DB writes."""

    def __init__(
        self,
        database: _ProgressDatabase,
        *,
        job_id: str,
        worker_id: str,
        output_name: str = "",
        interval_seconds: float = 1.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._database = database
        self._job_id = job_id
        self._worker_id = worker_id
        self._output_name = output_name
        self._interval_seconds = interval_seconds
        self._clock = clock
        self._started = clock()
        self._last_emit: float | None = None
        self._last_stage: str | None = None

    def __call__(self, progress: dict[str, Any]) -> None:
        event = dict(progress)
        force = bool(event.pop("_force", False))
        now = self._clock()
        stage = str(event["stage"])
        completed = int(event["completed"])
        total = int(event["total"])
        stage_changed = stage != self._last_stage
        stage_finished = total > 0 and completed >= total
        interval_elapsed = (
            self._last_emit is None or now - self._last_emit >= self._interval_seconds
        )
        if not (force or stage_changed or stage_finished or interval_elapsed):
            return
        payload = {
            "stage": stage,
            "completed": completed,
            "total": total,
            "unit": str(event["unit"]),
            "elapsed_seconds": round(now - self._started, 3),
            "output_name": self._output_name,
        }
        current_item = event.get("current_item")
        if current_item:
            payload["current_item"] = str(current_item)
        overall = event.get("overall")
        if overall is not None:
            payload["overall"] = round(min(1.0, max(0.0, float(overall))), 4)
        self._database.update_job_progress(
            self._job_id,
            worker_id=self._worker_id,
            progress=payload,
        )
        self._last_emit = now
        self._last_stage = stage


class WeightedProgress:
    """Whole-job progress from a plan of stages weighted by expected work.

    ``plan`` lists stage name -> expected cost (any unit, e.g. frame-equivalents)
    in execution order, as a dict or as (stage, cost) pairs. A stage may appear
    more than once in pairs (a source check and an output check both report
    "validate"): each event goes to the first planned step of its name at or
    after the current one, so the plan follows the job forward and steps the job
    skips are passed over. Each event's fraction of its step is combined with
    the steps before it. Stages missing from the plan pass through without an
    overall value; a step the job already passed keeps the bar where it is;
    ``complete`` is always 100 %. Estimates only grow (``grow``) so the bar never
    moves backwards when work exceeds the plan.

    ``measured_only`` leaves events without a total (copying an unknown number
    of files, an upload) without an overall value, so the page shows an
    unmeasured phase instead of a remaining time that only grows.
    """

    def __init__(
        self,
        reporter: Callable[[dict[str, Any]], None],
        plan: dict[str, float] | Sequence[tuple[str, float]],
        *,
        measured_only: bool = False,
    ):
        self._reporter = reporter
        steps = plan.items() if isinstance(plan, dict) else plan
        self._steps = [[str(stage), max(0.0, float(cost))] for stage, cost in steps]
        self._position = 0
        self._best = 0.0
        self._measured_only = measured_only

    def _find(self, stage: str) -> int | None:
        for index in range(self._position, len(self._steps)):
            if self._steps[index][0] == stage:
                return index
        return None

    def grow(self, stage: str, cost: float) -> None:
        index = self._find(stage)
        if index is not None and cost > self._steps[index][1]:
            self._steps[index][1] = float(cost)

    def __call__(self, progress: dict[str, Any]) -> None:
        event = dict(progress)
        stage = str(event["stage"])
        total = int(event.get("total") or 0)
        measured = total > 0 or not self._measured_only
        if stage == "complete":
            event["overall"] = 1.0
        elif (index := self._find(stage)) is not None:
            self._position = index
            if measured:
                completed = int(event.get("completed") or 0)
                if total > 0 and completed > total:
                    self.grow(stage, self._steps[index][1] * completed / total)
                fraction = min(1.0, completed / total) if total > 0 else 0.0
                before = sum(cost for _, cost in self._steps[:index])
                whole = sum(cost for _, cost in self._steps) or 1.0
                self._best = max(
                    self._best, (before + self._steps[index][1] * fraction) / whole
                )
                event["overall"] = min(0.99, self._best)
        elif measured and any(name == stage for name, _ in self._steps):
            event["overall"] = min(0.99, self._best)
        self._reporter(event)


# Writing one output dataset (curation.writer, merge.writer) and checking and
# publishing it: rough shares of the work, for whole-job plans, in the
# order the writers report them. Output statistics come after the videos, each
# pass its own stage so the bar keeps moving through all of them: numeric
# (rows; the dataset's and the episodes' numbers from one read), sampled
# RGB (frames, the longest) and writing the episodes' statistics (with
# DATASETUI_STATS_ONE_NUMERIC_PASS=0 the episodes' numeric pass reports here).
DATASET_WRITE_STEPS: tuple[tuple[str, float], ...] = (
    ("read", 15),
    ("write", 35),
    ("video", 25),
    ("statistics", 3),
    ("visual_statistics", 6),
    ("episode_statistics", 1),
    ("validate", 3),
    ("publish", 12),
)


ProgressCallback = Callable[[dict[str, Any]], None]


class ByteProgress:
    """Bytes read or written so far out of ``total``, reported as one stage:
    every pass over the same files (hash, copy, check) counts again."""

    def __init__(
        self, on_progress: ProgressCallback | None, *, stage: str, total: int
    ) -> None:
        self._on_progress = on_progress
        self._stage = stage
        self.total = total
        self.completed = 0

    def __call__(self, size: int, label: str) -> None:
        self.completed += size
        report_progress(
            self._on_progress,
            stage=self._stage,
            completed=self.completed,
            total=self.total,
            unit="bytes",
            current_item=label,
        )


def report_progress(
    callback: ProgressCallback | None,
    *,
    stage: str,
    completed: int,
    total: int,
    unit: str,
    current_item: str | None = None,
    force: bool = False,
) -> None:
    if callback is None:
        return
    progress: dict[str, Any] = {
        "stage": stage,
        "completed": completed,
        "total": total,
        "unit": unit,
    }
    if current_item is not None:
        progress["current_item"] = current_item
    if force:
        progress["_force"] = True
    callback(progress)
