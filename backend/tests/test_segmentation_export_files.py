"""Export never re-encodes untouched data and keeps the source codec."""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import av
import numpy as np
import pandas as pd
import pytest
from PIL import Image

from test_trim_source_codec import _source

from datasetui.segmentation.export import write_segmented_videos
from datasetui.segmentation.media import iter_video_arrays
from datasetui.validation.run import validate_dataset_root

FRONT = "observation.images.front"


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _preview(tmp_path: Path, episode: int, video_path: str, start: int) -> tuple[Path, dict]:
    root = tmp_path / f"preview-{episode}"
    keep = np.zeros((64, 64), dtype=np.uint8)
    keep[:, :32] = 255
    for target, mask in (("protect", keep), ("replace", np.zeros_like(keep))):
        (root / target).mkdir(parents=True)
        for index in range(10):
            Image.fromarray(mask).save(root / target / f"{index:06d}.png")
    Image.new("RGB", (64, 64), "black").save(root / "background.png")
    return root, {
        "width": 64,
        "height": 64,
        "fps": 10,
        "frame_count": 10,
        "source": {"video_path": video_path, "start_frame": start, "total_frames": 20},
        "spec": {
            "mode": "object_selection",
            "video_key": FRONT,
            "episode_index": episode,
            "prompts": [{"target": "protect"}],
        },
    }


