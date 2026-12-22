from __future__ import annotations

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from datasetui.database import Database
from datasetui.datasets import (
    MAX_INFO_BYTES,
    DatasetRootUnavailableError,
    _read_info_safely,
    scan_storage_area,
)


def _write_dataset(
    root: Path,
    relative_path: str,
    *,
    version: str = "v3.0",
    with_data: bool = True,
) -> Path:
    dataset_root = root / relative_path
    (dataset_root / "meta").mkdir(parents=True, exist_ok=True)
    (dataset_root / "meta" / "info.json").write_text(
        json.dumps(
            {
                "codebase_version": version,
                "robot_type": "rby1",
                "total_episodes": 12,
                "total_frames": 360,
                "total_tasks": 2,
                "fps": 30,
                "features": {"action": {"dtype": "float32", "shape": [6]}},
            }
        ),
        encoding="utf-8",
    )
    if with_data:
        (dataset_root / "data").mkdir(exist_ok=True)
    return dataset_root


def test_scanner_classifies_supported_incomplete_and_unsupported_datasets(
    tmp_path: Path,
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "team/ready")
    _write_dataset(raw, "team/incomplete", with_data=False)
    _write_dataset(raw, "legacy", version="v1.6")

    records = scan_storage_area(tmp_path, "raw", max_depth=6)
    by_name = {record["name"]: record for record in records}

    assert by_name["ready"]["readiness"] == "ready"
    assert by_name["ready"]["total_frames"] == 360
    assert by_name["incomplete"]["readiness"] == "incomplete"
    assert by_name["legacy"]["readiness"] == "unsupported"
    assert all("absolute_path" not in record for record in records)


def test_scanner_reports_bad_metadata_without_following_symlinks(
    tmp_path: Path,
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    broken_meta = raw / "broken" / "meta"
    broken_meta.mkdir(parents=True)
    (broken_meta / "info.json").write_text("not json", encoding="utf-8")

    outside = tmp_path / "outside"
    _write_dataset(outside, "secret")
    (raw / "linked").symlink_to(outside / "secret", target_is_directory=True)

    records = scan_storage_area(tmp_path, "raw", max_depth=6)
    assert len(records) == 1
    assert records[0]["name"] == "broken"
    assert records[0]["readiness"] == "invalid"
    assert records[0]["scan_error"].startswith("Invalid meta/info.json")


def test_scanner_hides_incoming_imports_and_names_managed_revisions(
    tmp_path: Path,
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    base = "hf/rainbowrobotics/pick-cup/revisions"
    _write_dataset(raw, f"{base}/{'a' * 40}")
    _write_dataset(raw, f"{base}/.incoming-{'b' * 40}-staging")

    records = scan_storage_area(tmp_path, "raw", max_depth=8)
    assert len(records) == 1
    assert records[0]["name"] == "pick-cup"
    assert records[0]["relative_path"].endswith("a" * 40)


def test_scanner_rejects_symlinked_storage_area(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    nas_root = tmp_path / "nas"
    nas_root.mkdir()
    (nas_root / "raw").symlink_to(outside, target_is_directory=True)

    try:
        scan_storage_area(nas_root, "raw", max_depth=6)
    except DatasetRootUnavailableError as exc:
        assert str(exc) == "Dataset storage area is unavailable: raw"
    else:
        raise AssertionError("a symlinked storage area must not be scanned")


def test_info_symlink_error_does_not_leak_its_absolute_target(tmp_path: Path) -> None:
    raw = tmp_path / "raw"
    meta = raw / "linked-info" / "meta"
    meta.mkdir(parents=True)
    (raw / "linked-info" / "data").mkdir()
    outside = tmp_path / "private-info.json"
    outside.write_text('{"codebase_version":"v3.0","features":{}}', encoding="utf-8")
    (meta / "info.json").symlink_to(outside)

    records = scan_storage_area(tmp_path, "raw", max_depth=6)
    assert len(records) == 1
    assert records[0]["readiness"] == "invalid"
    assert records[0]["scan_error"] == "Unable to read meta/info.json safely"
    assert str(outside) not in records[0]["scan_error"]


def test_oversized_info_file_is_rejected(tmp_path: Path) -> None:
    raw = tmp_path / "raw"
    meta = raw / "oversized" / "meta"
    meta.mkdir(parents=True)
    (raw / "oversized" / "data").mkdir()
    (meta / "info.json").write_bytes(b"x" * (MAX_INFO_BYTES + 1))

    records = scan_storage_area(tmp_path, "raw", max_depth=6)
    assert len(records) == 1
    assert records[0]["readiness"] == "invalid"
    assert records[0]["scan_error"] == "Unable to read meta/info.json safely"


def test_growing_info_read_is_bounded_to_limit_plus_one(
    tmp_path: Path, monkeypatch
) -> None:
    raw = tmp_path / "raw"
    meta = raw / "growing" / "meta"
    meta.mkdir(parents=True)
    info_path = meta / "info.json"
    info_path.write_bytes(b"x" * (MAX_INFO_BYTES + 4096))

    original_fstat = os.fstat
    original_read = os.read
    requested_bytes = 0

    def undersized_fstat(file_descriptor):
        result = original_fstat(file_descriptor)

        class StatView:
            st_mode = result.st_mode
            st_size = MAX_INFO_BYTES
            st_mtime_ns = result.st_mtime_ns

        return StatView()

    def tracked_read(file_descriptor, size):
        nonlocal requested_bytes
        requested_bytes += size
        return original_read(file_descriptor, size)

    monkeypatch.setattr(os, "fstat", undersized_fstat)
    monkeypatch.setattr(os, "read", tracked_read)
    try:
        _read_info_safely(raw, "growing")
    except OSError:
        pass
    else:
        raise AssertionError("metadata that grows past the limit must be rejected")
    assert requested_bytes == MAX_INFO_BYTES + 1


def test_scanner_fails_instead_of_returning_a_partial_walk(
    tmp_path: Path, monkeypatch
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()

    def failed_walk(*args, onerror, **kwargs):
        onerror(PermissionError("unreadable subtree"))
        return iter(())

    monkeypatch.setattr(os, "walk", failed_walk)
    try:
        scan_storage_area(tmp_path, "raw", max_depth=6)
    except DatasetRootUnavailableError as exc:
        assert str(exc) == "Dataset storage area could not be read completely: raw"
    else:
        raise AssertionError("a partial storage scan must fail")


def test_registry_preserves_identity_and_marks_disappeared_datasets(
    database: Database, tmp_path: Path
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    dataset_root = _write_dataset(raw, "stable")
    first_records = scan_storage_area(tmp_path, "raw", max_depth=6)
    first_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=first_records,
        scan_generation=first_generation,
    )
    first = database.list_datasets()[0]

    (dataset_root / "meta" / "info.json").unlink()
    missing_generation = database.begin_dataset_scan("raw")
    result = database.synchronize_datasets(
        storage_area="raw",
        records=[],
        scan_generation=missing_generation,
    )
    assert result == {"discovered": 0, "added": 0, "missing": 1}
    assert database.list_datasets() == []
    missing = database.list_datasets(include_missing=True)[0]
    assert missing["id"] == first["id"]
    assert missing["available"] is False

    _write_dataset(raw, "stable")
    rediscovered_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(tmp_path, "raw", max_depth=6),
        scan_generation=rediscovered_generation,
    )
    rediscovered = database.list_datasets()[0]
    assert rediscovered["id"] == first["id"]
    assert rediscovered["available"] is True


def test_dataset_library_api_uses_registry_ids_not_absolute_paths(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "lab/pick-cup")
    scan_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(tmp_path, "raw", max_depth=6),
        scan_generation=scan_generation,
    )

    response = client.get("/api/v1/datasets?storage_area=raw&readiness=ready")
    assert response.status_code == 200
    datasets = response.json()
    assert len(datasets) == 1
    assert datasets[0]["relative_path"] == "lab/pick-cup"
    assert str(tmp_path) not in response.text

    detail = client.get(f"/api/v1/datasets/{datasets[0]['id']}")
    assert detail.status_code == 200
    assert detail.json() == datasets[0]
    assert client.get("/api/v1/datasets/missing").status_code == 404


def test_dataset_display_name_survives_rescan_without_changing_source_identity(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "lab/pick-cup")
    generation = database.begin_dataset_scan("raw")
    records = scan_storage_area(tmp_path, "raw", max_depth=6)
    database.synchronize_datasets(
        storage_area="raw", records=records, scan_generation=generation
    )
    original = database.list_datasets()[0]

    response = client.patch(
        f"/api/v1/datasets/{original['id']}",
        json={"name": "  왼쪽 로봇 집기  ", "expected_name": original["name"]},
    )

    assert response.status_code == 200
    renamed = response.json()
    assert renamed["name"] == "왼쪽 로봇 집기"
    assert renamed["id"] == original["id"]
    assert renamed["relative_path"] == original["relative_path"]
    assert renamed["fingerprint"] == original["fingerprint"]
    assert database.list_datasets()[0]["name"] == "왼쪽 로봇 집기"

    next_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw", records=records, scan_generation=next_generation
    )

    rescanned = client.get(f"/api/v1/datasets/{original['id']}").json()
    assert rescanned["name"] == "왼쪽 로봇 집기"
    assert rescanned["id"] == original["id"]
    assert rescanned["fingerprint"] == original["fingerprint"]
    with database.connect() as connection:
        stored = connection.execute(
            "SELECT name, display_name FROM datasets WHERE id = ?", (original["id"],)
        ).fetchone()
    assert stored["name"] == "pick-cup"
    assert stored["display_name"] == "왼쪽 로봇 집기"


def test_dataset_display_name_rejects_invalid_and_stale_updates(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "source-name")
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(tmp_path, "raw", max_depth=6),
        scan_generation=generation,
    )
    dataset = database.list_datasets()[0]
    url = f"/api/v1/datasets/{dataset['id']}"

    for invalid_name in ("   ", "x" * 121, "bad\nname", "bad\u0085name"):
        response = client.patch(
            url, json={"name": invalid_name, "expected_name": dataset["name"]}
        )
        assert response.status_code == 422

    first = client.patch(
        url, json={"name": "first edit", "expected_name": dataset["name"]}
    )
    stale = client.patch(
        url, json={"name": "stale edit", "expected_name": dataset["name"]}
    )

    assert first.status_code == 200
    assert stale.status_code == 409
    assert "다른 곳에서 변경" in stale.json()["detail"]
    assert client.get(url).json()["name"] == "first edit"


