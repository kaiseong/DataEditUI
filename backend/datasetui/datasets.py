from __future__ import annotations

import hashlib
import json
import logging
import os
import stat as stat_module
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Literal

from datasetui.content_integrity import ContentIntegrityError, dataset_tree_summary


StorageArea = Literal["raw", "derived"]
SUPPORTED_VERSIONS = frozenset({"v2.0", "v2.1", "v3.0"})
MAX_INFO_BYTES = 2 * 1024 * 1024
SKIPPED_DIRECTORIES = frozenset(
    {".git", ".cache", ".datasetui-trash", "__pycache__"}
)
# A dataset's own folders: the area walk does not list them (inspect_dataset
# walks the dataset once); other subfolders are still searched. Without
# DATASETUI_SCAN_PRUNE_DATASET_FOLDERS only meta/ is left out.
DATASET_CONTENT_DIRECTORIES = frozenset({"meta", "data", "videos", "images"})
# Trees with more directories are walked again on every scan.
MAX_RECORDED_DIRECTORIES = 2048
# A directory changed this close to the walk may change again within the
# same timestamp tick, so its tree is not recorded for reuse.
RACY_MTIME_NS = 2_000_000_000
# An .mp4 with more top-level boxes (a fragmented one) is not checked.
MAX_MP4_BOXES = 4096
# Top-level boxes a whole .mp4 holds (see _mp4_cut).
WHOLE_MP4_BOXES = frozenset({b"moov", b"mdat"})
# scan_error of a dataset with files cut short (see _truncated_files); the
# library reads the count and the first TRUNCATED_NAMED paths from it.
TRUNCATED_FILES_ERROR = "Dataset has truncated files"
TRUNCATED_NAMED = 3
logger = logging.getLogger("datasetui.datasets")


class DatasetRootUnavailableError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class DatasetCandidate:
    storage_area: StorageArea
    relative_path: str
    name: str
    codebase_version: str | None
    readiness: str
    robot_type: str | None
    total_episodes: int | None
    total_frames: int | None
    total_tasks: int | None
    fps: float | None
    fingerprint: str
    info_mtime_ns: int
    info_size: int
    scan_error: str | None
    total_bytes: int | None = None
    file_count: int | None = None
    root_device: int | None = None
    root_inode: int | None = None
    tree_directories_json: str | None = None
    # Data and video file counts against meta/info.json (see _file_check).
    file_check_json: str | None = None

    def as_record(self) -> dict[str, Any]:
        return {field: getattr(self, field) for field in self.__dataclass_fields__}


def scan_storage_area(
    nas_root: Path,
    storage_area: StorageArea,
    *,
    max_depth: int,
    on_discovered: Callable[[int], None] | None = None,
    previous: Mapping[str, Mapping[str, Any]] | None = None,
    prune_dataset_folders: bool = True,
    v30_episode_files: bool = True,
    file_ends: bool = False,
) -> list[dict[str, Any]]:
    """Every dataset under the area. ``previous`` maps relative paths to the
    registry's last scan of them (see ``inspect_dataset``).

    ``prune_dataset_folders`` (DATASETUI_SCAN_PRUNE_DATASET_FOLDERS) leaves
    a found dataset's DATASET_CONTENT_DIRECTORIES out of the area walk;
    false leaves out only its meta/ folder: the walk lists its data, videos
    and images folders too, finds datasets nested there, and any of them that
    cannot be read fails the whole area.
    ``v30_episode_files``, ``file_ends``: see ``inspect_dataset``."""
    if max_depth < 1 or max_depth > 20:
        raise ValueError("dataset scan max depth must be between 1 and 20")
    pruned = DATASET_CONTENT_DIRECTORIES if prune_dataset_folders else {"meta"}

    configured_root = nas_root / storage_area
    if (
        configured_root.is_symlink()
        or not configured_root.exists()
        or not configured_root.is_dir()
    ):
        raise DatasetRootUnavailableError(
            f"Dataset storage area is unavailable: {storage_area}"
        )
    area_root = configured_root.resolve(strict=True)
    candidates: list[dict[str, Any]] = []
    traversal_errors: list[OSError] = []

    for current, directory_names, _file_names in os.walk(
        area_root,
        topdown=True,
        followlinks=False,
        onerror=traversal_errors.append,
    ):
        current_path = Path(current)
        depth = len(current_path.relative_to(area_root).parts)
        directory_names[:] = sorted(
            name
            for name in directory_names
            if not _skip_directory(name)
            and not (current_path / name).is_symlink()
            and depth < max_depth
        )
        # A dataset is found at its root (a meta/ folder holding info.json),
        # so the walk never lists its meta, data and videos folders (when
        # pruned): the dataset's own check walks them once, and an unreadable
        # folder in there marks that dataset invalid instead of failing the
        # whole scan.
        if "meta" not in directory_names or not _has_dataset_info(
            current_path / "meta"
        ):
            continue
        relative_path = current_path.relative_to(area_root).as_posix()
        if relative_path == ".":
            relative_path = ""
        candidates.append(
            inspect_dataset(
                area_root=area_root,
                storage_area=storage_area,
                relative_path=relative_path,
                previous=(previous or {}).get(relative_path),
                v30_episode_files=v30_episode_files,
                file_ends=file_ends,
            ).as_record()
        )
        if on_discovered is not None:
            on_discovered(len(candidates))
        directory_names[:] = [name for name in directory_names if name not in pruned]

    if traversal_errors:
        raise DatasetRootUnavailableError(
            f"Dataset storage area could not be read completely: {storage_area}"
        )
    return candidates


