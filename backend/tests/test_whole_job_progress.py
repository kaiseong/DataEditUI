"""Whole-job progress for long jobs and measured hashing."""

from __future__ import annotations

import pytest

from datasetui.content_integrity import dataset_content_manifest
from datasetui.conversion import CONVERSION_PLAN
from datasetui.job_progress import WeightedProgress
from datasetui.job_results import summarize_result
from datasetui.merge.job import MERGE_PLAN
from datasetui.segmentation.export import export_plan


def _event(stage, completed, total, unit="items"):
    return {"stage": stage, "completed": completed, "total": total, "unit": unit}


def test_repeated_stages_follow_the_plan_forward():
    seen = []
    progress = WeightedProgress(
        seen.append,
        [("validate", 10), ("write", 80), ("validate", 10)],
        measured_only=True,
    )
    progress(_event("validate", 1, 1))  # source check
    progress(_event("write", 40, 80))
    progress(_event("validate", 1, 2))  # output check: the second "validate"
    progress(_event("complete", 1, 1))
    overall = [event["overall"] for event in seen]
    assert overall[:3] == pytest.approx([0.1, 0.5, 0.95])
    assert overall[-1] == 1.0


def test_unmeasured_events_carry_no_overall_and_the_bar_never_goes_back():
    seen = []
    progress = WeightedProgress(
        seen.append, (("copy", 50), ("upload", 50)), measured_only=True
    )
    progress(_event("copy", 5, 10, "files"))
    progress(_event("upload", 0, 0, "bytes"))  # opaque upload
    progress(_event("copy", 1, 10, "files"))  # a passed step reports again
    progress(_event("unknown", 1, 1))
    assert seen[0]["overall"] == pytest.approx(0.25)
    assert "overall" not in seen[1]
    assert seen[2]["overall"] == pytest.approx(0.25)
    assert "overall" not in seen[3]


def test_dict_plans_keep_their_previous_meaning():
    seen = []
    progress = WeightedProgress(seen.append, {"read": 10, "segment": 90})
    progress(_event("segment", 0, 0))  # no total: start of the step
    assert seen[0]["overall"] == pytest.approx(0.1)


def test_long_job_plans_cover_their_reported_stages():
    for plan in (MERGE_PLAN, CONVERSION_PLAN):
        names = {stage for stage, _ in plan}
        assert {"read", "write", "video", "validate", "publish", "register"} <= names


def _shares(plan):
    whole = sum(cost for _, cost in plan)
    return [(stage, cost / whole) for stage, cost in plan]


def test_export_plans_weigh_stages_by_the_frames_they_pass_over():
    # The editor's export of one episode: copying and checking the whole
    # dataset is most of the work, not the one video encoded again.
    single = dict(
        _shares(
            export_plan(
                encoded=1_000, output=300_000, source=300_000, recomputed=0,
                verify_first=False, fast_copy=True, processed=False,
            )
        )
    )
    assert single["video"] < 0.1 < single["validate"]
    # A processed-only batch export encodes its episodes, then the subset
    # writer encodes them again; its checks of the source come first.
    batch = _shares(
        export_plan(
            encoded=90_000, output=90_000, source=600_000, recomputed=0,
            verify_first=True, fast_copy=True, processed=True,
        )
    )
    videos = [share for stage, share in batch if stage == "video"]
    assert len(videos) == 2 and videos[0] == videos[1] and sum(videos) > 0.8
    assert batch[0][0] == "verify" and batch[-1][0] == "register"
    # Decoding the approved cameras from the source copies only the
    # kept cameras that were not approved.
    direct = dict(
        export_plan(
            encoded=90_000, output=120_000, source=600_000, recomputed=0,
            verify_first=True, fast_copy=True, processed=True, direct_decode=True,
        )
    )
    copied = dict(
        export_plan(
            encoded=90_000, output=120_000, source=600_000, recomputed=0,
            verify_first=True, fast_copy=True, processed=True,
        )
    )
    assert direct["copy"] == copied["copy"] / 4 > 0
    # Without fast copy the copy is an unmeasured "publish", then its check.
    slow = [
        stage
        for stage, _ in export_plan(
            encoded=1, output=1, source=1, recomputed=1,
            verify_first=False, fast_copy=False, processed=False,
        )
    ]
    assert slow[:4] == ["preparing", "publish", "verify", "video"]


def test_hashing_reports_bytes_after_each_file(tmp_path):
    (tmp_path / "data").mkdir()
    (tmp_path / "data/a.bin").write_bytes(b"a" * 300)
    (tmp_path / "b.bin").write_bytes(b"b" * 100)
    calls = []
    manifest = dataset_content_manifest(
        tmp_path, on_bytes=lambda done, total: calls.append((done, total))
    )
    assert calls[-1] == (400, 400) and len(calls) == 2
    assert manifest["total_bytes"] == 400


def test_summary_keeps_the_output_episode_count_only_when_it_is_a_number():
    assert summarize_result({"output": {"name": "m", "episodes": 12}}) == {
        "output": {"name": "m", "episodes": 12}
    }
    assert summarize_result({"output": {"name": "m", "episodes": [1, 2]}}) == {
        "output": {"name": "m"}
    }
