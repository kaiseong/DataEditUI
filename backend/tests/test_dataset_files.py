from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from datasetui.api import create_router
from datasetui.config import Settings
from datasetui.database import Database
from datasetui.dataset_files import parse_byte_range, video_element_range
from datasetui.datasets import scan_storage_area
from datasetui.queueing import RecordingDispatcher


def _write_dataset(root: Path, relative_path: str, *, ready: bool = True) -> Path:
    dataset = root / "raw" / relative_path
    (dataset / "meta").mkdir(parents=True)
    (dataset / "meta" / "info.json").write_text(
        json.dumps(
            {
                "codebase_version": "v3.0",
                "robot_type": "rby1",
                "total_episodes": 1,
                "total_frames": 3,
                "total_tasks": 1,
                "fps": 30,
                "features": {"action": {"dtype": "float32", "shape": [2]}},
            }
        ),
        encoding="utf-8",
    )
    if ready:
        (dataset / "data" / "chunk-000").mkdir(parents=True)
        (dataset / "data" / "chunk-000" / "file-000.parquet").write_bytes(b"0123456789")
    return dataset


def _client_for_nas(
    *, database: Database, dispatcher: RecordingDispatcher, nas_root: Path
) -> TestClient:
    settings = replace(Settings.from_env(), nas_root=nas_root)
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    return TestClient(app)


def _register(database: Database, nas_root: Path) -> dict:
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw",
        records=scan_storage_area(nas_root, "raw", max_depth=6),
        scan_generation=generation,
    )
    return database.list_datasets(include_missing=True)[0]