def _codec(path: Path) -> str:
    with av.open(str(path)) as container:
        return container.streams.video[0].codec_context.name


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_only_selected_episode_is_rewritten_in_source_codec(tmp_path, version):
    source = tmp_path / "source"
    _source(source, version)
    output = tmp_path / "output"
    shutil.copytree(source, output)
    before = {
        path.relative_to(output).as_posix(): _sha(path)
        for path in output.rglob("*")
        if path.is_file()
    }
    if version == "v3.0":
        shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
        selection = _preview(tmp_path, 1, shard, 10)
    else:
        shard = f"videos/chunk-000/{FRONT}/episode_000001.mp4"
        selection = _preview(tmp_path, 1, shard, 0)
    original = list(iter_video_arrays(source / shard))[(10 if version == "v3.0" else 0):][:10]

    [written] = write_segmented_videos(output, [selection], lambda: None)

    changed = {
        name
        for name, digest in before.items()
        if not (output / name).is_file() or _sha(output / name) != digest
    }
    if version == "v3.0":
        new_video = output / f"videos/{FRONT}/chunk-000/file-001.mp4"
        assert written["video_path"] == new_video.relative_to(output).as_posix()
        # The shared shard and every other video byte is untouched.
        assert changed == {"meta/episodes/chunk-000/file-000.parquet"}
        rows = pd.read_parquet(output / "meta/episodes/chunk-000/file-000.parquet")
        moved = rows.set_index("episode_index").loc[1]
        kept = rows.set_index("episode_index").loc[0]
        assert (moved[f"videos/{FRONT}/file_index"], moved[f"videos/{FRONT}/from_timestamp"]) == (1, 0.0)
        assert moved[f"videos/{FRONT}/to_timestamp"] == pytest.approx(1.0)
        assert (kept[f"videos/{FRONT}/file_index"], kept[f"videos/{FRONT}/from_timestamp"]) == (0, 0.0)
    else:
        new_video = output / shard
        assert changed == {shard}
    assert _codec(new_video) in {"libdav1d", "av1", "libaom-av1"}
    frames = list(iter_video_arrays(new_video))
    assert len(frames) == 10
    for frame, source_frame in zip(frames, original):
        assert np.abs(frame[:, 40:].astype(int)).mean() < 6
        assert np.abs(frame[:, :24].astype(int) - source_frame[:, :24].astype(int)).mean() < 6
    # The fixture ships without statistics; everything else must stay as valid
    # as the source, including video decoding and segment coverage.
    report = validate_dataset_root(output, mode="full")
    baseline = validate_dataset_root(source, mode="full")
    codes = lambda value: sorted(issue["code"] for issue in value["issues"])
    assert codes(report) == codes(baseline), json.dumps(report, default=str)[:1500]
    assert {check["id"]: check["status"] for check in report["checks"]}["videos"] == "passed"


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_export_background_colour_replaces_the_approved_background(tmp_path, version):
    """A solid export background overrides each preview's background.png while
    the retained pixels stay the source pixels, so no new previews are needed."""
    source = tmp_path / "source"
    _source(source, version)
    output = tmp_path / "output"
    shutil.copytree(source, output)
    if version == "v3.0":
        shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
        selection = _preview(tmp_path, 1, shard, 10)
        new_video = output / f"videos/{FRONT}/chunk-000/file-001.mp4"
    else:
        shard = f"videos/chunk-000/{FRONT}/episode_000001.mp4"
        selection = _preview(tmp_path, 1, shard, 0)
        new_video = output / shard
    original = list(iter_video_arrays(source / shard))[(10 if version == "v3.0" else 0):][:10]

    write_segmented_videos(output, [selection], lambda: None, background="white")

    frames = list(iter_video_arrays(new_video))
    assert len(frames) == 10
    for frame, source_frame in zip(frames, original):
        assert np.abs(255 - frame[:, 40:].astype(int)).mean() < 6
        assert np.abs(frame[:, :24].astype(int) - source_frame[:, :24].astype(int)).mean() < 6

    with pytest.raises(Exception, match="Unsupported export background"):
        write_segmented_videos(tmp_path / "unused", [selection], lambda: None, background="green")


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_export_edge_margin_replaces_each_preview_margin(tmp_path, version):
    """An export margin replaces the one each preview was approved with, from
    the saved masks: 16 px widens a preview approved without a margin, and 0
    takes away the 16 px another was approved with (the kept half is 0-31)."""
    source = tmp_path / "source"
    _source(source, version)
    if version == "v3.0":
        shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
        start, new_video = 10, f"videos/{FRONT}/chunk-000/file-001.mp4"
    else:
        shard = new_video = f"videos/chunk-000/{FRONT}/episode_000001.mp4"
        start = 0
    original = list(iter_video_arrays(source / shard))[start:][:10]

    for approved, override in ((0, 16), (16, 0)):
        output = tmp_path / f"output-{approved}"
        shutil.copytree(source, output)
        root, manifest = _preview(tmp_path / f"approved-{approved}", 1, shard, start)
        manifest["spec"]["edge_margin_px"] = approved
        write_segmented_videos(
            output, [(root, manifest)], lambda: None, background="white", edge_margin_px=override
        )

        frames = list(iter_video_arrays(output / new_video))
        assert len(frames) == 10
        for frame, source_frame in zip(frames, original):
            band = frame[:, 38:44].astype(int)  # inside 16 px of the kept half
            expected = source_frame[:, 38:44].astype(int) if override else 255
            assert np.abs(band - expected).mean() < 12, (approved, override)
            assert np.abs(255 - frame[:, 56:].astype(int)).mean() < 12


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_processed_only_export_keeps_just_the_segmented_episodes(tmp_path, version, monkeypatch):
    import datasetui.official.operations as official
    from datasetui.dataset_io.source import DatasetSource
    from datasetui.segmentation.export import keep_processed_episodes

    # Batch exports run on the io worker, which has no official LeRobot runtime;
    # this fixture also lacks the official v3 task string index.
    monkeypatch.setattr(official, "enabled", lambda: False)

    source = tmp_path / "source"
    _source(source, version)
    output = tmp_path / "output"
    shutil.copytree(source, output)
    if version == "v3.0":
        selection = _preview(tmp_path, 1, f"videos/{FRONT}/chunk-000/file-000.mp4", 10)
    else:
        selection = _preview(tmp_path, 1, f"videos/chunk-000/{FRONT}/episode_000001.mp4", 0)
    write_segmented_videos(output, [selection], lambda: None)

    keep_processed_episodes(output, [1])

    info = json.loads((output / "meta/info.json").read_text())
    assert info["total_episodes"] == 1 and info["total_frames"] == 10
    kept = DatasetSource(output, info)
    path, start = kept.video_source(0, FRONT, kept.episode(0)[1])
    frames = list(iter_video_arrays(path))[start:start + 10]
    assert len(frames) == 10
    for frame in frames:  # the segmented episode, not the original one
        assert np.abs(frame[:, 40:].astype(int)).mean() < 6
    assert not list(tmp_path.glob("**/.output.processed-*"))
    report = validate_dataset_root(output, mode="full")
    assert {check["id"]: check["status"] for check in report["checks"]}["videos"] == "passed"