def inspect_dataset(
    *,
    area_root: Path,
    storage_area: StorageArea,
    relative_path: str,
    previous: Mapping[str, Any] | None = None,
    v30_episode_files: bool = True,
    file_ends: bool = False,
) -> DatasetCandidate:
    """Read one dataset's metadata and check its tree. ``previous`` is the
    registry's last scan of the same path (readiness, file_count, total_bytes,
    tree_directories_json, file_check_json): when every directory it recorded
    is unchanged, the per-file walk is skipped (see ``_checked_tree``).

    A ready dataset also records how many data and video files it holds
    against meta/info.json (``file_check_json``, see ``_file_check``): a
    warning only, the readiness stays "ready". With ``v30_episode_files``
    (DATASETUI_SCAN_V30_EPISODE_FILES) a v3.0 dataset is held to the files
    its meta/episodes points to instead (see ``_episode_files``).

    With ``file_ends`` (DATASETUI_SCAN_FILE_ENDS) a walk also reads the end
    of every .mp4 and .parquet file (see ``_truncated_files``): one cut short
    makes the dataset "incomplete" (TRUNCATED_FILES_ERROR). Only a walk reads
    them; an incomplete dataset is walked again by every scan, so a copy
    that finished clears it."""
    dataset_root = area_root / relative_path
    error: str | None = None
    metadata: dict[str, Any] = {}
    raw = b""
    info_mtime_ns = 0
    info_size = 0

    try:
        raw, info_mtime_ns, info_size = _read_info_safely(area_root, relative_path)
        decoded = json.loads(raw)
        if not isinstance(decoded, dict):
            raise ValueError("top-level JSON value must be an object")
        metadata = decoded
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        error = f"Invalid meta/info.json: {exc}"
    except OSError:
        logger.warning(
            "unable to read dataset metadata in %s at relative path %r",
            storage_area,
            relative_path,
            exc_info=True,
        )
        error = "Unable to read meta/info.json safely"

    version = _optional_string(metadata.get("codebase_version"))
    if error:
        readiness = "invalid"
    elif version not in SUPPORTED_VERSIONS:
        readiness = "unsupported"
        error = "Unsupported or missing codebase_version"
    elif not isinstance(metadata.get("features"), dict):
        readiness = "invalid"
        error = "meta/info.json is missing the features object"
    elif (dataset_root / "data").is_symlink() or not (dataset_root / "data").is_dir():
        readiness = "incomplete"
        error = "Dataset data directory is missing"
    else:
        readiness = "ready"

    file_count: int | None = None
    total_bytes: int | None = None
    tree_directories_json: str | None = None
    file_check_json: str | None = None
    if readiness == "ready":
        # Stat-only walk: jobs refuse unsafe trees, so flag them at scan time.
        video_keys = _video_keys(metadata)
        try:
            file_count, total_bytes, tree_directories_json, layout = _checked_tree(
                dataset_root,
                previous,
                video_keys,
                episode_files=v30_episode_files and version == "v3.0",
                file_ends=file_ends,
            )
            truncated = layout.pop("truncated", [])
            file_check_json = json.dumps(
                _file_check(metadata, version, layout), separators=(",", ":")
            )
            if truncated:
                logger.warning(
                    "%d truncated files in dataset in %s at relative path %r, first %r",
                    len(truncated),
                    storage_area,
                    relative_path,
                    truncated[0],
                )
                readiness = "incomplete"
                error = _truncated_error(truncated)
        except ContentIntegrityError:
            logger.warning(
                "unsafe entry in dataset tree in %s at relative path %r",
                storage_area,
                relative_path,
                exc_info=True,
            )
            readiness = "invalid"
            error = "Dataset contains a symlink, an unsafe file or an unreadable folder"
    root_device, root_inode = _directory_identity(dataset_root)

    fingerprint_source = raw or error.encode()
    display_name = _display_name(relative_path, storage_area)
    return DatasetCandidate(
        storage_area=storage_area,
        relative_path=relative_path,
        name=display_name,
        codebase_version=version,
        readiness=readiness,
        robot_type=_optional_string(metadata.get("robot_type")),
        total_episodes=_optional_nonnegative_int(metadata.get("total_episodes")),
        total_frames=_optional_nonnegative_int(metadata.get("total_frames")),
        total_tasks=_optional_nonnegative_int(metadata.get("total_tasks")),
        fps=_optional_positive_number(metadata.get("fps")),
        fingerprint=hashlib.sha256(fingerprint_source).hexdigest(),
        info_mtime_ns=info_mtime_ns,
        info_size=info_size,
        scan_error=error,
        file_count=file_count,
        total_bytes=total_bytes,
        tree_directories_json=tree_directories_json,
        root_device=root_device,
        root_inode=root_inode,
        file_check_json=file_check_json,
    )