def test_registered_dataset_file_supports_get_head_and_ranges(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    _write_dataset(nas_root, "lab/pick-cup")
    dataset = _register(database, nas_root)
    client = _client_for_nas(
        database=database, dispatcher=dispatcher, nas_root=nas_root
    )
    url = f"/api/v1/datasets/{dataset['id']}/files/data/chunk-000/file-000.parquet"

    complete = client.get(url)
    assert complete.status_code == 200
    assert complete.content == b"0123456789"
    assert complete.headers["accept-ranges"] == "bytes"
    assert complete.headers["content-length"] == "10"
    assert complete.headers["content-type"].startswith("application/")
    # Revalidated on every use (DATASETUI_DATASET_FILE_ETAG, default on).
    assert complete.headers["cache-control"] == "private, no-cache"
    assert complete.headers["etag"].startswith('"')

    partial = client.get(url, headers={"Range": "bytes=2-5"})
    assert partial.status_code == 206
    assert partial.content == b"2345"
    assert partial.headers["content-range"] == "bytes 2-5/10"
    assert partial.headers["content-length"] == "4"

    open_ended = client.get(url, headers={"Range": "bytes=7-"})
    assert open_ended.status_code == 206
    assert open_ended.content == b"789"

    suffix = client.get(url, headers={"Range": "bytes=-3"})
    assert suffix.status_code == 206
    assert suffix.content == b"789"

    head = client.head(url, headers={"Range": "bytes=0-1"})
    assert head.status_code == 206
    assert head.content == b""
    assert head.headers["content-range"] == "bytes 0-1/10"
    assert head.headers["content-length"] == "2"


def test_dataset_file_etag_answers_304_and_rejects_stale_if_range(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    dataset_root = _write_dataset(nas_root, "lab/pick-cup")
    dataset = _register(database, nas_root)
    client = _client_for_nas(
        database=database, dispatcher=dispatcher, nas_root=nas_root
    )
    url = f"/api/v1/datasets/{dataset['id']}/files/data/chunk-000/file-000.parquet"
    etag = client.get(url).headers["etag"]

    unchanged = client.get(url, headers={"If-None-Match": etag, "Range": "bytes=0-1"})
    assert unchanged.status_code == 304
    assert unchanged.content == b""
    assert unchanged.headers["etag"] == etag
    assert client.get(url, headers={"If-None-Match": f"W/{etag}"}).status_code == 304
    assert client.head(url, headers={"If-None-Match": etag}).status_code == 304

    matching_range = client.get(url, headers={"Range": "bytes=2-3", "If-Range": etag})
    assert matching_range.status_code == 206
    assert matching_range.content == b"23"

    (dataset_root / "data" / "chunk-000" / "file-000.parquet").write_bytes(
        b"abcdefghijkl"
    )
    changed = client.get(url, headers={"If-None-Match": etag})
    assert changed.status_code == 200
    assert changed.content == b"abcdefghijkl"
    assert changed.headers["etag"] != etag
    # The browser holds bytes of the old version: never mix them with new ones.
    stale_range = client.get(url, headers={"Range": "bytes=2-3", "If-Range": etag})
    assert stale_range.status_code == 200
    assert stale_range.content == b"abcdefghijkl"


def test_dataset_file_etag_switch_off_keeps_no_store(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    _write_dataset(nas_root, "lab/pick-cup")
    dataset = _register(database, nas_root)
    settings = replace(Settings.from_env(), nas_root=nas_root, dataset_file_etag=False)
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    client = TestClient(app)
    url = f"/api/v1/datasets/{dataset['id']}/files/data/chunk-000/file-000.parquet"

    response = client.get(url, headers={"If-None-Match": "*"})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert "etag" not in response.headers


def test_dataset_file_rejects_invalid_ranges_and_path_escape(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    _write_dataset(nas_root, "lab/pick-cup")
    dataset = _register(database, nas_root)
    client = _client_for_nas(
        database=database, dispatcher=dispatcher, nas_root=nas_root
    )
    base = f"/api/v1/datasets/{dataset['id']}/files"
    file_url = f"{base}/data/chunk-000/file-000.parquet"

    for range_value in ("items=0-1", "bytes=20-30", "bytes=0-1,4-5", "bytes=-0"):
        response = client.get(file_url, headers={"Range": range_value})
        assert response.status_code == 416
        assert response.headers["content-range"] == "bytes */10"

    traversal = client.get(f"{base}/%2e%2e/meta/info.json")
    assert traversal.status_code in {400, 404}
    backslash = client.get(f"{base}/data%5C..%5Cmeta%5Cinfo.json")
    assert backslash.status_code == 400
    assert str(nas_root) not in traversal.text + backslash.text


def test_dataset_file_does_not_follow_file_or_directory_symlinks(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    dataset_root = _write_dataset(nas_root, "lab/pick-cup")
    outside = tmp_path / "outside.bin"
    outside.write_bytes(b"private")
    dataset = _register(database, nas_root)
    (dataset_root / "linked.bin").symlink_to(outside)
    (dataset_root / "linked-dir").symlink_to(tmp_path, target_is_directory=True)
    client = _client_for_nas(
        database=database, dispatcher=dispatcher, nas_root=nas_root
    )
    base = f"/api/v1/datasets/{dataset['id']}/files"

    assert client.get(f"{base}/linked.bin").status_code == 404
    assert client.get(f"{base}/linked-dir/outside.bin").status_code == 404


def test_dataset_file_requires_available_ready_registry_entry(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    incomplete_root = _write_dataset(nas_root, "lab/incomplete", ready=False)
    incomplete = _register(database, nas_root)
    client = _client_for_nas(
        database=database, dispatcher=dispatcher, nas_root=nas_root
    )

    not_ready = client.get(f"/api/v1/datasets/{incomplete['id']}/files/meta/info.json")
    assert not_ready.status_code == 409
    assert str(nas_root) not in not_ready.text

    for child in (incomplete_root / "meta").iterdir():
        child.unlink()
    (incomplete_root / "meta").rmdir()
    incomplete_root.rmdir()
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(
        storage_area="raw", records=[], scan_generation=generation
    )
    missing = client.get(f"/api/v1/datasets/{incomplete['id']}/files/meta/info.json")
    assert missing.status_code == 404
    assert (
        client.get("/api/v1/datasets/not-a-real-id/files/meta/info.json").status_code
        == 404
    )


# --- A <video> element gets a long range in parts (DATASETUI_DATASET_VIDEO_RANGE_BYTES) ---

VIDEO_PATH = "videos/observation.images.front/chunk-000/file-000.mp4"
VIDEO_BYTES = (bytes(range(256)) * 12)[:3000]
# What a browser sends with every request of a <video> element, and with no other.
FROM_VIDEO_ELEMENT = {"Sec-Fetch-Dest": "video"}


def _video_client(
    database: Database,
    dispatcher: RecordingDispatcher,
    tmp_path: Path,
    *,
    limit: int,
) -> tuple[TestClient, str, str]:
    """A registered dataset with a 3,000-byte .mp4, served with ``limit`` as
    the setting: the client, the video's URL and the parquet's."""
    nas_root = tmp_path / "nas"
    (nas_root / "raw").mkdir(parents=True)
    dataset_root = _write_dataset(nas_root, "lab/pick-cup")
    (dataset_root / VIDEO_PATH).parent.mkdir(parents=True)
    (dataset_root / VIDEO_PATH).write_bytes(VIDEO_BYTES)
    dataset = _register(database, nas_root)
    settings = replace(
        Settings.from_env(), nas_root=nas_root, dataset_video_range_bytes=limit
    )
    app = FastAPI()
    app.include_router(create_router(database, dispatcher, settings=settings))
    base = f"/api/v1/datasets/{dataset['id']}/files"
    return (
        TestClient(app),
        f"{base}/{VIDEO_PATH}",
        f"{base}/data/chunk-000/file-000.parquet",
    )


def test_video_element_gets_an_open_ended_range_in_parts(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    client, url, _ = _video_client(database, dispatcher, tmp_path, limit=1000)
    plain = client.get(url)

    first = client.get(url, headers={"Range": "bytes=0-", **FROM_VIDEO_ELEMENT})
    assert first.status_code == 206
    assert first.headers["content-range"] == "bytes 0-999/3000"
    assert first.headers["content-length"] == "1000"
    assert first.content == VIDEO_BYTES[:1000]
    assert first.headers["content-type"] == "video/mp4"
    assert first.headers["accept-ranges"] == "bytes"
    # Validators are those of the file, whatever part is sent.
    assert first.headers["etag"] == plain.headers["etag"]
    assert first.headers["cache-control"] == plain.headers["cache-control"]
    assert "last-modified" not in first.headers and "last-modified" not in plain.headers
    assert "vary" not in first.headers

    middle = client.get(url, headers={"Range": "bytes=1234-", **FROM_VIDEO_ELEMENT})
    assert middle.headers["content-range"] == "bytes 1234-2233/3000"
    assert middle.content == VIDEO_BYTES[1234:2234]

    # The last part is what is left, shorter than the bound.
    last = client.get(url, headers={"Range": "bytes=2500-", **FROM_VIDEO_ELEMENT})
    assert last.status_code == 206
    assert last.headers["content-range"] == "bytes 2500-2999/3000"
    assert last.headers["content-length"] == "500"
    assert last.content == VIDEO_BYTES[2500:]
    final_byte = client.get(url, headers={"Range": "bytes=2999-", **FROM_VIDEO_ELEMENT})
    assert final_byte.headers["content-range"] == "bytes 2999-2999/3000"
    assert final_byte.content == VIDEO_BYTES[2999:]

    # Asking again from where each answer ended, as a player does, gives the file.
    received, position, requests = b"", 0, 0
    while position < 3000:
        part = client.get(
            url, headers={"Range": f"bytes={position}-", **FROM_VIDEO_ELEMENT}
        )
        assert part.status_code == 206
        span, total = part.headers["content-range"].removeprefix("bytes ").split("/")
        assert total == "3000" and int(span.split("-")[0]) == position
        assert len(part.content) == int(part.headers["content-length"]) <= 1000
        received += part.content
        position = int(span.split("-")[1]) + 1
        requests += 1
    assert received == VIDEO_BYTES and requests == 3

    past_the_end = client.get(url, headers={"Range": "bytes=3000-", **FROM_VIDEO_ELEMENT})
    assert past_the_end.status_code == 416
    assert past_the_end.headers["content-range"] == "bytes */3000"


def test_video_element_range_with_an_end_is_cut_only_when_longer_than_the_bound(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    client, url, _ = _video_client(database, dispatcher, tmp_path, limit=1000)

    # Chrome's HTTP cache sends the element's "bytes=N-" as "bytes=N-<last byte>".
    to_the_end = client.get(url, headers={"Range": "bytes=1000-2999", **FROM_VIDEO_ELEMENT})
    assert to_the_end.status_code == 206
    assert to_the_end.headers["content-range"] == "bytes 1000-1999/3000"
    assert to_the_end.headers["content-length"] == "1000"
    assert to_the_end.content == VIDEO_BYTES[1000:2000]
    one_more = client.get(url, headers={"Range": "bytes=500-1500", **FROM_VIDEO_ELEMENT})
    assert one_more.headers["content-range"] == "bytes 500-1499/3000"

    # A range that fits is sent as asked.
    exact = client.get(url, headers={"Range": "bytes=500-1499", **FROM_VIDEO_ELEMENT})
    assert exact.headers["content-range"] == "bytes 500-1499/3000"
    assert exact.content == VIDEO_BYTES[500:1500]
    short = client.get(url, headers={"Range": "bytes=10-19", **FROM_VIDEO_ELEMENT})
    assert short.headers["content-range"] == "bytes 10-19/3000"
    assert short.content == VIDEO_BYTES[10:20]

    # The end of the file ("bytes=-N") is not a read forward: sent whole.
    suffix = client.get(url, headers={"Range": "bytes=-2000", **FROM_VIDEO_ELEMENT})
    assert suffix.headers["content-range"] == "bytes 1000-2999/3000"
    assert suffix.content == VIDEO_BYTES[1000:]


def test_other_clients_get_the_whole_range_they_ask_for(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    client, url, _ = _video_client(database, dispatcher, tmp_path, limit=1000)

    # curl -C -, wget -c, ffmpeg and library readers resume with "bytes=N-"
    # and send no Sec-Fetch-Dest header.
    whole = client.get(url, headers={"Range": "bytes=0-"})
    assert whole.status_code == 206
    assert whole.headers["content-range"] == "bytes 0-2999/3000"
    assert whole.headers["content-length"] == "3000"
    assert whole.content == VIDEO_BYTES
    resumed = client.get(url, headers={"Range": "bytes=1234-"})
    assert resumed.headers["content-range"] == "bytes 1234-2999/3000"
    assert resumed.content == VIDEO_BYTES[1234:]
    explicit = client.get(url, headers={"Range": "bytes=0-2999"})
    assert explicit.headers["content-range"] == "bytes 0-2999/3000"
    assert explicit.content == VIDEO_BYTES

    # fetch() ("empty"), a file opened or saved from a tab ("document"), an
    # <audio> element: not a <video> element.
    for destination in ("empty", "document", "audio", "", "video, empty"):
        other = client.get(
            url, headers={"Range": "bytes=0-", "Sec-Fetch-Dest": destination}
        )
        assert other.headers["content-range"] == "bytes 0-2999/3000", destination

    # Header values are compared without regard to case.
    for destination in ("Video", "VIDEO", " video "):
        cut = client.get(url, headers={"Range": "bytes=0-", "Sec-Fetch-Dest": destination})
        assert cut.headers["content-range"] == "bytes 0-999/3000", destination


def test_video_element_requests_that_keep_their_answer(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    client, url, parquet_url = _video_client(database, dispatcher, tmp_path, limit=4)

    # Without a range: the whole file.
    complete = client.get(url, headers=FROM_VIDEO_ELEMENT)
    assert complete.status_code == 200
    assert complete.headers["content-length"] == "3000"
    assert complete.content == VIDEO_BYTES
    assert "content-range" not in complete.headers
    etag = complete.headers["etag"]

    # HEAD without a range is how a reader learns the size.
    size = client.head(url)
    assert size.status_code == 200 and size.headers["content-length"] == "3000"
    assert client.head(url, headers={"Range": "bytes=0-"}).headers["content-range"] == (
        "bytes 0-2999/3000"
    )
    # HEAD answers with the headers GET would send.
    head = client.head(url, headers={"Range": "bytes=0-", **FROM_VIDEO_ELEMENT})
    assert head.status_code == 206
    assert head.content == b""
    assert head.headers["content-range"] == "bytes 0-3/3000"
    assert head.headers["content-length"] == "4"

    # Another file type through the same element is not a dataset video.
    parquet = client.get(parquet_url, headers={"Range": "bytes=0-", **FROM_VIDEO_ELEMENT})
    assert parquet.headers["content-range"] == "bytes 0-9/10"
    assert parquet.content == b"0123456789"

    # Validators work here too: 304, a matching If-Range, a stale one.
    unchanged = client.get(
        url, headers={"Range": "bytes=0-", "If-None-Match": etag, **FROM_VIDEO_ELEMENT}
    )
    assert unchanged.status_code == 304 and unchanged.content == b""
    matching = client.get(
        url, headers={"Range": "bytes=8-", "If-Range": etag, **FROM_VIDEO_ELEMENT}
    )
    assert matching.status_code == 206
    assert matching.headers["content-range"] == "bytes 8-11/3000"
    # What Chrome's HTTP cache sends for the element once it holds a part:
    # an end and its copy's validator. Cut the same way.
    cached = client.get(
        url,
        headers={"Range": "bytes=8-2999", "If-Range": etag, **FROM_VIDEO_ELEMENT},
    )
    assert cached.status_code == 206
    assert cached.headers["content-range"] == "bytes 8-11/3000"
    assert cached.content == VIDEO_BYTES[8:12]
    stale = client.get(
        url, headers={"Range": "bytes=8-", "If-Range": '"other"', **FROM_VIDEO_ELEMENT}
    )
    assert stale.status_code == 200 and stale.content == VIDEO_BYTES


def test_video_range_bound_switched_off_answers_the_whole_range(
    database: Database, dispatcher: RecordingDispatcher, tmp_path: Path
) -> None:
    client, url, _ = _video_client(database, dispatcher, tmp_path, limit=0)

    open_ended = client.get(url, headers={"Range": "bytes=0-", **FROM_VIDEO_ELEMENT})
    assert open_ended.status_code == 206
    assert open_ended.headers["content-range"] == "bytes 0-2999/3000"
    assert open_ended.content == VIDEO_BYTES
    explicit = client.get(url, headers={"Range": "bytes=100-2999", **FROM_VIDEO_ELEMENT})
    assert explicit.headers["content-range"] == "bytes 100-2999/3000"
    assert explicit.content == VIDEO_BYTES[100:]


def test_video_range_setting_from_the_environment(monkeypatch, caplog) -> None:
    monkeypatch.delenv("DATASETUI_DATASET_VIDEO_RANGE_BYTES", raising=False)
    assert Settings.from_env().dataset_video_range_bytes == 1024 * 1024
    assert Settings.__dataclass_fields__["dataset_video_range_bytes"].default == 1024 * 1024
    for value, expected in (
        ("0", 0),
        ("262144", 262144),
        (" 2048 ", 2048),
        ("-1", 0),
        ("", 1024 * 1024),
        # The words that turn other switches off turn this one off too.
        ("off", 0),
        ("False", 0),
        ("no", 0),
        ("10" * 20, int("10" * 20)),
    ):
        monkeypatch.setenv("DATASETUI_DATASET_VIDEO_RANGE_BYTES", value)
        assert Settings.from_env().dataset_video_range_bytes == expected, value
    assert "DATASETUI_DATASET_VIDEO_RANGE_BYTES" not in caplog.text

    # Every backend container gets the variable and every worker reads the
    # settings per job: a typo keeps the default instead of stopping them.
    for value in ("1MiB", "1e6", "abc"):
        monkeypatch.setenv("DATASETUI_DATASET_VIDEO_RANGE_BYTES", value)
        assert Settings.from_env().dataset_video_range_bytes == 1024 * 1024, value
    assert "DATASETUI_DATASET_VIDEO_RANGE_BYTES='abc'" in caplog.text


def test_video_element_range_rule() -> None:
    def answer(value: str, *, destination: str | None = "video", **changes) -> tuple:
        options = {"content_type": "video/mp4", "limit": 1000, **changes}
        selected = video_element_range(
            parse_byte_range(value, 3000), fetch_destination=destination, **options
        )
        return selected.start, selected.end

    assert answer("bytes=0-") == (0, 999)
    assert answer("bytes=5-") == (5, 1004)
    assert answer("bytes=5-2999") == (5, 1004)
    assert answer("bytes=5-1004") == (5, 1004)
    assert answer("bytes=2500-") == (2500, 2999)
    assert answer("bytes=-2000") == (1000, 2999)
    assert answer("bytes=0-", destination=None) == (0, 2999)
    assert answer("bytes=0-", destination="empty") == (0, 2999)
    assert answer("bytes=0-", limit=0) == (0, 2999)
    assert answer("bytes=0-", limit=10**40) == (0, 2999)
    assert answer("bytes=0-", content_type="application/octet-stream") == (0, 2999)
    assert (
        video_element_range(
            None, fetch_destination="video", content_type="video/mp4", limit=1000
        )
        is None
    )
    assert parse_byte_range("bytes=-5", 3000).suffix
    assert not parse_byte_range("bytes=5-", 3000).suffix
    assert not parse_byte_range("bytes=5-9", 3000).suffix