def test_processed_only_export_of_v2_with_episode_statistics_needs_no_lerobot_runtime(tmp_path, monkeypatch):
    """The source's per-episode statistics describe unsegmented videos and the io worker
    has no pinned LeRobot runtime: processed-only export recomputes statistics instead."""
    import datasetui.official.operations as official
    from datasetui.segmentation.export import keep_processed_episodes
    from datasetui.statistics.episode import write_episode_statistics

    monkeypatch.setattr(official, "enabled", lambda: False)

    def no_runtime():
        raise AssertionError("the io worker must not need the LeRobot runtime")

    monkeypatch.setattr(official, "require_runtime", no_runtime)
    source = tmp_path / "source"
    _source(source, "v2.1")
    write_episode_statistics(source)
    assert (source / "meta/episodes_stats.jsonl").is_file()
    output = tmp_path / "output"
    shutil.copytree(source, output)
    selection = _preview(tmp_path, 1, f"videos/chunk-000/{FRONT}/episode_000001.mp4", 0)
    write_segmented_videos(output, [selection], lambda: None)

    keep_processed_episodes(output, [1])

    info = json.loads((output / "meta/info.json").read_text())
    assert info["total_episodes"] == 1
    rows = [json.loads(line) for line in (output / "meta/episodes_stats.jsonl").read_text().splitlines() if line.strip()]
    assert [row["episode_index"] for row in rows] == [0]
    assert (output / "meta/stats.json").is_file()


def _blank_tasks(root: Path, version: str) -> None:
    """Make every task string of the fixture empty, as a recording without a prompt."""
    if version == "v3.0":
        pd.DataFrame([{"task_index": 0, "task": ""}]).to_parquet(
            root / "meta/tasks.parquet", index=False
        )
        meta = root / "meta/episodes/chunk-000/file-000.parquet"
        rows = pd.read_parquet(meta)
        rows["tasks"] = [[""] for _ in range(len(rows))]
        rows.to_parquet(meta, index=False)
        return
    tasks = [json.loads(line) for line in (root / "meta/tasks.jsonl").read_text().splitlines() if line.strip()]
    (root / "meta/tasks.jsonl").write_text("".join(json.dumps({**row, "task": ""}) + "\n" for row in tasks))
    episodes = [json.loads(line) for line in (root / "meta/episodes.jsonl").read_text().splitlines() if line.strip()]
    (root / "meta/episodes.jsonl").write_text(
        "".join(json.dumps({**row, "tasks": [""]}) + "\n" for row in episodes)
    )


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_export_refuses_empty_task_strings_before_encoding_unless_overridden(tmp_path, version):
    from datasetui.segmentation.errors import SegmentationError
    from datasetui.segmentation.export import check_export_tasks

    source = tmp_path / "source"
    _source(source, version)
    check_export_tasks(source, [1], {})
    check_export_tasks(source, None, {})
    _blank_tasks(source, version)
    with pytest.raises(SegmentationError, match="task 문장이 비어"):
        check_export_tasks(source, [1], {})
    with pytest.raises(SegmentationError, match=r"2개: 0, 1"):
        check_export_tasks(source, None, {})
    with pytest.raises(SegmentationError):
        check_export_tasks(source, [1], {1: "   "})
    check_export_tasks(source, [1], {1: "Insert the connector"})
    with pytest.raises(SegmentationError, match=r"1개: 0"):
        check_export_tasks(source, None, {1: "Insert the connector"})


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_processed_only_export_applies_task_overrides(tmp_path, version, monkeypatch):
    """A dataset recorded without a prompt gets its task from the episode annotations,
    as a curation recipe with include_annotations would, and then passes the gate."""
    import datasetui.official.operations as official
    from datasetui.dataset_io.source import DatasetSource
    from datasetui.segmentation.export import keep_processed_episodes

    monkeypatch.setattr(official, "enabled", lambda: False)
    source = tmp_path / "source"
    _source(source, version)
    _blank_tasks(source, version)
    output = tmp_path / "output"
    shutil.copytree(source, output)
    if version == "v3.0":
        selection = _preview(tmp_path, 1, f"videos/{FRONT}/chunk-000/file-000.mp4", 10)
    else:
        selection = _preview(tmp_path, 1, f"videos/chunk-000/{FRONT}/episode_000001.mp4", 0)
    write_segmented_videos(output, [selection], lambda: None)

    keep_processed_episodes(
        output,
        [1],
        annotations={1: {"revision": 1, "task_override": "Insert the connector", "atoms": []}},
    )

    info = json.loads((output / "meta/info.json").read_text())
    kept = DatasetSource(output, info)
    assert info["total_episodes"] == 1
    assert set(kept.tasks.values()) == {"Insert the connector"}
    data, _ = kept.episode(0)
    assert {kept.tasks[int(i)] for i in data["task_index"].unique()} == {"Insert the connector"}
    report = validate_dataset_root(output, mode="full")
    assert "metadata_schema_invalid" not in {issue["code"] for issue in report["issues"]}, report["issues"]