def _video_keys(metadata: Mapping[str, Any]) -> list[str]:
    """Feature keys stored as video files (dtype "video"), in info.json order."""
    features = metadata.get("features")
    if not isinstance(features, dict):
        return []
    return [
        key
        for key, feature in features.items()
        if isinstance(feature, dict) and feature.get("dtype") == "video"
    ]


def _file_layout(file_paths: list[str], video_keys: list[str]) -> dict[str, Any]:
    """Parquet files under data/ and .mp4 files under videos/ per video key
    (the folder named after the key: videos/chunk-000/<key>/ in v2.x,
    videos/<key>/chunk-000/ in v3.0)."""
    videos = dict.fromkeys(video_keys, 0)
    data_files = 0
    for path in file_paths:
        parts = path.split("/")
        if parts[0] == "data" and path.endswith(".parquet"):
            data_files += 1
        elif parts[0] == "videos" and path.endswith(".mp4"):
            key = next((part for part in parts[1:-1] if part in videos), None)
            if key is not None:
                videos[key] += 1
    return {"data_files": data_files, "video_files": videos}


def _recorded_layout(
    previous: Mapping[str, Any], video_keys: list[str], episode_files: bool
) -> dict[str, Any] | None:
    """The counts the last walk recorded, when they cover the same video keys
    and, with ``episode_files``, hold the meta/episodes facts too."""
    try:
        recorded = json.loads(previous.get("file_check_json") or "null")
    except ValueError:
        return None
    if not isinstance(recorded, dict):
        return None
    data_files = recorded.get("data_files")
    videos = recorded.get("video_files")
    if (
        not isinstance(data_files, int)
        or not isinstance(videos, dict)
        or set(videos) != set(video_keys)
        or not all(isinstance(count, int) for count in videos.values())
    ):
        return None
    layout = {"data_files": data_files, "video_files": dict(videos)}
    if not episode_files:
        return layout
    listed = _recorded_episodes(recorded.get("episodes"), video_keys)
    return None if listed is None else {**layout, "episodes": listed}


def _recorded_episodes(value: Any, video_keys: list[str]) -> dict[str, Any] | None:
    """The meta/episodes facts of the last walk (see ``_episode_files``) when
    they have the shape it writes and cover the same video keys."""

    def numbers(item: Any, size: int) -> bool:
        return (
            isinstance(item, list)
            and len(item) == size
            and all(type(number) is int for number in item)
        )

    if not isinstance(value, dict):
        return None
    videos = value.get("video")
    watched = value.get("watch")
    if (
        type(value.get("rows")) is not int
        or not numbers(value.get("data"), 3)
        or not isinstance(videos, dict)
        or set(videos) != set(video_keys)
        or not all(numbers(item, 2) for item in videos.values())
        or not isinstance(watched, list)
        or not all(
            isinstance(item, list)
            and len(item) == 3
            and isinstance(item[0], str)
            and numbers(item[1:], 2)
            for item in watched
        )
    ):
        return None
    return value