def test_dataset_display_name_update_requires_expected_name_and_existing_dataset(
    client: TestClient,
) -> None:
    missing_url = "/api/v1/datasets/00000000-0000-4000-8000-000000000000"
    assert client.patch(missing_url, json={"name": "new name"}).status_code == 422
    response = client.patch(
        missing_url,
        json={"name": "new name", "expected_name": "old name"},
    )
    assert response.status_code == 404


def test_dataset_display_name_allows_long_legacy_name_as_expected_value(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    legacy_name = "l" * 121
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, legacy_name)
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(tmp_path, "raw", max_depth=6),
        scan_generation=generation,
    )
    dataset = database.list_datasets()[0]

    response = client.patch(
        f"/api/v1/datasets/{dataset['id']}",
        json={"name": "readable name", "expected_name": legacy_name},
    )

    assert response.status_code == 200
    assert response.json()["name"] == "readable name"


def test_stale_scan_cannot_resurrect_a_dataset_removed_by_a_newer_scan(
    database: Database, tmp_path: Path
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "race")
    record = scan_storage_area(tmp_path, "raw", max_depth=6)

    initial_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=record,
        scan_generation=initial_generation,
    )
    stale_generation = database.begin_dataset_scan("raw")
    newer_generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=[],
        scan_generation=newer_generation,
    )

    stale = database.synchronize_datasets(
        storage_area="raw",
        records=record,
        scan_generation=stale_generation,
    )
    assert stale == {"discovered": 0, "missing": 0, "stale": 1}
    assert database.list_datasets() == []
    assert database.list_datasets(include_missing=True)[0]["available"] is False


