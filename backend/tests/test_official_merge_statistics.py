"""Merge must retain upstream statistics without a second data/video pass."""

import json
from types import SimpleNamespace

import pandas as pd
import pytest

from datasetui.official import operations


def test_only_merge_uses_official_aggregated_statistics():
    merge = operations.provenance("merge_datasets")
    assert merge["statistics_policy"] == "lerobot-official-aggregate-v1"
    assert (
        operations.provenance("split_dataset")["statistics_policy"]
        == "lerobot-official-aggregate-v1"
    )


def test_merge_retains_official_global_and_episode_stats(tmp_path, monkeypatch):
    from datasetui import output_metadata
    from datasetui.statistics import output as output_statistics
    from datasetui.merge import schema as merge_schema

    sources = []
    for name in ("first", "second"):
        root = tmp_path / name
        (root / "meta").mkdir(parents=True)
        (root / "meta/info.json").write_text(json.dumps({"features": {}}))
        (root / "original.mp4").write_bytes(name.encode())
        sources.append(SimpleNamespace(root=root))
    before = [operations.inventory(source.root) for source in sources]
    destination = tmp_path / "merged"
    # Deliberately unlike exact merged quantiles: do not silently overwrite them.
    stats_bytes = b'{"action":{"q01":[-100],"q99":[100]}}\n'
    episode_bytes = b"official episode metadata sentinel"
    calls = []

    def official_merge(loaded, repo_id, *, output_dir, **options):
        calls.append(options)
        (output_dir / "meta/episodes").mkdir(parents=True)
        (output_dir / "data").mkdir()
        (output_dir / "meta/info.json").write_text(
            json.dumps({"features": {}}), encoding="utf-8"
        )
        (output_dir / "meta/stats.json").write_bytes(stats_bytes)
        pd.DataFrame({"sentinel": [episode_bytes]}).to_parquet(
            output_dir / "meta/episodes/file.parquet", index=False
        )
        pd.DataFrame({"index": [0]}).to_parquet(
            output_dir / "data/file.parquet", index=False
        )
        for index, source in enumerate(sources):
            (output_dir / f"video-{index}.mp4").write_bytes(
                (source.root / "original.mp4").read_bytes()
            )
        return [None] * 4

    def forbid_recomputation(*args, **kwargs):
        pytest.fail("official merge must not recompute dataset/episode statistics")

    monkeypatch.setattr(
        operations,
        "require_runtime",
        lambda: (object, SimpleNamespace(merge_datasets=official_merge)),
    )
    monkeypatch.setattr(
        operations,
        "_load_source",
        lambda *args: SimpleNamespace(
            meta=SimpleNamespace(robot_type="rby1", episodes=[{"length": 2}])
        ),
    )
    monkeypatch.setattr(
        merge_schema, "inspect_compatible_data_schema", lambda roots: None
    )
    monkeypatch.setattr(
        merge_schema, "restore_merged_data_schema", lambda **kwargs: {"unchanged": True}
    )
    monkeypatch.setattr(output_metadata, "copy_modality_metadata", lambda *args: None)
    monkeypatch.setattr(
        output_statistics, "write_output_statistics", forbid_recomputation
    )
    result = operations._merge_private(
        sources=sources, destination=destination, robot_type="rby1"
    )

    assert calls == [{"concatenate_videos": False, "concatenate_data": False}]
    assert (destination / "meta/stats.json").read_bytes() == stats_bytes
    assert pd.read_parquet(destination / "meta/episodes/file.parquet").iloc[0][
        "sentinel"
    ] == episode_bytes
    marker = json.loads(
        (destination / "meta/datasetui_provenance.json").read_text(encoding="utf-8")
    )
    assert marker["official_function"] == "merge_datasets"
    assert [operations.inventory(source.root) for source in sources] == before
    assert result["processing"]["statistics_policy"] == "lerobot-official-aggregate-v1"
    assert len(result["lineage"]) == 2


def _merge_with_videos(tmp_path, monkeypatch, *, on_progress=None):
    """An official merge whose sources hold videos/ files the fake pinned
    merge copies byte for byte, as concatenate_videos=False does."""
    from datasetui import output_metadata
    from datasetui.merge import schema as merge_schema

    sources = []
    for name in ("first", "second"):
        root = tmp_path / name
        (root / "meta").mkdir(parents=True)
        (root / "meta/info.json").write_text(json.dumps({"features": {}}))
        (root / "videos/cam").mkdir(parents=True)
        (root / "videos/cam/file-000.mp4").write_bytes(name.encode() * 1000)
        sources.append(SimpleNamespace(root=root))

    def official_merge(loaded, repo_id, *, output_dir, **options):
        (output_dir / "meta/episodes").mkdir(parents=True)
        (output_dir / "data").mkdir()
        (output_dir / "videos/cam").mkdir(parents=True)
        (output_dir / "meta/info.json").write_text(json.dumps({"features": {}}))
        (output_dir / "meta/stats.json").write_text("{}")
        pd.DataFrame({"x": [1]}).to_parquet(
            output_dir / "meta/episodes/file.parquet", index=False
        )
        pd.DataFrame({"index": [0]}).to_parquet(
            output_dir / "data/file.parquet", index=False
        )
        for index, source in enumerate(sources):
            (output_dir / f"videos/cam/file-{index:03d}.mp4").write_bytes(
                (source.root / "videos/cam/file-000.mp4").read_bytes()
            )
        return [None] * 4

    monkeypatch.setattr(
        operations,
        "require_runtime",
        lambda: (object, SimpleNamespace(merge_datasets=official_merge)),
    )
    monkeypatch.setattr(
        operations,
        "_load_source",
        lambda *args: SimpleNamespace(
            meta=SimpleNamespace(robot_type="rby1", episodes=[{"length": 2}])
        ),
    )
    monkeypatch.setattr(merge_schema, "inspect_compatible_data_schema", lambda roots: None)
    monkeypatch.setattr(
        merge_schema, "restore_merged_data_schema", lambda **kwargs: {"unchanged": True}
    )
    monkeypatch.setattr(output_metadata, "copy_modality_metadata", lambda *args: None)
    destination = tmp_path / "merged"
    operations._merge_private(
        sources=sources, destination=destination, robot_type="rby1", on_progress=on_progress
    )
    return sources, destination