def _file_problem(
    what: str,
    key: str | None,
    files: int,
    expected: int,
    *,
    exact: bool,
    basis: str = "info",
    cut: int = 0,
) -> dict[str, Any]:
    return {
        "what": what,
        "key": key,
        "files": files,
        "expected": expected,
        "exact": exact,
        "basis": basis,
        "cut": cut,
    }


def _file_check(
    metadata: Mapping[str, Any], version: str | None, layout: dict[str, Any]
) -> dict[str, Any]:
    """The file counts with what the dataset's metadata says should be there.

    v2.0/v2.1 keep one parquet per episode and one video per episode and
    video key, so the counts must equal total_episodes ("exact", basis
    "info"). A v3.0 dataset whose meta/episodes was read (``episodes`` in the
    layout, see ``_episode_files``) must list total_episodes episodes, and
    every data and video file those episodes point to must be there (basis
    "episodes"); a data file whose end is not a parquet footer counts as
    "cut". Without those facts (DATASETUI_SCAN_V30_EPISODE_FILES=0) v3.0 only
    expects at least one data file and one file per video key.
    A short (or, in v2.x, surplus) count is listed in "problems": a copy or
    a recording still running, or files that went missing. It never changes
    readiness.
    """
    episodes = _optional_nonnegative_int(metadata.get("total_episodes"))
    listed = layout.get("episodes")
    problems: list[dict[str, Any]] = []
    if listed is not None:
        if episodes is not None and listed["rows"] != episodes:
            problems.append(
                _file_problem("episodes", None, listed["rows"], episodes, exact=True)
            )
        present, expected, cut = listed["data"]
        if present < expected or cut:
            problems.append(
                _file_problem(
                    "data", None, present, expected, exact=True, basis="episodes", cut=cut
                )
            )
        for key, (present, expected) in listed["video"].items():
            if present < expected:
                problems.append(
                    _file_problem(
                        "video", key, present, expected, exact=True, basis="episodes"
                    )
                )
    elif episodes is not None:
        exact = version in {"v2.0", "v2.1"}
        expected = episodes if exact else min(episodes, 1)
        counts = [("data", None, layout["data_files"])] + [
            ("video", key, count) for key, count in layout["video_files"].items()
        ]
        for what, key, files in counts:
            if (files != expected) if exact else (files < expected):
                problems.append(_file_problem(what, key, files, expected, exact=exact))
    return {**layout, "problems": problems}


def _checked_tree(
    dataset_root: Path,
    previous: Mapping[str, Any] | None,
    video_keys: list[str],
    *,
    episode_files: bool,
    file_ends: bool = False,
) -> tuple[int, int, str | None, dict[str, Any]]:
    """(file count, bytes, recorded directories, data/video file layout) of a
    tree that holds only regular files and directories. ``episode_files``
    adds what meta/episodes says to the layout (see ``_episode_files``);
    ``file_ends`` adds the walked files cut short ("truncated", see
    ``_truncated_files``). A reused record never has any: only a ready
    dataset is reused.

    Adding, removing, renaming or replacing an entry changes its directory's
    mtime and ctime, and a permission change (an unreadable folder) its
    ctime, so a tree whose every recorded directory still has the same
    device, inode, mtime and ctime has the same entries and types as when it
    was walked: it is not walked again (its byte count and layout are the
    recorded ones, so a file rewritten in place under the same name keeps
    its old size until its folder changes). Files whose content the layout
    depends on (meta/episodes, cut data files) are watched one by one, so
    one rewritten in place is read again. A record without the layout of
    the current video keys (written before schema 19, or info.json gained or
    lost a video key) is walked again. Anything else walks every file (one
    lstat each) and records the tree."""
    if (
        previous is not None
        and previous.get("readiness") == "ready"
        and isinstance(previous.get("file_count"), int)
        and isinstance(previous.get("total_bytes"), int)
        and (layout := _recorded_layout(previous, video_keys, episode_files))
        is not None
        and _directories_unchanged(dataset_root, previous.get("tree_directories_json"))
        and _files_unchanged(dataset_root, layout.get("episodes", {}).get("watch", []))
    ):
        return (
            previous["file_count"],
            previous["total_bytes"],
            previous["tree_directories_json"],
            layout,
        )
    started_ns = time.time_ns()
    file_paths: list[str] = []
    file_count, total_bytes, directories = dataset_tree_summary(
        dataset_root, file_paths=file_paths
    )
    recorded = None
    if len(directories) <= MAX_RECORDED_DIRECTORIES and all(
        max(mtime_ns, ctime_ns) < started_ns - RACY_MTIME_NS
        for *_, mtime_ns, ctime_ns in directories
    ):
        recorded = json.dumps(directories, separators=(",", ":"))
    layout = _file_layout(file_paths, video_keys)
    if episode_files:
        layout["episodes"] = _episode_files(dataset_root, file_paths, video_keys)
    if file_ends:
        layout["truncated"] = _truncated_files(dataset_root, file_paths)
    return file_count, total_bytes, recorded, layout


