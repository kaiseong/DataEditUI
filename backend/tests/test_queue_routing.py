from types import SimpleNamespace
from unittest.mock import ANY

import pytest
import rq
from rq.job import Job, JobStatus

from datasetui.queueing import RQDispatcher


@pytest.fixture
def queue_calls(monkeypatch):
    calls = []
    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: object())
    monkeypatch.setattr(Job, "exists", lambda *args, **kwargs: False)

    class Queue:
        def __init__(self, name, **kwargs):
            self.name = name
            calls.append((name, kwargs))

        def enqueue(self, *args, **kwargs):
            calls.append((args, kwargs))
            return SimpleNamespace(id=kwargs["job_id"])

        def remove(self, rq_job_id, pipeline=None):
            calls.append(("remove", self.name, rq_job_id))

    monkeypatch.setattr(rq, "Queue", Queue)
    return calls


@pytest.mark.parametrize("name", ["cpu", "io", "converter-v21"])
def test_new_jobs_use_the_named_queue_with_its_default_timeout(name, queue_calls):
    dispatcher = RQDispatcher("redis://unused", 900, 86400)
    dispatcher.enqueue(job_id="new", queue_name=name, rq_job_id="rq-new")
    assert queue_calls[0][0] == name
    assert queue_calls[0][1]["default_timeout"] == (86400 if name == "io" else 900)


def test_a_running_or_queued_job_is_not_enqueued_again(queue_calls, monkeypatch):
    monkeypatch.setattr(Job, "exists", lambda *args, **kwargs: True)
    for status in [JobStatus.STARTED, JobStatus.QUEUED]:
        existing = SimpleNamespace(get_status=lambda **kwargs: status)
        monkeypatch.setattr(Job, "fetch", lambda *args, **kwargs: existing)
        RQDispatcher("redis://unused", 900, 86400).enqueue(
            job_id="known", queue_name="cpu", rq_job_id="rq-known"
        )
    assert queue_calls == []


def test_an_explicit_timeout_is_passed_on(queue_calls):
    RQDispatcher("redis://unused", 900, 86400).enqueue(
        job_id="new", queue_name="cpu", rq_job_id="rq-new", job_timeout=86400
    )
    assert queue_calls[0][0] == "cpu"
    assert queue_calls[1][1]["job_timeout"] == 86400


def test_pending_removal_takes_the_job_out_of_its_queue_only(queue_calls):
    RQDispatcher("redis://unused", 900, 86400).remove_pending(
        rq_job_id="rq-pending", queue_name="cpu"
    )

    assert queue_calls == [
        ("cpu", {"connection": ANY, "serializer": ANY}),
        ("remove", "cpu", "rq-pending"),
    ]


def test_pending_removal_uses_the_real_rq_queue_api(monkeypatch):
    """Exercise the installed Queue.remove signature, not a permissive mock."""
    calls = []
    connection = SimpleNamespace(
        lrem=lambda key, count, job_id: calls.append((key, count, job_id))
    )
    monkeypatch.setattr(RQDispatcher, "_connection", lambda self: connection)
    RQDispatcher("redis://unused", 900, 86400).remove_pending(
        rq_job_id="rq-pending", queue_name="cpu"
    )
    assert calls == [("rq:queue:cpu", 1, "rq-pending")]
