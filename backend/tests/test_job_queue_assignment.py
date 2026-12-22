"""Every job kind gets its queue from datasetui.queueing.JOB_QUEUES."""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from datasetui import jobs
from datasetui.queueing import JOB_QUEUES, QUEUES, job_queue

PACKAGE = Path(jobs.__file__).resolve().parent

# Payloads covering every branch of the payload-routed kinds.
_ROUTED_PAYLOADS = {
    "segmentation.sample": [
        ({"spec": {"prompts": []}}, "io-light"),
        ({"spec": {"prompts": [{"source": "points"}]}}, "gpu-interactive"),
    ],
    "segmentation.preview": [
        ({"spec": {"prompts": []}}, "io"),
        ({"spec": {"prompts": [{"source": "points"}]}}, "gpu"),
        ({"spec": {"prompts": [], "source_preview_id": "p"}}, "io-rerender"),
        (
            {"spec": {"prompts": [{"source": "points"}], "source_preview_id": "p"}},
            "io-rerender",
        ),
    ],
}


def _kinds_run_by_workers() -> set[str]:
    """Kinds `run_registered_job` dispatches on (`kind == "..."` /
    `kind in {...}`), plus the generic handler table."""
    tree = ast.parse((PACKAGE / "jobs.py").read_text())
    function = next(
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef) and node.name == "run_registered_job"
    )
    kinds: set[str] = set(jobs.JOB_HANDLERS)
    for node in ast.walk(function):
        if not (
            isinstance(node, ast.Compare)
            and isinstance(node.left, ast.Name)
            and node.left.id == "kind"
        ):
            continue
        for comparator in node.comparators:
            values = (
                comparator.elts
                if isinstance(comparator, (ast.Set, ast.Tuple, ast.List))
                else [comparator]
            )
            kinds.update(
                value.value
                for value in values
                if isinstance(value, ast.Constant) and isinstance(value.value, str)
            )
    return kinds


def _source_files() -> list[Path]:
    return sorted(PACKAGE.rglob("*.py"))


def _keyword_constants(name: str) -> list[tuple[Path, int, str]]:
    found = []
    for path in _source_files():
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.keyword) and node.arg == name:
                if isinstance(node.value, ast.Constant) and isinstance(
                    node.value.value, str
                ):
                    found.append((path, node.value.lineno, node.value.value))
    return found


def test_every_registered_job_kind_maps_to_a_queue():
    registered = _kinds_run_by_workers()
    assert registered, "no job kinds found in run_registered_job"
    assert registered - set(JOB_QUEUES) == set(), "kinds without a queue"
    assert set(JOB_QUEUES) - registered == set(), "queues for kinds no worker runs"


def test_every_kind_a_module_creates_maps_to_a_queue():
    created = {kind for _, _, kind in _keyword_constants("kind")}
    assert created
    assert created - set(JOB_QUEUES) == set()


def test_no_module_hardcodes_a_queue_for_a_new_job():
    hardcoded = [
        f"{path.relative_to(PACKAGE)}:{line} queue_name={value!r}"
        for path, line, value in _keyword_constants("queue_name")
    ]
    assert hardcoded == []


@pytest.mark.parametrize("kind", sorted(JOB_QUEUES))
def test_every_kind_goes_to_a_known_queue(kind):
    route = JOB_QUEUES[kind]
    if isinstance(route, str):
        assert job_queue(kind) in QUEUES
        return
    assert kind in _ROUTED_PAYLOADS, f"{kind} routes by payload but has no cases"
    with pytest.raises(ValueError):
        job_queue(kind)
    for payload, expected in _ROUTED_PAYLOADS[kind]:
        assert job_queue(kind, payload) == expected
        assert expected in QUEUES


def test_static_queues_are_unchanged():
    assert {
        kind: route for kind, route in JOB_QUEUES.items() if isinstance(route, str)
    } == {
        "phase2.smoke": "cpu",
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
        "keep_model.train": "gpu",
        "segmentation.export": "io",
        "segmentation.batch_prepare": "io",
        "segmentation.batch_export": "io",
    }


def test_unknown_kind_has_no_queue():
    with pytest.raises(ValueError, match="Unsupported job kind"):
        job_queue("datasets.unknown")


def test_generic_endpoint_still_accepts_only_its_handler_kinds():
    assert jobs.queue_for_kind("datasets.scan") == "io-light"
    assert jobs.queue_for_kind("phase2.smoke") == "cpu"
    for kind in set(JOB_QUEUES) - set(jobs.JOB_HANDLERS):
        assert jobs.queue_for_kind(kind) is None