@pytest.mark.parametrize("reuse", [True, False])
def test_merged_videos_are_read_once_for_the_check_and_the_record(
    tmp_path, monkeypatch, reuse
):
    """The provenance record reuses the digests the check of the
    merged videos took (DATASETUI_PRIVATE_SOURCE_STAT_CHECK); off, it reads
    them again."""
    import datasetui.content_integrity as content_integrity

    monkeypatch.setenv("DATASETUI_PRIVATE_SOURCE_STAT_CHECK", "1" if reuse else "0")
    original = content_integrity.hash_regular_file
    reads: list[str] = []

    def counting(path):
        reads.append(str(path))
        return original(path)

    monkeypatch.setattr(content_integrity, "hash_regular_file", counting)
    _, destination = _merge_with_videos(tmp_path, monkeypatch)
    outputs = sorted(str(path) for path in destination.rglob("*.mp4"))
    assert len(outputs) == 2
    assert sorted(path for path in reads if path in outputs) == sorted(
        outputs * (1 if reuse else 2)
    )
    marker = json.loads((destination / "meta/datasetui_provenance.json").read_text())
    # The record holds the videos' digests either way.
    assert marker["videos_sha256"] == operations.video_digest(destination)


def test_the_pinned_merge_and_the_video_check_report_bytes(tmp_path, monkeypatch):
    events: list[dict] = []
    sources, destination = _merge_with_videos(
        tmp_path, monkeypatch, on_progress=events.append
    )
    source_bytes = sum(
        path.stat().st_size
        for source in sources
        for path in source.root.rglob("*")
        if path.is_file()
    )
    written = [event for event in events if event["stage"] == "write" and event["total"]]
    # Measured against the private sources' size once the merge returns.
    assert written and written[-1]["unit"] == "bytes"
    assert written[-1]["total"] == source_bytes
    assert 0 < written[-1]["completed"] <= source_bytes
    video = [event for event in events if event["stage"] == "video"]
    video_bytes = sum(path.stat().st_size for path in destination.rglob("*.mp4"))
    assert video[-1]["completed"] == video[-1]["total"] == video_bytes


def test_written_bytes_are_measured_while_the_block_runs(tmp_path, monkeypatch):
    import time

    monkeypatch.setattr(operations, "WRITTEN_BYTES_SECONDS", 0.01)
    root = tmp_path / "output"
    events: list[dict] = []
    with operations._written_bytes_progress(events.append, root, 100, "merge"):
        root.mkdir()
        (root / "part").write_bytes(b"x" * 40)
        deadline = time.monotonic() + 5
        while not any(event["completed"] == 40 for event in events):
            assert time.monotonic() < deadline, "no measurement while the block ran"
            time.sleep(0.01)
        (root / "more").write_bytes(b"y" * 80)
    # Once more when it returns, never above the expected total.
    assert events[-1]["completed"] == 100 and events[-1]["total"] == 100
    assert all(event["stage"] == "write" and event["unit"] == "bytes" for event in events)


def test_a_failing_report_stops_the_measuring_and_reaches_the_job(
    tmp_path, monkeypatch
):
    import time

    from datasetui.job_cancellation import JobCancellationRequested

    monkeypatch.setattr(operations, "WRITTEN_BYTES_SECONDS", 0.01)
    calls: list[int] = []

    def cancelled(event):
        calls.append(event["completed"])
        raise JobCancellationRequested("job")

    root = tmp_path / "output"
    root.mkdir()
    with pytest.raises(JobCancellationRequested):
        with operations._written_bytes_progress(cancelled, root, 10, "merge"):
            deadline = time.monotonic() + 5
            while not calls:
                assert time.monotonic() < deadline
                time.sleep(0.01)
            time.sleep(0.05)
            # The measuring thread stopped at its first failure.
            assert len(calls) == 1
    # The report after the block raised it in the job's own thread.
    assert len(calls) == 2


def test_a_subset_from_a_held_copy_makes_no_copy_of_its_own(tmp_path, monkeypatch):
    """An output split from a protected copy the caller holds open
    (a Train/Eval pair) does not copy the source again."""
    from datasetui.official import sources as official_sources

    source = tmp_path / "source"
    source.mkdir()
    held = tmp_path / "held"
    held.mkdir()
    monkeypatch.setattr(
        official_sources,
        "private_sources",
        lambda *args, **kwargs: pytest.fail("copied the source again"),
    )
    seen = []
    monkeypatch.setattr(
        operations,
        "_subset_private",
        lambda *, source, destination, source_indices, on_progress: seen.append(
            (source.root, destination, source_indices)
        )
        or {"lineage": []},
    )
    destination = tmp_path / "out/eval"
    destination.parent.mkdir()
    result = operations.write_official_subset(
        source=SimpleNamespace(root=source),
        destination=destination,
        source_indices=[1],
        private_root=held,
    )
    assert result == {"lineage": []} and seen == [(held, destination, [1])]