def test_gate_failure_message_names_the_failed_checks():
    from datasetui.segmentation.export import gate_failure_message

    full = {"issues": [{"severity": "FAIL", "code": "a", "message": "Task descriptions must be nonempty strings"}, {"severity": "WARN", "code": "w", "message": "ignored"}]}
    gate = {"issues": [{"severity": "FAIL", "code": "a", "message": "Task descriptions must be nonempty strings"}, {"severity": "FAIL", "code": "b", "message": "Episode contains no frames", "episode_index": 3}]}
    assert gate_failure_message(full, gate) == (
        "Segmented dataset failed the export gate: Task descriptions must be nonempty strings; "
        "Episode contains no frames (episode 3)"
    )
    assert gate_failure_message({"issues": []}) == "Segmented dataset failed the export gate"


def _tree(root: Path) -> dict[str, str]:
    return {
        path.relative_to(root).as_posix(): _sha(path)
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_processed_only_copy_holds_what_the_subset_writer_reads(tmp_path, version, monkeypatch):
    """Copying only meta, top-level files and the kept episodes' data and
    videos gives the same processed-only dataset as a full copy."""
    import datasetui.official.operations as official
    from datasetui.content_integrity import copy_verified_files, dataset_content_manifest
    from datasetui.segmentation.export import keep_processed_episodes, processed_episode_files

    monkeypatch.setattr(official, "enabled", lambda: False)
    source = tmp_path / "source"
    _source(source, version)
    files = dataset_content_manifest(source, include_files=True)["files"]
    subset = processed_episode_files(source, list(files), [1])
    if version == "v3.0":
        shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
        selection = _preview(tmp_path, 1, shard, 10)
        # Both episodes share every shard, so all of them are needed.
        assert sorted(subset) == sorted(files)
    else:
        shard = f"videos/chunk-000/{FRONT}/episode_000001.mp4"
        selection = _preview(tmp_path, 1, shard, 0)
        left_out = sorted(set(files) - set(subset))
        assert left_out == sorted(
            [
                "data/chunk-000/episode_000000.parquet",
                f"videos/chunk-000/{FRONT}/episode_000000.mp4",
                "videos/chunk-000/observation.images.left/episode_000000.mp4",
            ]
        )
        assert all(name.startswith(("data/", "videos/")) for name in left_out)
    full, partial = tmp_path / "full", tmp_path / "partial"
    shutil.copytree(source, full)
    copy_verified_files(source, partial, {name: files[name] for name in subset})
    for output in (full, partial):
        write_segmented_videos(output, [selection], lambda: None)
        keep_processed_episodes(output, [1])
    assert _tree(partial) == _tree(full)


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_image_statistics_decode_each_camera_video_once(tmp_path, version, monkeypatch):
    """The global and per-episode statistics of the per-episode passes,
    from one decode per video file of each rewritten camera."""
    import datasetui.segmentation.export as export
    from datasetui.dataset_io.source import DatasetSource
    from datasetui.statistics.episode import write_episode_statistics

    source = tmp_path / "source"
    _source(source, version)
    if version == "v2.1":
        write_episode_statistics(source)
    dataset = DatasetSource(source, json.loads((source / "meta/info.json").read_text()))
    per_episode = []
    for index in range(2):
        data, metadata = dataset.episode(index)
        path, start = dataset.video_source(index, FRONT, metadata)
        per_episode.append(export._image_stats([path], ranges={path: [(start, len(data))]}))
    decoded = []
    original = export.iter_video_arrays

    def counted(path):
        decoded.append(path)
        return original(path)

    monkeypatch.setattr(export, "iter_video_arrays", counted)
    events = []
    export._update_image_statistics(
        source, [(FRONT, 0), (FRONT, 1)], on_progress=events.append
    )
    assert len(decoded) == (1 if version == "v3.0" else 2)
    stats = json.loads((source / "meta/stats.json").read_text())
    assert stats[FRONT] == export._aggregate_image_stats(per_episode)
    if version == "v2.1":
        rows = [
            json.loads(line)
            for line in (source / "meta/episodes_stats.jsonl").read_text().splitlines()
            if line.strip()
        ]
        assert [row["stats"][FRONT] for row in rows] == per_episode
    assert events[-1]["stage"] == "statistics"
    assert events[-1]["completed"] == events[-1]["total"] == 20


def test_processed_only_copy_of_v3_with_one_shard_per_episode(tmp_path, monkeypatch):
    """A segmented episode gets the next free v3 slot of the copy, which differs
    between a full and a partial copy; the subset writer renumbers the files."""
    import datasetui.official.operations as official
    from test_trim_source_codec import CAMERAS, _encode

    from datasetui.content_integrity import copy_verified_files, dataset_content_manifest
    from datasetui.segmentation.export import keep_processed_episodes, processed_episode_files

    monkeypatch.setattr(official, "enabled", lambda: False)
    source = tmp_path / "source"
    _source(source, "v3.0")
    values = [20 + i * 8 for i in range(20)]
    for key, codec in CAMERAS.items():
        for episode in range(2):
            _encode(
                source / f"videos/{key}/chunk-000/file-{episode:03d}.mp4",
                codec,
                values[episode * 10 : episode * 10 + 10],
            )
    meta = source / "meta/episodes/chunk-000/file-000.parquet"
    rows = pd.read_parquet(meta)
    for key in CAMERAS:
        rows[f"videos/{key}/file_index"] = [0, 1]
        rows[f"videos/{key}/from_timestamp"] = [0.0, 0.0]
        rows[f"videos/{key}/to_timestamp"] = [1.0, 1.0]
    rows.to_parquet(meta, index=False)
    files = dataset_content_manifest(source, include_files=True)["files"]
    subset = processed_episode_files(source, list(files), [0])
    assert sorted(set(files) - set(subset)) == [
        f"videos/{key}/chunk-000/file-001.mp4" for key in sorted(CAMERAS)
    ]
    selection = _preview(tmp_path, 0, f"videos/{FRONT}/chunk-000/file-000.mp4", 0)
    full, partial = tmp_path / "full", tmp_path / "partial"
    shutil.copytree(source, full)
    copy_verified_files(source, partial, {name: files[name] for name in subset})
    slots = {}
    for output in (full, partial):
        [written] = write_segmented_videos(output, [selection], lambda: None)
        slots[output.name] = written["file_index"]
        keep_processed_episodes(output, [0])
    assert slots == {"full": 2, "partial": 1}
    assert _tree(partial) == _tree(full)


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
def test_processed_only_direct_decode_matches_the_full_copy(tmp_path, version, monkeypatch):
    """An approved camera is decoded from the source itself, so its
    original video is not copied; the dataset is the one a full copy gives
    and the source is left as it was."""
    import datasetui.official.operations as official
    from datasetui.content_integrity import copy_verified_files, dataset_content_manifest
    from datasetui.segmentation.export import keep_processed_episodes, processed_episode_files

    monkeypatch.setattr(official, "enabled", lambda: False)
    source = tmp_path / "source"
    _source(source, version)
    original = _tree(source)
    files = dataset_content_manifest(source, include_files=True)["files"]
    subset = processed_episode_files(source, list(files), [1], frozenset({(1, FRONT)}))
    if version == "v3.0":
        shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
        selection = _preview(tmp_path, 1, shard, 10)
        # The other camera's shard is still read by the subset writer.
        assert sorted(set(files) - set(subset)) == [shard]
    else:
        shard = f"videos/chunk-000/{FRONT}/episode_000001.mp4"
        selection = _preview(tmp_path, 1, shard, 0)
        assert sorted(set(files) - set(subset)) == sorted(
            [
                "data/chunk-000/episode_000000.parquet",
                f"videos/chunk-000/{FRONT}/episode_000000.mp4",
                "videos/chunk-000/observation.images.left/episode_000000.mp4",
                shard,
            ]
        )
    full, direct = tmp_path / "full", tmp_path / "direct"
    shutil.copytree(source, full)
    copy_verified_files(source, direct, {name: files[name] for name in subset})
    write_segmented_videos(full, [selection], lambda: None)
    write_segmented_videos(direct, [selection], lambda: None, source_root=source)
    for output in (full, direct):
        keep_processed_episodes(output, [1])
    assert _tree(direct) == _tree(full)
    assert _tree(source) == original


def test_direct_decode_of_v3_with_one_shard_per_episode(tmp_path, monkeypatch):
    """The approved episode's own shard is not copied: its segmented video
    takes that free slot and the subset writer renumbers it."""
    import datasetui.official.operations as official
    from test_trim_source_codec import CAMERAS, _encode

    from datasetui.content_integrity import copy_verified_files, dataset_content_manifest
    from datasetui.segmentation.export import keep_processed_episodes, processed_episode_files

    monkeypatch.setattr(official, "enabled", lambda: False)
    source = tmp_path / "source"
    _source(source, "v3.0")
    values = [20 + i * 8 for i in range(20)]
    for key, codec in CAMERAS.items():
        for episode in range(2):
            _encode(
                source / f"videos/{key}/chunk-000/file-{episode:03d}.mp4",
                codec,
                values[episode * 10 : episode * 10 + 10],
            )
    meta = source / "meta/episodes/chunk-000/file-000.parquet"
    rows = pd.read_parquet(meta)
    for key in CAMERAS:
        rows[f"videos/{key}/file_index"] = [0, 1]
        rows[f"videos/{key}/from_timestamp"] = [0.0, 0.0]
        rows[f"videos/{key}/to_timestamp"] = [1.0, 1.0]
    rows.to_parquet(meta, index=False)
    files = dataset_content_manifest(source, include_files=True)["files"]
    subset = processed_episode_files(source, list(files), [0], frozenset({(0, FRONT)}))
    assert sorted(set(files) - set(subset)) == sorted(
        [f"videos/{FRONT}/chunk-000/file-000.mp4"]
        + [f"videos/{key}/chunk-000/file-001.mp4" for key in CAMERAS]
    )
    selection = _preview(tmp_path, 0, f"videos/{FRONT}/chunk-000/file-000.mp4", 0)
    full, direct = tmp_path / "full", tmp_path / "direct"
    shutil.copytree(source, full)
    copy_verified_files(source, direct, {name: files[name] for name in subset})
    [in_full] = write_segmented_videos(full, [selection], lambda: None)
    [in_direct] = write_segmented_videos(
        direct, [selection], lambda: None, source_root=source
    )
    assert (in_full["file_index"], in_direct["file_index"]) == (2, 0)
    for output in (full, direct):
        keep_processed_episodes(output, [0])
    assert _tree(direct) == _tree(full)


@pytest.mark.parametrize("version", ["v3.0", "v2.1"])
@pytest.mark.parametrize("episodes", [[1], [0, 1]])
def test_export_seek_writes_the_same_videos(tmp_path, version, episodes):
    """Decoding each approved range from the keyframe before it gives
    the same segmented videos as decoding the shared video from frame 0."""
    source = tmp_path / "source"
    _source(source, version)
    selections = [
        _preview(
            tmp_path,
            episode,
            f"videos/{FRONT}/chunk-000/file-000.mp4"
            if version == "v3.0"
            else f"videos/chunk-000/{FRONT}/episode_{episode:06d}.mp4",
            episode * 10 if version == "v3.0" else 0,
        )
        for episode in episodes
    ]
    outputs = {}
    for seek in (True, False):
        output = tmp_path / f"output-{seek}"
        shutil.copytree(source, output)
        write_segmented_videos(output, selections, lambda: None, seek=seek)
        outputs[seek] = _tree(output)
    assert outputs[True] == outputs[False]


def test_export_seek_check_failing_after_frames_starts_the_video_over(tmp_path, monkeypatch):
    """A seek check that fails after frames were encoded drops those files and
    encodes the video again from a decode from frame 0."""
    from datasetui.segmentation import media

    source = tmp_path / "source"
    _source(source, "v3.0")
    shard = f"videos/{FRONT}/chunk-000/file-000.mp4"
    selections = [_preview(tmp_path, 0, shard, 0), _preview(tmp_path, 1, shard, 10)]
    plain = tmp_path / "plain"
    shutil.copytree(source, plain)
    write_segmented_videos(plain, selections, lambda: None)
    real = media._range_frames_from_keyframes
    given = []

    def failing(path, ranges):
        for item in real(path, ranges):
            if len(given) == 13:  # into the second episode's range
                raise media._SeekMismatch
            given.append(item[0])
            yield item

    monkeypatch.setattr(media, "_range_frames_from_keyframes", failing)
    output = tmp_path / "output"
    shutil.copytree(source, output)
    events = []
    written = write_segmented_videos(
        output, selections, lambda: None, on_progress=events.append, seek=True
    )
    assert given == list(range(13))
    assert [item["frames"] for item in written] == [10, 10]
    assert _tree(output) == _tree(plain)
    assert events[-1]["completed"] == events[-1]["total"] == 20
