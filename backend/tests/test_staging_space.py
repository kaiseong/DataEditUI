"""Staging free-space admission for whole-dataset copies."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from dataclasses import replace
from pathlib import Path

import pytest

from datasetui.curation import materialize
from datasetui.database import Database
from datasetui.datasets import inspect_dataset
from datasetui.merge import job as merge_job
from datasetui.merge.job import merge_datasets
from datasetui.staging_space import (
    HF_IMPORT_DOWNLOADS_DIRECTORY,
    RESERVATIONS_DIRECTORY,
    StagingSpaceError,
    release_staging_space,
    reserve_staging_space,
    tree_bytes,
)
from datasetui.tasks import _public_failure
from test_curation_publish_together import _official_split_job, _run, _split_job
from test_transforms import _settings, _write_v21
from test_trim_source_codec import _source

GIB = 1024**3


@pytest.fixture
def disk(monkeypatch):
    """Pretend the staging disk has ``disk.free`` bytes free."""

    class Disk:
        free = 100 * GIB

    monkeypatch.setattr(
        "datasetui.staging_space.shutil.disk_usage",
        lambda _path: type("Usage", (), {"free": Disk.free})(),
    )
    return Disk


def _reservations(settings) -> list[Path]:
    return sorted((settings.staging_root / RESERVATIONS_DIRECTORY).glob("*.json"))


def test_reservation_fails_fast_with_the_numbers(tmp_path, disk):
    settings = replace(_settings(tmp_path), staging_min_free_bytes=2 * GIB)
    disk.free = 10 * GIB
    with pytest.raises(StagingSpaceError) as error:
        reserve_staging_space(settings, path=tmp_path / "out", required_bytes=9 * GIB)
    message = str(error.value)
    assert "약 9.0 GiB가 필요" in message
    assert "8.0 GiB만 쓸 수 있습니다" in message
    assert "남은 공간 10.0 GiB" in message
    assert _reservations(settings) == []
    assert _public_failure(error.value) == ("staging_space", message)

    reservation = reserve_staging_space(
        settings, path=tmp_path / "out", required_bytes=8 * GIB
    )
    assert len(_reservations(settings)) == 1
    release_staging_space(reservation)
    assert _reservations(settings) == []


def test_running_reservations_count_only_what_they_still_have_to_write(tmp_path, disk):
    settings = replace(_settings(tmp_path), staging_min_free_bytes=0)
    disk.free = 10 * GIB
    first_output = tmp_path / "first"
    first_output.mkdir()
    (first_output / "part.bin").write_bytes(b"x" * 1024)
    first = reserve_staging_space(settings, path=first_output, required_bytes=6 * GIB)
    # 6 GiB minus the 1 KiB already written stay promised to the first job.
    with pytest.raises(StagingSpaceError, match="다른 작업 1개"):
        reserve_staging_space(settings, path=tmp_path / "second", required_bytes=5 * GIB)
    second = reserve_staging_space(
        settings, path=tmp_path / "second", required_bytes=4 * GIB - 1024
    )
    release_staging_space(first)
    release_staging_space(second)
    assert _reservations(settings) == []


def test_a_resumed_download_needs_room_only_for_the_rest(tmp_path, disk):
    """Bytes a kept download already holds are on the disk (not free),
    so only the rest must fit; other jobs still see the whole reservation
    minus what is written."""
    settings = replace(_settings(tmp_path), staging_min_free_bytes=0)
    disk.free = 4 * GIB
    with pytest.raises(StagingSpaceError, match="약 6.0 GiB가 필요"):
        reserve_staging_space(settings, path=tmp_path / "hf", required_bytes=6 * GIB)
    resumed = reserve_staging_space(
        settings, path=tmp_path / "hf", required_bytes=6 * GIB, written_bytes=3 * GIB
    )
    recorded = json.loads(_reservations(settings)[0].read_text())
    assert recorded["bytes"] == 6 * GIB
    release_staging_space(resumed)


def test_shortage_names_hugging_face_downloads_no_job_writes(tmp_path, disk):
    """Downloads kept for a later try hold space that no job
    shows; a shortage message names their size and folder, but not the
    folders a running import (or the job asking) writes."""
    settings = replace(_settings(tmp_path), staging_min_free_bytes=0)
    disk.free = 1 * GIB
    downloads = settings.staging_root / HF_IMPORT_DOWNLOADS_DIRECTORY
    sizes = {"kept-a": 3 * GIB, "kept-b": 2 * GIB, "running": GIB, "own": GIB}
    for name in (*sizes, "empty"):
        (downloads / name).mkdir(parents=True)
    tree_sizes = {downloads / name: size for name, size in sizes.items()}
    running = reserve_staging_space(
        settings, path=downloads / "running", required_bytes=GIB // 2
    )
    original_tree_bytes = tree_bytes

    def fake_tree_bytes(root: Path) -> int:
        return tree_sizes.get(root, 0) or original_tree_bytes(root)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("datasetui.staging_space.tree_bytes", fake_tree_bytes)
        with pytest.raises(StagingSpaceError) as error:
            reserve_staging_space(
                settings, path=downloads / "own", required_bytes=2 * GIB
            )
    message = str(error.value)
    # kept-a and kept-b; not the running import, the job's own folder or an
    # empty folder.
    assert f"다운로드 2개가 5.0 GiB를 차지합니다({downloads})" in message
    assert message.endswith("관리자에게 공간 확보를 요청하세요.")
    release_staging_space(running)

    elsewhere = replace(settings, staging_root=tmp_path / "other-staging")
    with pytest.raises(StagingSpaceError) as error:
        reserve_staging_space(elsewhere, path=tmp_path / "out", required_bytes=2 * GIB)
    assert "Hugging Face" not in str(error.value)


def test_reservation_of_a_killed_worker_is_ignored_and_removed(tmp_path, disk):
    settings = replace(_settings(tmp_path), staging_min_free_bytes=0)
    disk.free = 10 * GIB
    script = textwrap.dedent(
        f"""
        import os
        from pathlib import Path
        from datasetui.config import Settings
        from datasetui.staging_space import reserve_staging_space
        reserve_staging_space(
            Settings.from_env(), path=Path({str(tmp_path / "dead")!r}), required_bytes=1
        )
        os._exit(0)  # no release, like a worker killed mid-copy
        """
    )
    environment = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join(sys.path),
        "DATASETUI_STAGING_ROOT": str(settings.staging_root),
        "DATASETUI_STAGING_MIN_FREE_GIB": "0",
    }
    subprocess.run([sys.executable, "-c", script], check=True, env=environment)
    leftover = _reservations(settings)
    assert len(leftover) == 1
    assert json.loads(leftover[0].read_text())["bytes"] == 1

    reservation = reserve_staging_space(
        settings, path=tmp_path / "next", required_bytes=10 * GIB
    )
    assert leftover[0].exists() is False
    release_staging_space(reservation)


def test_check_can_be_turned_off(tmp_path, disk, monkeypatch):
    monkeypatch.setenv("DATASETUI_STAGING_SPACE_CHECK", "0")
    monkeypatch.setenv("DATASETUI_STAGING_ROOT", str(tmp_path / "staging"))
    from datasetui.config import Settings

    settings = Settings.from_env()
    assert settings.staging_space_check is False
    disk.free = 0
    assert reserve_staging_space(settings, path=tmp_path, required_bytes=GIB) is None
    walks: list[Path] = []

    def size() -> int:
        walks.append(tmp_path)
        return GIB

    # The size (a walk of the source tree) is not computed with the check off.
    assert reserve_staging_space(settings, path=tmp_path, required_bytes=size) is None
    assert walks == []
    monkeypatch.setenv("DATASETUI_STAGING_SPACE_CHECK", "1")
    monkeypatch.setenv("DATASETUI_STAGING_MIN_FREE_GIB", "0.5")
    enabled = Settings.from_env()
    assert enabled.staging_min_free_bytes == GIB // 2
    disk.free = 10 * GIB
    reservation = reserve_staging_space(enabled, path=tmp_path, required_bytes=size)
    assert walks == [tmp_path]
    assert len(_reservations(enabled)) == 1
    release_staging_space(reservation)


def test_tree_bytes_counts_regular_files_only(tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "a" / "one.bin").write_bytes(b"1" * 10)
    (tmp_path / "two.bin").write_bytes(b"2" * 5)
    (tmp_path / "link.bin").symlink_to(tmp_path / "two.bin")
    assert tree_bytes(tmp_path) == 15
    assert tree_bytes(tmp_path / "missing") == 0


def _merge_job(tmp_path: Path, settings, write=_write_v21):
    write(settings.nas_root / "raw/lab/first")
    write(settings.nas_root / "raw/lab/second")
    database = Database(settings.database_path)
    database.initialize()
    candidates = [
        inspect_dataset(
            area_root=settings.nas_root / "raw", storage_area="raw", relative_path=path
        ).as_record()
        for path in ("lab/first", "lab/second")
    ]
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw", records=candidates, scan_generation=generation
    )
    profile = database.create_profile("Merge operator")
    payload = {
        "sources": [
            {"id": item["id"], "fingerprint": item["fingerprint"]}
            for item in database.list_datasets()
        ],
        "output_name": "merged-pick",
        "robot_type": "rby1-combined",
    }
    job, _ = database.create_job(
        kind="datasets.merge",
        queue_name="cpu",
        profile_id=profile["id"],
        payload=payload,
        idempotency_key="merge-space",
    )
    database.claim_job(job["id"], worker_id="merge-worker", lease_seconds=120)
    return database, payload, job["id"]


def test_merge_without_space_fails_before_writing_and_leaves_nothing(tmp_path):
    settings = replace(_settings(tmp_path), staging_min_free_bytes=1 << 62)
    database, payload, job_id = _merge_job(tmp_path, settings)
    with pytest.raises(StagingSpaceError, match="작업 공간\\(staging\\) 부족"):
        merge_datasets(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job_id,
            worker_id="merge-worker",
        )
    assert not (settings.nas_root / "derived/merged-pick").exists()
    assert list((settings.staging_root / "merge").iterdir()) == []
    assert _reservations(settings) == []


def test_merge_does_not_walk_the_sources_with_the_check_off(tmp_path, monkeypatch):
    settings = replace(_settings(tmp_path), staging_space_check=False)
    database, payload, job_id = _merge_job(tmp_path, settings)

    def walk(_root: Path) -> int:
        raise AssertionError("the NAS source walk runs only for the space check")

    monkeypatch.setattr("datasetui.merge.job.tree_bytes", walk)
    merge_datasets(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job_id,
        worker_id="merge-worker",
    )
    assert (settings.nas_root / "derived/merged-pick/meta/info.json").is_file()
    assert not (settings.staging_root / RESERVATIONS_DIRECTORY).exists()


def test_merge_releases_its_reservation(tmp_path):
    settings = _settings(tmp_path)
    database, payload, job_id = _merge_job(tmp_path, settings)
    merge_datasets(
        database=database,
        settings=settings,
        payload=payload,
        job_id=job_id,
        worker_id="merge-worker",
    )
    assert (settings.nas_root / "derived/merged-pick/meta/info.json").is_file()
    assert _reservations(settings) == []


@pytest.mark.parametrize("nas", [True, False])
@pytest.mark.parametrize("kind", ["merge", "split"])
def test_the_output_is_published_with_a_reservation_on_one_disk_only(
    tmp_path, monkeypatch, kind, nas
):
    """LeRobot's copies are gone by then. The copy to derived/ needs their room
    if it goes to the staging disk; else other jobs may use it."""
    if nas:
        monkeypatch.setattr(
            "datasetui.staging_space._datasets_on_staging_disk", lambda _settings: False
        )
    reserved = []

    def watch(module, name, settings):
        publish = getattr(module, name)

        def publishing(**kwargs):
            reserved.append(len(_reservations(settings)))
            return publish(**kwargs)

        monkeypatch.setattr(module, name, publishing)

    if kind == "merge":
        settings = _settings(tmp_path)
        database, payload, job_id = _merge_job(tmp_path, settings)
        watch(merge_job, "publish_output", settings)
        merge_datasets(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job_id,
            worker_id="merge-worker",
        )
    else:
        settings, database, payload, record = _official_split_job(tmp_path, monkeypatch)
        watch(materialize, "publish_outputs", settings)
        _run(settings, database, payload, record)
    assert reserved == [0 if nas else 1]
    assert _reservations(settings) == []


@pytest.mark.parametrize("lerobot", [True, False])
def test_a_merge_by_lerobot_needs_room_for_copies_of_the_sources(
    tmp_path, monkeypatch, disk, lerobot
):
    settings = replace(_settings(tmp_path), staging_min_free_bytes=0)
    database, payload, job_id = _merge_job(
        tmp_path, settings, lambda root: _source(root, "v3.0")
    )
    payload["robot_type"] = "rby1"
    monkeypatch.setattr(merge_job, "enabled", lambda: lerobot)
    disk.free = tree_bytes(settings.nas_root / "raw") * 3 // 2

    def merge():
        merge_datasets(
            database=database,
            settings=settings,
            payload=payload,
            job_id=job_id,
            worker_id="merge-worker",
        )

    if lerobot:
        with pytest.raises(StagingSpaceError):
            merge()
    else:
        merge()
    merged = settings.nas_root / "derived/merged-pick/meta/info.json"
    assert merged.is_file() is not lerobot


@pytest.mark.parametrize("lerobot", [True, False])
def test_a_split_by_lerobot_needs_room_for_a_copy_of_the_source(
    tmp_path, monkeypatch, disk, lerobot
):
    job = _official_split_job(tmp_path, monkeypatch) if lerobot else _split_job(tmp_path)
    settings, database, payload, record = job
    settings = replace(settings, staging_min_free_bytes=0)
    disk.free = tree_bytes(settings.nas_root / "raw") * 3 // 2
    if lerobot:
        with pytest.raises(StagingSpaceError):
            _run(settings, database, payload, record)
    else:
        assert len(_run(settings, database, payload, record)["outputs"]) == 2