def _episode_files(
    dataset_root: Path, file_paths: list[str], video_keys: list[str]
) -> dict[str, Any]:
    """What a v3.0 dataset's meta/episodes says it holds, against the walked
    ``file_paths``: the episodes it lists ("rows"), and of the data and video
    files those point to (by chunk and file index, read as the viewer and
    jobs read them), how many are there ([present, expected], data also
    [.., cut]: present files whose end is not a parquet footer, a copy or a
    recording still writing them). v3.0 holds few, large data files, so
    their ends are read; videos are only counted. The meta/episodes files
    and the cut data files are watched ([path, size, mtime_ns], see
    ``_files_unchanged``) so a later scan reads them again once they change.
    A file that cannot be read counts as listing nothing or as cut."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    present = set(file_paths)
    kinds = [(None, "data", ".parquet")] + [
        (key, f"videos/{key}", ".mp4") for key in video_keys
    ]
    wanted: dict[str | None, set[str]] = {key: set() for key, _, _ in kinds}
    rows = 0
    watch: list[list[Any]] = []
    sources = sorted(
        path
        for path in file_paths
        if path.startswith("meta/episodes/") and path.endswith(".parquet")
    )
    for relative in sources:
        try:
            with _regular_file(dataset_root / relative) as (stream, status):
                watch.append([relative, status.st_size, status.st_mtime_ns])
                parquet = pq.ParquetFile(stream)
                names = set(parquet.schema_arrow.names)
                table = parquet.read(
                    columns=[
                        column
                        for _, prefix, _ in kinds
                        for column in (f"{prefix}/chunk_index", f"{prefix}/file_index")
                        if column in names
                    ]
                )
        except (OSError, ValueError, pa.ArrowException):
            logger.warning(
                "unable to read episode metadata %s of dataset %s",
                relative,
                dataset_root,
                exc_info=True,
            )
            if not watch or watch[-1][0] != relative:
                watch.append([relative, *_file_identity(dataset_root / relative)])
            continue
        rows += table.num_rows
        columns = {name: table.column(name).to_pylist() for name in table.column_names}
        missing = [0] * table.num_rows
        for key, prefix, suffix in kinds:
            for chunk, index in zip(
                columns.get(f"{prefix}/chunk_index", missing),
                columns.get(f"{prefix}/file_index", missing),
                strict=True,
            ):
                if type(chunk) is int and type(index) is int and chunk >= 0 and index >= 0:
                    wanted[key].add(f"{prefix}/chunk-{chunk:03d}/file-{index:03d}{suffix}")
    data = sorted(wanted[None] & present)
    cut = 0
    for relative in data:
        ending = _cut_parquet(dataset_root / relative)
        if ending is not None:
            cut += 1
            watch.append([relative, *ending])
    return {
        "rows": rows,
        "data": [len(data), len(wanted[None]), cut],
        "video": {
            key: [len(wanted[key] & present), len(wanted[key])] for key in video_keys
        },
        "watch": watch,
    }


@contextmanager
def _regular_file(path: Path) -> Iterator[tuple[BinaryIO, os.stat_result]]:
    """``path`` open for reading with its status; a symlink or anything but a
    regular file raises OSError."""
    descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        status = os.fstat(descriptor)
        if not stat_module.S_ISREG(status.st_mode):
            raise OSError(f"not a regular file: {path.name}")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            yield stream, status
    finally:
        os.close(descriptor)


def _cut_parquet(path: Path) -> list[int] | None:
    """[size, mtime_ns] of a parquet file that does not end in a footer (see
    ``_parquet_cut``) or cannot be read; None when it ends in one."""
    try:
        with _regular_file(path) as (stream, status):
            if not _parquet_cut(stream.fileno(), status.st_size):
                return None
    except OSError:
        return _file_identity(path)
    return [status.st_size, status.st_mtime_ns]


def _truncated_files(dataset_root: Path, file_paths: list[str]) -> list[str]:
    """The walked .mp4 and .parquet files of the dataset's own folders
    (DATASET_CONTENT_DIRECTORIES, hidden names left out: macOS "._" copies,
    partial downloads) whose end is missing, sorted: a copy, an upload or a
    recording that has not finished or stopped midway. A few small reads per
    file (on the NAS about 7 ms per mp4 and 3 ms per parquet). A file that
    cannot be read counts as cut, as in ``_cut_parquet``."""
    truncated: list[str] = []
    for relative in sorted(file_paths):
        parts = relative.split("/")
        name = parts[-1].lower()
        if parts[0] not in DATASET_CONTENT_DIRECTORIES or name.startswith("."):
            continue
        if name.endswith(".mp4"):
            cut = _mp4_cut
        elif name.endswith(".parquet"):
            cut = _parquet_cut
        else:
            continue
        try:
            with _regular_file(dataset_root / relative) as (stream, status):
                if cut(stream.fileno(), status.st_size):
                    truncated.append(relative)
        except OSError:
            logger.warning(
                "unable to read the end of %s in dataset %s",
                relative,
                dataset_root,
                exc_info=True,
            )
            truncated.append(relative)
    return truncated


def _parquet_cut(descriptor: int, size: int) -> bool:
    """Whether a parquet file lacks an end: it must start with "PAR1" and
    end with its footer length and "PAR1", the footer fitting in between."""
    if size < 12:
        return True
    tail = _read_at(descriptor, 8, size - 8)
    footer = int.from_bytes(tail[:4], "little")
    return not (
        tail[4:] == b"PAR1"
        and 0 < footer <= size - 12
        and _read_at(descriptor, 4, 0) == b"PAR1"
    )


def _mp4_cut(descriptor: int, size: int) -> bool | None:
    """Whether an .mp4 is cut short: its top-level boxes (32-bit size and
    type; size 1 is a 64-bit size after the type, 0 runs to the end of the
    file) must end exactly at the end of the file, and they must include
    the moov (ffmpeg writes it last, so a recording or a copy still running
    has none) and an mdat (a file with the moov first, cut before its
    media). None, not checked, past MAX_MP4_BOXES boxes (a fragmented
    file)."""
    offset = 0
    seen: set[bytes] = set()
    for _ in range(MAX_MP4_BOXES):
        if offset == size:
            return not WHOLE_MP4_BOXES <= seen
        header = _read_at(descriptor, 16, offset)
        if len(header) < 8:
            return True
        box_size, header_size = int.from_bytes(header[:4], "big"), 8
        if box_size == 1:
            if len(header) < 16:
                return True
            box_size, header_size = int.from_bytes(header[8:16], "big"), 16
        elif box_size == 0:
            box_size = size - offset
        if box_size < header_size or offset + box_size > size:
            return True
        seen.add(header[4:8])
        offset += box_size
    return not WHOLE_MP4_BOXES <= seen if offset == size else None


def _read_at(descriptor: int, length: int, offset: int) -> bytes:
    """``length`` bytes at ``offset``, fewer only at the end of the file."""
    chunks: list[bytes] = []
    while length > 0:
        chunk = os.pread(descriptor, length, offset)
        if not chunk:
            break
        chunks.append(chunk)
        length -= len(chunk)
        offset += len(chunk)
    return b"".join(chunks)


def _truncated_error(paths: list[str]) -> str:
    """TRUNCATED_FILES_ERROR with the count and the first TRUNCATED_NAMED
    paths: "Dataset has truncated files: 4 (a.mp4, b.mp4, c.mp4, ...)"."""
    named = ", ".join(paths[:TRUNCATED_NAMED])
    more = ", ..." if len(paths) > TRUNCATED_NAMED else ""
    return f"{TRUNCATED_FILES_ERROR}: {len(paths)} ({named}{more})"


def _file_identity(path: Path) -> list[int]:
    """[size, mtime_ns] of a file that could not be read, so a later scan
    tries again once it changes; [-1, -1] (try every scan) when even its
    status cannot be read."""
    try:
        metadata = os.stat(path, follow_symlinks=False)
    except OSError:
        return [-1, -1]
    return [metadata.st_size, metadata.st_mtime_ns]


def _files_unchanged(dataset_root: Path, watched: list[list[Any]]) -> bool:
    """Every watched file still has the size and mtime it was read with (a
    file rewritten in place leaves its folder unchanged)."""
    for relative, size, mtime_ns in watched:
        if Path(relative).is_absolute() or ".." in Path(relative).parts:
            return False
        try:
            metadata = os.stat(dataset_root / relative, follow_symlinks=False)
        except OSError:
            return False
        if not stat_module.S_ISREG(metadata.st_mode) or (
            metadata.st_size,
            metadata.st_mtime_ns,
        ) != (size, mtime_ns):
            return False
    return True


def _directories_unchanged(dataset_root: Path, recorded_json: Any) -> bool:
    if not isinstance(recorded_json, str):
        return False
    try:
        recorded = json.loads(recorded_json)
    except ValueError:
        return False
    if not isinstance(recorded, list) or not recorded:
        return False
    for item in recorded:
        if not isinstance(item, list) or len(item) != 5:
            return False
        relative, device, inode, mtime_ns, ctime_ns = item
        if (
            not isinstance(relative, str)
            or Path(relative).is_absolute()
            or ".." in Path(relative).parts
        ):
            return False
        try:
            metadata = os.stat(dataset_root / relative, follow_symlinks=False)
        except OSError:
            return False
        # Parents are recorded too, so a symlinked parent fails its own check.
        if not stat_module.S_ISDIR(metadata.st_mode) or (
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_mtime_ns,
            metadata.st_ctime_ns,
        ) != (device, inode, mtime_ns, ctime_ns):
            return False
    return True


def _directory_identity(path: Path) -> tuple[int | None, int | None]:
    try:
        metadata = os.stat(path, follow_symlinks=False)
    except OSError:
        return None, None
    if not stat_module.S_ISDIR(metadata.st_mode):
        return None, None
    return metadata.st_dev, metadata.st_ino


def _has_dataset_info(meta: Path) -> bool:
    info = meta / "info.json"
    return os.path.lexists(info) and not info.is_dir()


def _read_info_safely(area_root: Path, relative_path: str) -> tuple[bytes, int, int]:
    relative = Path(relative_path)
    if relative.is_absolute() or any(part in {".", ".."} for part in relative.parts):
        raise OSError("unsafe relative dataset path")

    directory_flags = os.O_RDONLY | os.O_CLOEXEC | os.O_DIRECTORY | os.O_NOFOLLOW
    file_flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
    directory_fd = os.open(area_root, directory_flags)
    try:
        for component in (*relative.parts, "meta"):
            next_fd = os.open(component, directory_flags, dir_fd=directory_fd)
            os.close(directory_fd)
            directory_fd = next_fd

        info_fd = os.open("info.json", file_flags, dir_fd=directory_fd)
        try:
            info_stat = os.fstat(info_fd)
            if not stat_module.S_ISREG(info_stat.st_mode):
                raise OSError("metadata is not a regular file")
            if info_stat.st_size > MAX_INFO_BYTES:
                raise OSError("metadata exceeds size limit")

            chunks: list[bytes] = []
            remaining = MAX_INFO_BYTES + 1
            while remaining:
                chunk = os.read(info_fd, min(64 * 1024, remaining))
                if not chunk:
                    break
                chunks.append(chunk)
                remaining -= len(chunk)
            raw = b"".join(chunks)
            if len(raw) > MAX_INFO_BYTES:
                raise OSError("metadata exceeds size limit")
            return raw, info_stat.st_mtime_ns, info_stat.st_size
        finally:
            os.close(info_fd)
    finally:
        os.close(directory_fd)


def _optional_string(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _optional_nonnegative_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _optional_positive_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    return float(value)


def _skip_directory(name: str) -> bool:
    return name in SKIPPED_DIRECTORIES or name.startswith(".incoming-")


def _display_name(relative_path: str, storage_area: StorageArea) -> str:
    parts = Path(relative_path).parts
    if (
        storage_area == "raw"
        and len(parts) == 5
        and parts[0] == "hf"
        and parts[1] == "rainbowrobotics"
        and parts[3] == "revisions"
    ):
        return parts[2]
    return Path(relative_path).name if relative_path else storage_area