def test_scan_generation_check_and_registry_write_share_one_write_lock(
    database: Database, tmp_path: Path, monkeypatch
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "serialized")
    record = scan_storage_area(tmp_path, "raw", max_depth=6)
    generation = database.begin_dataset_scan("raw")

    generation_checked = threading.Event()
    release_stale_scan = threading.Event()
    original_connect = database.connect

    class ObservedConnection:
        def __init__(self, connection):
            self.connection = connection

        def execute(self, sql, parameters=()):
            cursor = self.connection.execute(sql, parameters)
            if (
                threading.current_thread().name == "stale-sync"
                and "SELECT generation FROM dataset_scan_generations" in sql
            ):
                assert self.connection.in_transaction is True
                generation_checked.set()
                assert release_stale_scan.wait(timeout=2)
            return cursor

        def __getattr__(self, name):
            return getattr(self.connection, name)

    @contextmanager
    def observed_connect():
        with original_connect() as connection:
            yield ObservedConnection(connection)

    monkeypatch.setattr(database, "connect", observed_connect)

    def run_stale_sync():
        threading.current_thread().name = "stale-sync"
        return database.synchronize_datasets(
            storage_area="raw",
            records=record,
            scan_generation=generation,
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        stale_future = executor.submit(run_stale_sync)
        if not generation_checked.wait(timeout=2):
            release_stale_scan.set()
            raise AssertionError("stale scan did not reach the generation check")
        newer_future = executor.submit(database.begin_dataset_scan, "raw")
        try:
            newer_future.result(timeout=0.1)
        except TimeoutError:
            pass
        else:
            raise AssertionError("new generation bypassed the registry write lock")
        finally:
            release_stale_scan.set()

        assert stale_future.result(timeout=2)["discovered"] == 1
        newer_generation = newer_future.result(timeout=2)

    database.synchronize_datasets(
        storage_area="raw",
        records=[],
        scan_generation=newer_generation,
    )
    assert database.list_datasets() == []


def test_scanner_rejects_symlinks_inside_dataset_tree(tmp_path: Path) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    dataset = _write_dataset(raw, "lab/unsafe")
    outside = tmp_path / "outside.parquet"
    outside.write_bytes(b"private")
    (dataset / "data" / "linked.parquet").symlink_to(outside)

    record = scan_storage_area(tmp_path, "raw", max_depth=6)[0]

    assert record["readiness"] == "invalid"
    assert record["scan_error"] == (
        "Dataset contains a symlink, an unsafe file or an unreadable folder"
    )


def _age_directories(root: Path, seconds: int = 60) -> None:
    """Move every directory's mtime into the past, so a later change in the
    same timestamp tick still gives a new mtime (utime sets ctime to now;
    see _scan_a_minute_later)."""
    past = os.stat(root).st_mtime - seconds
    for current, _directories, _files in os.walk(root):
        os.utime(current, (past, past))


def _scan_a_minute_later(monkeypatch) -> None:
    """Run the scanner's clock a minute ahead, like a scan of datasets written
    before it (a folder changed just before the walk is never recorded for
    reuse, and a test cannot back-date ctime)."""
    import datasetui.datasets as datasets_module

    class _Later:
        @staticmethod
        def time_ns() -> int:
            return time.time_ns() + 60_000_000_000

    monkeypatch.setattr(datasets_module, "time", _Later)


def _write_episode_files(dataset_root: Path, count: int = 3) -> None:
    chunk = dataset_root / "data" / "chunk-000"
    chunk.mkdir(parents=True, exist_ok=True)
    for index in range(count):
        (chunk / f"episode_{index:06d}.parquet").write_bytes(b"x" * (index + 1))


def test_scanner_lists_each_dataset_folder_once_and_records_size(
    tmp_path: Path, monkeypatch
) -> None:
    """The area walk stops at a dataset root, so data/ and videos/ are
    listed once, by the dataset's own check, which also counts its bytes."""
    raw = tmp_path / "raw"
    raw.mkdir()
    dataset_root = _write_dataset(raw, "lab/pick")
    _write_episode_files(dataset_root)
    (dataset_root / "videos" / "chunk-000").mkdir(parents=True)
    listed: list[str] = []
    real_scandir = os.scandir

    def counting_scandir(path=".", *args, **kwargs):
        listed.append(Path(os.fsdecode(path)).relative_to(raw).as_posix())
        return real_scandir(path, *args, **kwargs)

    monkeypatch.setattr(os, "scandir", counting_scandir)
    (record,) = scan_storage_area(tmp_path, "raw", max_depth=6)

    assert record["readiness"] == "ready"
    for folder in ("lab/pick/data", "lab/pick/data/chunk-000", "lab/pick/videos"):
        assert listed.count(folder) == 1, folder
    assert record["file_count"] == 4  # info.json and three episodes
    info_size = (dataset_root / "meta" / "info.json").stat().st_size
    assert record["total_bytes"] == info_size + 1 + 2 + 3
    assert record["root_inode"] == dataset_root.stat().st_ino


def test_scanner_reuses_an_unchanged_tree_and_walks_a_changed_one(
    tmp_path: Path, monkeypatch
) -> None:
    import datasetui.datasets as datasets_module

    raw = tmp_path / "raw"
    raw.mkdir()
    dataset_root = _write_dataset(raw, "lab/pick")
    _write_episode_files(dataset_root)
    _age_directories(raw)
    _scan_a_minute_later(monkeypatch)
    walks: list[Path] = []
    real_summary = datasets_module.dataset_tree_summary

    def counting_summary(root: Path, **kwargs):
        walks.append(root)
        return real_summary(root, **kwargs)

    monkeypatch.setattr(datasets_module, "dataset_tree_summary", counting_summary)
    (first,) = scan_storage_area(tmp_path, "raw", max_depth=6)
    assert len(walks) == 1 and first["tree_directories_json"] is not None

    (second,) = scan_storage_area(
        tmp_path, "raw", max_depth=6, previous={"lab/pick": first}
    )
    assert len(walks) == 1  # every recorded folder unchanged: no walk
    assert (second["file_count"], second["total_bytes"]) == (
        first["file_count"],
        first["total_bytes"],
    )

    outside = tmp_path / "outside.parquet"
    outside.write_bytes(b"private")
    (dataset_root / "data" / "chunk-000" / "linked.parquet").symlink_to(outside)
    (third,) = scan_storage_area(
        tmp_path, "raw", max_depth=6, previous={"lab/pick": first}
    )
    assert len(walks) == 2
    assert third["readiness"] == "invalid"
    assert third["tree_directories_json"] is None

    # Switched off (no previous), every scan walks every file again.
    (dataset_root / "data" / "chunk-000" / "linked.parquet").unlink()
    scan_storage_area(tmp_path, "raw", max_depth=6)
    scan_storage_area(tmp_path, "raw", max_depth=6)
    assert len(walks) == 4


def test_scanner_walks_again_after_a_folder_permission_change(
    tmp_path: Path, monkeypatch
) -> None:
    """A chmod changes no mtime but the folder's ctime: the reused summary
    must not hide a folder that became unreadable since the last scan."""
    if os.geteuid() == 0:
        pytest.skip("root reads unreadable folders")
    raw = tmp_path / "raw"
    raw.mkdir()
    dataset_root = _write_dataset(raw, "lab/pick")
    _write_episode_files(dataset_root)
    _scan_a_minute_later(monkeypatch)
    (first,) = scan_storage_area(tmp_path, "raw", max_depth=6)
    assert first["tree_directories_json"] is not None

    locked = dataset_root / "data" / "chunk-000"
    before = locked.stat()
    # Past the filesystem's coarse timestamp tick (real scans get this from
    # the 2 s window in which a changed folder is never recorded).
    time.sleep(0.05)
    locked.chmod(0)
    try:
        after = locked.stat()
        assert after.st_mtime_ns == before.st_mtime_ns
        assert after.st_ctime_ns != before.st_ctime_ns
        (second,) = scan_storage_area(
            tmp_path, "raw", max_depth=6, previous={"lab/pick": first}
        )
    finally:
        locked.chmod(0o755)

    assert second["readiness"] == "invalid"
    assert "unreadable folder" in second["scan_error"]


def test_scanner_does_not_reuse_a_tree_recorded_while_it_was_changing(
    tmp_path: Path,
) -> None:
    raw = tmp_path / "raw"
    raw.mkdir()
    dataset_root = _write_dataset(raw, "lab/fresh")
    _write_episode_files(dataset_root)

    (record,) = scan_storage_area(tmp_path, "raw", max_depth=6)

    assert record["readiness"] == "ready"
    assert record["file_count"] == 4
    assert record["tree_directories_json"] is None


def test_unreadable_folder_inside_a_dataset_marks_only_that_dataset(
    tmp_path: Path,
) -> None:
    if os.geteuid() == 0:
        pytest.skip("root reads unreadable folders")
    raw = tmp_path / "raw"
    raw.mkdir()
    broken = _write_dataset(raw, "lab/broken")
    _write_episode_files(broken)
    _write_dataset(raw, "lab/fine")
    locked = broken / "data" / "chunk-000"
    locked.chmod(0)
    try:
        records = scan_storage_area(tmp_path, "raw", max_depth=6)
    finally:
        locked.chmod(0o755)

    by_path = {record["relative_path"]: record for record in records}
    assert by_path["lab/fine"]["readiness"] == "ready"
    assert by_path["lab/broken"]["readiness"] == "invalid"
    assert "unreadable folder" in by_path["lab/broken"]["scan_error"]

    # DATASETUI_SCAN_PRUNE_DATASET_FOLDERS=0: the area walk lists data/
    # too, so the unreadable folder fails the area's scan.
    locked.chmod(0)
    try:
        with pytest.raises(DatasetRootUnavailableError):
            scan_storage_area(
                tmp_path, "raw", max_depth=6, prune_dataset_folders=False
            )
    finally:
        locked.chmod(0o755)


def test_prune_switch_restores_the_walk_into_dataset_folders(
    tmp_path: Path, monkeypatch
) -> None:
    """Off, the area walk leaves out only meta/ of a dataset:
    data/ and videos/ are listed by the walk too, and a dataset nested in
    them is found; on (the default) they are left to the dataset's check."""
    raw = tmp_path / "raw"
    raw.mkdir()
    outer = _write_dataset(raw, "lab/outer")
    _write_dataset(outer / "videos", "nested")
    listed: list[str] = []
    real_scandir = os.scandir

    def counting_scandir(path=".", *args, **kwargs):
        listed.append(Path(os.fsdecode(path)).relative_to(raw).as_posix())
        return real_scandir(path, *args, **kwargs)

    monkeypatch.setattr(os, "scandir", counting_scandir)
    pruned = scan_storage_area(tmp_path, "raw", max_depth=6)
    pruned_listing = list(listed)
    listed.clear()
    walked = scan_storage_area(
        tmp_path, "raw", max_depth=6, prune_dataset_folders=False
    )

    assert [record["relative_path"] for record in pruned] == ["lab/outer"]
    assert sorted(record["relative_path"] for record in walked) == [
        "lab/outer",
        "lab/outer/videos/nested",
    ]
    assert pruned_listing.count("lab/outer/data") == 1
    assert listed.count("lab/outer/data") == 2
    # meta/ is listed by the dataset's own check only, either way.
    assert pruned_listing.count("lab/outer/meta") == 1
    assert listed.count("lab/outer/meta") == 1


def _sync(database: Database, nas_root: Path, area: str = "raw", **options) -> dict:
    generation = database.begin_dataset_scan(area)
    return database.synchronize_datasets(
        storage_area=area,
        records=scan_storage_area(nas_root, area, max_depth=6, **options),
        scan_generation=generation,
    )


def test_scan_counts_data_and_video_files_against_info(
    client: TestClient, database: Database, tmp_path: Path, monkeypatch
) -> None:
    """A ready dataset records its data and video files against
    meta/info.json. A short count (a copy still running) is a warning only:
    the dataset stays ready. A v3.0 dataset is held to its meta/episodes
    (test_v30_scan_holds_files_to_meta_episodes); one without episode
    metadata is flagged for it. Rows scanned before show no check."""
    import datasetui.datasets as datasets_module

    raw = tmp_path / "raw"
    raw.mkdir()
    v21 = _write_dataset(raw, "lab/v21", version="v2.1")
    info = json.loads((v21 / "meta" / "info.json").read_text())
    info["total_episodes"] = 3
    info["features"]["observation.images.top"] = {"dtype": "video"}
    (v21 / "meta" / "info.json").write_text(json.dumps(info))
    _write_episode_files(v21, count=3)
    cameras = v21 / "videos" / "chunk-000" / "observation.images.top"
    cameras.mkdir(parents=True)
    for index in range(2):
        (cameras / f"episode_{index:06d}.mp4").write_bytes(b"v")
    (cameras / "episode_000002.mp4.tmp").write_bytes(b"partial")
    v30 = _write_dataset(raw, "lab/v30")
    (v30 / "data" / "chunk-000").mkdir()
    (v30 / "data" / "chunk-000" / "file-000.parquet").write_bytes(b"d")
    _write_dataset(raw, "lab/empty-v30")
    _age_directories(raw)
    _scan_a_minute_later(monkeypatch)

    _sync(database, tmp_path)
    datasets = {item["relative_path"]: item for item in database.list_datasets()}
    assert datasets["lab/v21"]["readiness"] == "ready"
    assert datasets["lab/v21"]["file_check"] == {
        "data_files": 3,
        "video_files": {"observation.images.top": 2},
        "problems": [
            {
                "what": "video",
                "key": "observation.images.top",
                "files": 2,
                "expected": 3,
                "exact": True,
                "basis": "info",
                "cut": 0,
            }
        ],
    }
    no_episodes = {
        "what": "episodes",
        "key": None,
        "files": 0,
        "expected": 12,
        "exact": True,
        "basis": "info",
        "cut": 0,
    }
    assert datasets["lab/v30"]["file_check"] == {
        "data_files": 1,
        "video_files": {},
        "problems": [no_episodes],
    }
    assert datasets["lab/empty-v30"]["readiness"] == "ready"
    assert datasets["lab/empty-v30"]["file_check"]["problems"] == [no_episodes]
    listed = client.get("/api/v1/datasets", params={"limit": 10}).json()
    assert {item["relative_path"]: item["file_check"] for item in listed} == {
        path: item["file_check"] for path, item in datasets.items()
    }

    # An unchanged tree reuses the recorded counts; one recorded before the
    # check existed is walked again to get them.
    walks: list[Path] = []
    real_summary = datasets_module.dataset_tree_summary

    def counting_summary(root: Path, **kwargs):
        walks.append(root)
        return real_summary(root, **kwargs)

    monkeypatch.setattr(datasets_module, "dataset_tree_summary", counting_summary)
    baseline = database.dataset_scan_baseline("raw")
    assert baseline["lab/v21"]["tree_directories_json"] is not None
    (reused,) = [
        record
        for record in scan_storage_area(
            tmp_path, "raw", max_depth=6, previous=baseline
        )
        if record["relative_path"] == "lab/v21"
    ]
    assert walks == []
    assert json.loads(reused["file_check_json"]) == datasets["lab/v21"]["file_check"]
    older = {path: {**row, "file_check_json": None} for path, row in baseline.items()}
    scan_storage_area(tmp_path, "raw", max_depth=6, previous=older)
    assert len(walks) == 3

    with database.connect() as connection:
        connection.execute("UPDATE datasets SET file_check_json = NULL")
    assert database.get_dataset(datasets["lab/v21"]["id"])["file_check"] is None
    assert client.get("/api/v1/datasets").json()[0]["file_check"] is None


def _parquet_bytes(rows: int = 3) -> bytes:
    import io

    import pyarrow as pa
    import pyarrow.parquet as pq

    buffer = io.BytesIO()
    pq.write_table(pa.table({"index": list(range(rows))}), buffer)
    return buffer.getvalue()


def _write_v30_episodes(dataset_root: Path, rows: list[dict]) -> Path:
    import pyarrow as pa
    import pyarrow.parquet as pq

    path = dataset_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pylist(rows), path)
    return path


def test_v30_scan_holds_files_to_meta_episodes(
    client: TestClient, database: Database, tmp_path: Path, monkeypatch
) -> None:
    """A v3.0 dataset must list total_episodes episodes in
    meta/episodes, and every data and video file those point to must be
    there; a data file that does not end in a parquet footer (a copy or a
    recording still writing it) counts as cut. Files rewritten in place
    (meta/episodes, a cut file) are read again by the next scan, an
    unchanged tree is not walked, and DATASETUI_SCAN_V30_EPISODE_FILES=0
    keeps the one-file-per-kind check."""
    import datasetui.datasets as datasets_module

    raw = tmp_path / "raw"
    raw.mkdir()
    root = _write_dataset(raw, "lab/rec")
    key = "observation.images.top"
    info = json.loads((root / "meta" / "info.json").read_text())
    info["total_episodes"] = 4
    info["features"][key] = {"dtype": "video"}
    (root / "meta" / "info.json").write_text(json.dumps(info))
    rows = [
        {
            "episode_index": index,
            "data/chunk_index": 0,
            "data/file_index": index // 2,
            f"videos/{key}/chunk_index": 0,
            f"videos/{key}/file_index": index // 2,
        }
        for index in range(4)
    ]
    episodes_file = _write_v30_episodes(root, rows)
    data = root / "data" / "chunk-000"
    data.mkdir(parents=True)
    whole = _parquet_bytes()
    (data / "file-000.parquet").write_bytes(whole)
    # Still being copied: the start of the file, without its footer.
    (data / "file-001.parquet").write_bytes(whole[: len(whole) // 2])
    videos = root / "videos" / key / "chunk-000"
    videos.mkdir(parents=True)
    (videos / "file-000.mp4").write_bytes(b"v")
    _age_directories(raw)
    _scan_a_minute_later(monkeypatch)

    def problem(what, key, files, expected, *, basis="episodes", cut=0):
        return {
            "what": what,
            "key": key,
            "files": files,
            "expected": expected,
            "exact": True,
            "basis": basis,
            "cut": cut,
        }

    def check() -> dict:
        (item,) = database.list_datasets()
        return item["file_check"]

    _sync(database, tmp_path)
    (dataset,) = database.list_datasets()
    assert dataset["readiness"] == "ready"
    assert check() == {
        "data_files": 2,
        "video_files": {key: 1},
        "problems": [
            problem("data", None, 2, 2, cut=1),
            problem("video", key, 1, 2),
        ],
    }
    listed = client.get("/api/v1/datasets").json()
    assert listed[0]["file_check"] == check()

    walks: list[Path] = []
    real_summary = datasets_module.dataset_tree_summary

    def counting_summary(path: Path, **kwargs):
        walks.append(path)
        return real_summary(path, **kwargs)

    monkeypatch.setattr(datasets_module, "dataset_tree_summary", counting_summary)

    def rescan(**options) -> None:
        _sync(database, tmp_path, previous=database.dataset_scan_baseline("raw"), **options)

    rescan()
    assert walks == []

    # The copy finishes in place: the folder is unchanged, the file is not.
    (data / "file-001.parquet").write_bytes(whole)
    recorded = database.dataset_scan_baseline("raw")["lab/rec"]["tree_directories_json"]
    assert datasets_module._directories_unchanged(root, recorded)
    rescan()
    assert len(walks) == 1
    assert check()["problems"] == [problem("video", key, 1, 2)]
    rescan()
    assert len(walks) == 1

    # meta/episodes rewritten in place with one episode fewer than info.json.
    _write_v30_episodes(root, rows[:3])
    assert episodes_file.exists()
    rescan()
    assert len(walks) == 2
    assert check()["problems"] == [
        problem("episodes", None, 3, 4, basis="info"),
        problem("video", key, 1, 2),
    ]

    # An unreadable meta/episodes (cut short) lists no episodes.
    episodes_file.write_bytes(episodes_file.read_bytes()[:10])
    rescan()
    assert len(walks) == 3
    assert check()["problems"] == [problem("episodes", None, 0, 4, basis="info")]

    # Switched off: one file per kind is enough, the recorded counts are reused.
    rescan(v30_episode_files=False)
    assert len(walks) == 3
    assert check()["problems"] == []
    # Switched on again, the record lacks the meta/episodes facts: walk again.
    rescan()
    assert len(walks) == 4
    assert check()["problems"] == [problem("episodes", None, 0, 4, basis="info")]


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads any file")
def test_v30_unreadable_episode_metadata_is_not_walked_every_scan(
    database: Database, tmp_path: Path, monkeypatch
) -> None:
    """A meta/episodes file the scan cannot open lists no episodes; it
    is watched by its status, so later scans reuse that until it changes."""
    import datasetui.datasets as datasets_module

    raw = tmp_path / "raw"
    raw.mkdir()
    root = _write_dataset(raw, "lab/locked")
    episodes_file = _write_v30_episodes(root, [{"episode_index": 0}])
    _age_directories(raw)
    _scan_a_minute_later(monkeypatch)
    episodes_file.chmod(0)
    try:
        _sync(database, tmp_path)
        walks: list[Path] = []
        real_summary = datasets_module.dataset_tree_summary

        def counting_summary(path: Path, **kwargs):
            walks.append(path)
            return real_summary(path, **kwargs)

        monkeypatch.setattr(datasets_module, "dataset_tree_summary", counting_summary)
        _sync(database, tmp_path, previous=database.dataset_scan_baseline("raw"))
        assert walks == []
        (dataset,) = database.list_datasets()
        assert [problem["what"] for problem in dataset["file_check"]["problems"]] == [
            "episodes"
        ]
    finally:
        episodes_file.chmod(0o644)


def test_file_check_reads_problems_written_before_basis_and_cut(
    database: Database, tmp_path: Path
) -> None:
    """A problem recorded before "basis" and "cut" existed reads as an
    info.json count with no cut file; another shape shows no check at all."""
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "lab/old")
    _sync(database, tmp_path)
    (dataset,) = database.list_datasets()
    older = {
        "data_files": 0,
        "video_files": {},
        "problems": [
            {"what": "data", "key": None, "files": 0, "expected": 1, "exact": False}
        ],
    }
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET file_check_json = ?", (json.dumps(older),)
        )
    assert database.get_dataset(dataset["id"])["file_check"]["problems"] == [
        {
            "what": "data",
            "key": None,
            "files": 0,
            "expected": 1,
            "exact": False,
            "basis": "info",
            "cut": 0,
        }
    ]
    broken = {**older, "problems": [{"what": "data", "files": "0"}]}
    with database.connect() as connection:
        connection.execute(
            "UPDATE datasets SET file_check_json = ?", (json.dumps(broken),)
        )
    assert database.get_dataset(dataset["id"])["file_check"] is None


def _box(kind: bytes, payload: bytes = b"") -> bytes:
    return (8 + len(payload)).to_bytes(4, "big") + kind + payload


FTYP = _box(b"ftyp", b"isom\0\0\x02\0")
MOOV = _box(b"moov", bytes(32))


def _mp4_bytes() -> bytes:
    """A whole mp4 laid out as ffmpeg writes it: ftyp, free, mdat, moov."""
    return FTYP + _box(b"free") + _box(b"mdat", bytes(64)) + MOOV


def _end_cut(tmp_path: Path, name: str, content: bytes) -> bool | None:
    from datasetui.datasets import _mp4_cut, _parquet_cut

    path = tmp_path / name
    path.write_bytes(content)
    check = _mp4_cut if name.endswith(".mp4") else _parquet_cut
    with path.open("rb") as stream:
        return check(stream.fileno(), len(content))


def test_file_end_checks_tell_whole_files_from_cut_ones(
    tmp_path: Path, monkeypatch
) -> None:
    """An mp4's top-level boxes must end exactly at the end of the
    file and hold a moov and an mdat; a parquet must start with PAR1 and end
    with a footer that fits and PAR1. An mp4 past the box limit (fragmented)
    is not checked."""
    import datasetui.datasets as datasets_module

    whole = _mp4_bytes()
    largesize = (
        FTYP
        + (1).to_bytes(4, "big")
        + b"mdat"
        + (16 + 64).to_bytes(8, "big")
        + bytes(64)
        + MOOV
    )
    faststart_to_end = FTYP + MOOV + (0).to_bytes(4, "big") + b"mdat" + bytes(64)
    for name, content in [
        ("whole.mp4", whole),
        ("largesize.mp4", largesize),
        ("faststart.mp4", faststart_to_end),
    ]:
        assert _end_cut(tmp_path, name, content) is False, name
    for name, content in [
        # A copy still running: the mdat runs past the end of the file.
        ("copying.mp4", whole[: len(whole) // 2]),
        # A recording still running: ffmpeg writes the moov last.
        ("recording.mp4", whole[: -len(MOOV)]),
        # ffmpeg's own placeholder while recording: mdat to the end, no moov.
        ("placeholder.mp4", FTYP + (0).to_bytes(4, "big") + b"mdat" + bytes(64)),
        # moov first (a v3.0 file), cut just before its media.
        ("faststart-cut.mp4", FTYP + MOOV + _box(b"free")),
        ("empty.mp4", b""),
        ("half-header.mp4", whole + b"\0\0\0"),
        ("bad-size.mp4", FTYP + (4).to_bytes(4, "big") + b"free" + MOOV),
        (
            "bad-largesize.mp4",
            FTYP + (1).to_bytes(4, "big") + b"mdat" + (8).to_bytes(8, "big") + MOOV,
        ),
    ]:
        assert _end_cut(tmp_path, name, content) is True, name
    monkeypatch.setattr(datasets_module, "MAX_MP4_BOXES", 3)
    fragments = FTYP + _box(b"moof") + _box(b"mdat") + _box(b"moof")
    assert _end_cut(tmp_path, "fragmented.mp4", fragments) is None
    assert _end_cut(tmp_path, "three.mp4", FTYP + _box(b"mdat") + MOOV) is False

    parquet = _parquet_bytes()
    assert _end_cut(tmp_path, "whole.parquet", parquet) is False
    footer_past_start = parquet[:-8] + (len(parquet)).to_bytes(4, "little") + b"PAR1"
    for name, content in [
        ("copying.parquet", parquet[: len(parquet) // 2]),
        ("no-start.parquet", b"XXXX" + parquet[4:]),
        ("footer-past-start.parquet", footer_past_start),
        ("short.parquet", b"PAR1PAR1"),
    ]:
        assert _end_cut(tmp_path, name, content) is True, name


def test_truncated_files_reads_only_the_datasets_own_media_files(
    tmp_path: Path,
) -> None:
    """Only .mp4 and .parquet files in meta, data, videos and images
    are read; hidden names (macOS "._" copies, partial downloads) and other
    folders are left out. An unreadable file counts as cut."""
    from datasetui.datasets import _truncated_error, _truncated_files

    if os.geteuid() == 0:
        pytest.skip("root reads unreadable files")
    root = tmp_path / "dataset"
    videos = root / "videos" / "top"
    videos.mkdir(parents=True)
    (root / "data").mkdir()
    (root / "notes").mkdir()
    files = {
        "videos/top/file-000.mp4": _mp4_bytes(),
        "videos/top/file-001.MP4": b"cut",
        "videos/top/._file-000.mp4": b"\0\x05\x16\x07",
        "videos/top/file-002.mp4.part": b"cut",
        "data/file-000.parquet": _parquet_bytes(),
        "data/file-001.parquet": b"cut",
        "data/locked.parquet": _parquet_bytes(),
        "notes/draft.mp4": b"cut",
    }
    for relative, content in files.items():
        (root / relative).write_bytes(content)
    (root / "data" / "locked.parquet").chmod(0)

    assert _truncated_files(root, list(files)) == [
        "data/file-001.parquet",
        "data/locked.parquet",
        "videos/top/file-001.MP4",
    ]
    assert _truncated_error(["a", "b", "c"]) == (
        "Dataset has truncated files: 3 (a, b, c)"
    )
    assert _truncated_error(["a", "b", "c", "d"]) == (
        "Dataset has truncated files: 4 (a, b, c, ...)"
    )


def _write_v21_recording(raw: Path, relative_path: str, episodes: int = 3) -> Path:
    root = _write_dataset(raw, relative_path, version="v2.1")
    info = json.loads((root / "meta" / "info.json").read_text())
    info["total_episodes"] = episodes
    info["features"]["observation.images.top"] = {"dtype": "video"}
    (root / "meta" / "info.json").write_text(json.dumps(info))
    data = root / "data" / "chunk-000"
    data.mkdir(parents=True)
    videos = root / "videos" / "chunk-000" / "observation.images.top"
    videos.mkdir(parents=True)
    for index in range(episodes):
        (data / f"episode_{index:06d}.parquet").write_bytes(_parquet_bytes())
        (videos / f"episode_{index:06d}.mp4").write_bytes(_mp4_bytes())
    return root


def test_scan_holds_a_dataset_with_cut_files_incomplete_until_they_end(
    client: TestClient, database: Database, tmp_path: Path, monkeypatch
) -> None:
    """With file ends on (DATASETUI_SCAN_FILE_ENDS) a walk reads every
    mp4 and parquet end, and a file cut short makes the dataset incomplete
    (not 열람 가능) with the file named. Every later scan walks it again, so
    a copy that finishes in place (its folder unchanged) clears it; a ready
    tree left unchanged is neither walked nor read again. Off, readiness
    ignores file contents."""
    import datasetui.datasets as datasets_module

    raw = tmp_path / "raw"
    raw.mkdir()
    root = _write_v21_recording(raw, "lab/copying")
    video = root / "videos/chunk-000/observation.images.top/episode_000001.mp4"
    whole = video.read_bytes()
    video.write_bytes(whole[: len(whole) // 2])
    _age_directories(raw)
    _scan_a_minute_later(monkeypatch)
    walks: list[Path] = []
    reads: list[Path] = []
    real_summary = datasets_module.dataset_tree_summary
    real_truncated = datasets_module._truncated_files

    def counting_summary(path: Path, **kwargs):
        walks.append(path)
        return real_summary(path, **kwargs)

    def counting_truncated(path: Path, file_paths: list[str]) -> list[str]:
        reads.append(path)
        return real_truncated(path, file_paths)

    monkeypatch.setattr(datasets_module, "dataset_tree_summary", counting_summary)
    monkeypatch.setattr(datasets_module, "_truncated_files", counting_truncated)

    def dataset() -> dict:
        (item,) = database.list_datasets()
        return item

    def rescan() -> None:
        _sync(
            database,
            tmp_path,
            previous=database.dataset_scan_baseline("raw"),
            file_ends=True,
        )

    _sync(database, tmp_path)  # off: no file is read
    assert (dataset()["readiness"], reads) == ("ready", [])

    _sync(database, tmp_path, file_ends=True)
    assert dataset()["readiness"] == "incomplete"
    assert dataset()["scan_error"] == (
        "Dataset has truncated files: 1 "
        "(videos/chunk-000/observation.images.top/episode_000001.mp4)"
    )
    # The walk's other facts are kept: the size, and file counts that match.
    assert dataset()["total_bytes"] == sum(
        path.stat().st_size for path in root.rglob("*") if path.is_file()
    )
    assert dataset()["file_check"]["problems"] == []
    (listed,) = client.get("/api/v1/datasets").json()
    assert (listed["readiness"], listed["scan_error"]) == (
        "incomplete",
        dataset()["scan_error"],
    )

    rescan()  # still copying: walked and read again
    assert (len(walks), len(reads), dataset()["readiness"]) == (3, 2, "incomplete")

    video.write_bytes(whole)  # the copy finishes in place
    assert datasets_module._directories_unchanged(
        root, database.dataset_scan_baseline("raw")["lab/copying"]["tree_directories_json"]
    )
    rescan()
    assert (len(walks), len(reads)) == (4, 3)
    assert (dataset()["readiness"], dataset()["scan_error"]) == ("ready", None)

    rescan()  # ready and unchanged: not walked, no file read
    assert (len(walks), len(reads), dataset()["readiness"]) == (4, 3, "ready")


def test_scan_job_reads_file_ends_unless_switched_off(
    tmp_path: Path, monkeypatch
) -> None:
    """새로 확인 (datasets.scan) passes DATASETUI_SCAN_FILE_ENDS (on by
    default) to the walk; with 0 readiness ignores file ends."""
    from datasetui.config import Settings
    from datasetui.tasks import run_job

    database_path = tmp_path / "datasetui.sqlite3"
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    root = _write_v21_recording(nas_root / "raw", "lab/rec", episodes=1)
    (root / "data/chunk-000/episode_000000.parquet").write_bytes(b"PAR1 cut")
    monkeypatch.setenv("DATASETUI_DB_PATH", str(database_path))
    monkeypatch.setenv("DATASETUI_NAS_ROOT", str(nas_root))
    database = Database(database_path)
    database.initialize()
    profile = database.create_profile("Researcher")

    def scan(key: str) -> str:
        job, _ = database.create_job(
            kind="datasets.scan",
            queue_name="io",
            profile_id=profile["id"],
            payload={"storage_areas": ["raw"]},
            idempotency_key=key,
        )
        assert run_job(job["id"])["status"] == "succeeded"
        (item,) = database.list_datasets()
        return item["readiness"]

    assert Settings.from_env().scan_file_ends is True
    assert scan("scan-on") == "incomplete"
    monkeypatch.setenv("DATASETUI_SCAN_FILE_ENDS", "0")
    assert Settings.from_env().scan_file_ends is False
    assert scan("scan-off") == "ready"


def test_registering_one_output_touches_no_other_row_and_survives_a_running_scan(
    database: Database, tmp_path: Path
) -> None:
    """A job registers just its output; a dataset that went missing in
    the meantime is left for 새로 확인 to mark, and a full scan that started
    before the output was published does not mark the new row missing."""
    from datasetui.datasets import inspect_dataset

    derived = tmp_path / "derived"
    derived.mkdir()
    gone = _write_dataset(derived, "old-output")
    assert _sync(database, tmp_path, "derived")["added"] == 1
    for path in sorted(gone.rglob("*"), reverse=True):
        path.rmdir() if path.is_dir() else path.unlink()
    gone.rmdir()

    running_generation = database.begin_dataset_scan("derived")
    stale_walk = scan_storage_area(tmp_path, "derived", max_depth=6)
    _write_dataset(derived, "new-output")
    registered = database.register_dataset(
        inspect_dataset(
            area_root=derived, storage_area="derived", relative_path="new-output"
        ).as_record()
    )
    assert registered is not None and registered["relative_path"] == "new-output"
    assert {item["relative_path"] for item in database.list_datasets()} == {
        "old-output",
        "new-output",
    }

    result = database.synchronize_datasets(
        storage_area="derived", records=stale_walk, scan_generation=running_generation
    )
    assert result["missing"] == 1  # old-output only
    assert [item["relative_path"] for item in database.list_datasets()] == [
        "new-output"
    ]


def test_published_outputs_register_without_waiting_for_a_trash_move(
    database: Database, tmp_path: Path
) -> None:
    from dataclasses import replace

    from datasetui.config import Settings
    from datasetui.database import DatasetTrashConflictError
    from datasetui.dataset_io.publish import register_published_outputs

    for area in ("raw", "derived"):
        (tmp_path / area).mkdir()
    _write_dataset(tmp_path / "raw", "moving")
    _write_dataset(tmp_path / "derived", "kept")
    _sync(database, tmp_path, "raw")
    _sync(database, tmp_path, "derived")
    moving = database.list_datasets(storage_area="raw")[0]
    profile = database.create_profile("Mover")
    database.prepare_dataset_trash(
        moving["id"],
        profile_id=profile["id"],
        expected_name=moving["name"],
        expected_fingerprint=moving["fingerprint"],
    )
    settings = replace(Settings.from_env(), nas_root=tmp_path)
    (tmp_path / "derived" / "kept").rename(tmp_path / "derived" / "renamed-kept")
    _write_dataset(tmp_path / "derived", "output")

    (row,) = register_published_outputs(database, settings, ["output"])

    assert row is not None and row["relative_path"] == "output"
    # The rest of derived/ is left alone: "kept" is not marked missing yet.
    assert {item["relative_path"] for item in database.list_datasets()} == {
        "kept",
        "output",
    }
    off = replace(settings, output_single_registration=False)
    with pytest.raises(DatasetTrashConflictError):
        register_published_outputs(database, off, ["output"])
    database.abort_dataset_trash(moving["id"])
    (row,) = register_published_outputs(database, off, ["output"])
    assert row is not None
    assert {item["relative_path"] for item in database.list_datasets()} == {
        "moving",
        "output",
        "renamed-kept",
    }


def test_dataset_counts_follow_list_filters_and_missing_only(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    """Header counts cover every matching row, not the loaded page,
    and missing rows can be listed on their own."""
    raw = tmp_path / "raw"
    raw.mkdir()
    for index in range(3):
        _write_dataset(raw, f"lab/ready-{index}")
    _write_dataset(raw, "lab/incomplete", with_data=False)
    gone = _write_dataset(raw, "lab/gone")
    _sync(database, tmp_path)
    (gone / "meta" / "info.json").unlink()
    _sync(database, tmp_path)

    counts = client.get("/api/v1/datasets/counts").json()
    assert counts == {"total": 4, "ready": 3, "raw": 4, "derived": 0, "missing": 0}
    assert client.get("/api/v1/datasets/counts?q=ready").json()["total"] == 3
    assert client.get("/api/v1/datasets/counts?include_missing=true").json() == {
        "total": 5,
        "ready": 3,
        "raw": 5,
        "derived": 0,
        "missing": 1,
    }
    missing = client.get("/api/v1/datasets?missing_only=true").json()
    assert [item["relative_path"] for item in missing] == ["lab/gone"]
    assert missing[0]["available"] is False
    assert client.get("/api/v1/datasets/counts?missing_only=true").json()["total"] == 1
    page = client.get("/api/v1/datasets?limit=2").json()
    assert len(page) == 2


def test_dataset_usage_reports_linked_work_and_same_content_without_changes(
    client: TestClient, database: Database, tmp_path: Path
) -> None:
    """Read-only counts of the work kept with a dataset."""
    raw = tmp_path / "raw"
    raw.mkdir()
    _write_dataset(raw, "lab/moved-away")
    _sync(database, tmp_path)
    original = database.list_datasets()[0]
    profile = database.create_profile("Annotator")
    database.update_episode_flags(
        dataset_id=original["id"],
        profile_id=profile["id"],
        expected_revision=0,
        changes=[{"episode_index": 1, "flagged": True}],
    )
    database.replace_episode_annotations(
        dataset_id=original["id"],
        profile_id=profile["id"],
        episode_index=0,
        expected_revision=0,
        task_override="kept task",
        atoms=[],
    )
    from datasetui.segmentation import workflows, workspace

    workflows.initialize_segmentation_workflows(database)
    workspace.initialize(database)
    with database.connect() as connection:
        connection.execute(
            """
            INSERT INTO segmentation_templates(
                id, profile_id, name, snapshot_json, created_at, updated_at
            ) VALUES ('t1', ?, 'template', '{}', 'now', 'now')
            """,
            (profile["id"],),
        )
        # Templates count when their snapshot names the dataset and they are
        # not put away.
        for template_id, archived_at in (("t2", None), ("t3", "now")):
            connection.execute(
                """
                INSERT INTO segmentation_templates(
                    id, profile_id, name, snapshot_json, created_at, updated_at,
                    archived_at
                ) VALUES (?, ?, 'template', ?, 'now', 'now', ?)
                """,
                (
                    template_id,
                    profile["id"],
                    json.dumps({"dataset_id": original["id"]}),
                    archived_at,
                ),
            )
        connection.execute(
            """
            INSERT INTO segmentation_batches(
                id, profile_id, template_id, dataset_id, fingerprint,
                request_json, template_snapshot_json, idempotency_key, created_at
            ) VALUES ('b1', ?, 't1', ?, 'f', '{}', '{}', 'k', 'now')
            """,
            (profile["id"], original["id"]),
        )
        for episode, objects in ((0, '[{"id": "cup"}]'), (1, "[]")):
            connection.execute(
                """
                INSERT INTO segmentation_workspaces(
                    profile_id, dataset_id, episode_index, video_key, revision,
                    metadata_revision, objects_json, updated_at
                ) VALUES (?, ?, ?, 'observation.images.top', 1, 'm', ?, 'now')
                """,
                (profile["id"], original["id"], episode, objects),
            )
    # The folder moves on the NAS: a new row appears, the old one goes missing.
    (raw / "lab" / "moved-away").rename(raw / "lab" / "moved-here")
    _sync(database, tmp_path)
    moved = database.list_datasets()[0]

    response = client.post(
        "/api/v1/datasets/usage",
        json={"dataset_ids": [original["id"], moved["id"], "unknown"]},
    )
    assert response.status_code == 200
    by_id = {item["dataset_id"]: item for item in response.json()}
    assert set(by_id) == {original["id"], moved["id"]}
    old = by_id[original["id"]]
    assert old["current_version"] == {"flags": 1, "annotations": 1, "recipes": 0}
    assert old["previous_versions"] == {"flags": 0, "annotations": 0, "recipes": 0}
    assert old["segmentation"] == [
        {
            "profile_id": profile["id"],
            "profile_name": "Annotator",
            "workspaces": 1,
            "batches": 1,
            "templates": 1,
        }
    ]
    assert [item["relative_path"] for item in old["same_content"]] == [
        "lab/moved-here"
    ]
    assert by_id[moved["id"]]["same_content"] == []
    assert by_id[moved["id"]]["current_version"]["flags"] == 0
    # Nothing was linked or moved by reading.
    assert database.get_dataset(original["id"])["available"] is False

    # info.json changes: the flags stay under the earlier metadata fingerprint.
    (raw / "lab" / "moved-away").mkdir()
    _write_dataset(raw, "lab/moved-away", version="v2.1")
    _sync(database, tmp_path)
    changed = client.post(
        "/api/v1/datasets/usage", json={"dataset_ids": [original["id"]]}
    ).json()[0]
    assert changed["current_version"] == {"flags": 0, "annotations": 0, "recipes": 0}
    assert changed["previous_versions"] == {"flags": 1, "annotations": 1, "recipes": 0}
    assert client.post("/api/v1/datasets/usage", json={"dataset_ids": []}).status_code == 422
