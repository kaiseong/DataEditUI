from __future__ import annotations

import hashlib
import logging
import multiprocessing
import os
import shutil
import sqlite3
import stat
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any


LOG = logging.getLogger(__name__)


class ContentIntegrityError(OSError):
    pass


_FILE_DIGEST_CACHE: OrderedDict[tuple, tuple[int, str]] = OrderedDict()
_FILE_DIGEST_CACHE_LIMIT = 200_000
_FILE_DIGEST_CACHE_LOCK = threading.Lock()
# Rows of the persistent digest store, least recently used first to go.
_DIGEST_STORE_LIMIT = 200_000
_DIGEST_STORE_FLUSH_SECONDS = 10.0
_COPY_CHUNK_BYTES = 8 * 1024 * 1024
_COPY_CHECK_SECONDS = 5.0
# Waits before trying the digest store's switch to WAL again (see _use_wal).
_WAL_SWITCH_DELAYS = (0.02, 0.05, 0.1, 0.2, 0.5)
_HASH_PROCESSES_DEFAULT = 6


def hash_processes() -> int:
    """DATASETUI_HASH_PROCESSES: trees tree_fingerprints hashes at once, each
    in its own child process (default 6; 1 hashes them here, one after
    another). A tree of small files costs Python time per file on one CPU,
    and threads share that CPU (8 threads were slower from the page cache), so
    separate processes are what use the worker's CPUs. For six trees of over
    90,000 files each: 40.4 -> 7.2 us per file from the page cache and
    61.0 -> 15.4 us from disk."""
    raw = os.environ.get("DATASETUI_HASH_PROCESSES", str(_HASH_PROCESSES_DEFAULT)).strip()
    try:
        return max(1, int(raw))
    except ValueError:
        LOG.warning(
            "DATASETUI_HASH_PROCESSES=%r is not a whole number; using %d",
            raw,
            _HASH_PROCESSES_DEFAULT,
        )
        return _HASH_PROCESSES_DEFAULT


def digest_store_path(settings: Any) -> Path | None:
    """SQLite file where verified file digests outlive the process
    (DATASETUI_FILE_DIGEST_CACHE), or None when the store is off."""
    if not getattr(settings, "file_digest_cache", False):
        return None
    return Path(settings.cache_root) / "integrity" / "file-digests.sqlite3"


def dataset_content_fingerprint(
    root: Path,
    *,
    reuse_file_digests: bool = False,
    on_bytes: Callable[[int, int], None] | None = None,
    digest_store: Path | None = None,
    moved_from: Path | None = None,
) -> str:
    return str(
        dataset_content_manifest(
            root,
            reuse_file_digests=reuse_file_digests,
            on_bytes=on_bytes,
            digest_store=digest_store,
            moved_from=moved_from,
        )["tree_sha256"]
    )


def _child_fingerprint(root: str) -> str:
    return dataset_content_fingerprint(Path(root))


def tree_fingerprints(
    roots: Sequence[Path], *, reuse_file_digests: bool = False
) -> Iterator[str]:
    """dataset_content_fingerprint of each root, in order. With more than one
    hash process (hash_processes) the trees are read in child processes,
    several at once, without digests remembered here; one by one here
    otherwise (``reuse_file_digests`` as in dataset_content_fingerprint). A
    failure is raised in order and the trees still waiting are not read."""
    processes = min(hash_processes(), len(roots))
    if processes <= 1:
        for root in roots:
            yield dataset_content_fingerprint(root, reuse_file_digests=reuse_file_digests)
        return
    # spawn: a fork of a worker that runs threads could inherit a held lock.
    pool = ProcessPoolExecutor(
        max_workers=processes, mp_context=multiprocessing.get_context("spawn")
    )
    try:
        futures = [pool.submit(_child_fingerprint, os.fspath(root)) for root in roots]
        for future in futures:
            yield future.result()
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def _file_identity(path: Path, metadata: os.stat_result) -> tuple:
    return (
        str(path),
        metadata.st_dev,
        metadata.st_ino,
        metadata.st_size,
        metadata.st_mtime_ns,
        metadata.st_ctime_ns,
    )


def _remember(identity: tuple, size: int, file_sha256: str) -> None:
    with _FILE_DIGEST_CACHE_LOCK:
        _FILE_DIGEST_CACHE[identity] = (size, file_sha256)
        _FILE_DIGEST_CACHE.move_to_end(identity)
        while len(_FILE_DIGEST_CACHE) > _FILE_DIGEST_CACHE_LIMIT:
            _FILE_DIGEST_CACHE.popitem(last=False)


def _use_wal(connection: sqlite3.Connection) -> None:
    """Put the digest store in WAL mode, which stays set in the file.

    A store already in WAL is not switched again. Processes that create the
    store at the same moment race for the switch, and SQLite fails the loser
    at once with "database is locked" instead of waiting (busy_timeout does
    not apply), so only that error of the switch is retried a few times.
    """
    for delay in (*_WAL_SWITCH_DELAYS, None):
        (mode,) = connection.execute("PRAGMA journal_mode").fetchone()
        if str(mode).lower() == "wal":
            return
        try:
            connection.execute("PRAGMA journal_mode = WAL")
            return
        except sqlite3.OperationalError as exc:
            if delay is None or "locked" not in str(exc):
                raise
        time.sleep(delay)


def _open_digest_store(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=5)
    try:
        connection.execute("PRAGMA busy_timeout = 5000")
        _use_wal(connection)
        connection.execute("PRAGMA synchronous = NORMAL")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS file_digests (path TEXT PRIMARY KEY, "
            "identity TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, "
            "used_at REAL NOT NULL)"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS file_digests_used_at ON file_digests(used_at)"
        )
    except BaseException:
        connection.close()
        raise
    return connection


def recorded_file_sha256(
    store: Path | None, path: Path, metadata: os.stat_result
) -> str | None:
    """The sha256 the digest store (digest_store_path) recorded for exactly
    this file identity: path, device, inode, size, mtime and ctime. None when
    there is no such record or no store; a store that cannot be read is
    logged and only costs a full read."""
    if store is None:
        return None
    try:
        connection = _open_digest_store(store)
        try:
            row = connection.execute(
                "SELECT identity, sha256 FROM file_digests WHERE path = ?",
                (os.path.abspath(path),),
            ).fetchone()
        finally:
            connection.close()
    except (OSError, sqlite3.Error) as exc:
        LOG.warning("file digest store %s is unavailable, hashing without it: %s", store, exc)
        return None
    if row is None or row[0] != _DigestStore._identity(_file_identity(path, metadata)):
        return None
    return str(row[1])


def record_file_sha256(
    store: Path | None, path: Path, metadata: os.stat_result, file_sha256: str
) -> None:
    """Record a digest just verified from a full read of the file whose
    identity ``metadata`` describes (see recorded_file_sha256)."""
    if store is None:
        return
    try:
        connection = _open_digest_store(store)
        try:
            connection.execute(
                "INSERT OR REPLACE INTO file_digests "
                "(path, identity, size, sha256, used_at) VALUES (?, ?, ?, ?, ?)",
                (
                    os.path.abspath(path),
                    _DigestStore._identity(_file_identity(path, metadata)),
                    metadata.st_size,
                    file_sha256,
                    time.time(),
                ),
            )
            connection.commit()
        finally:
            connection.close()
    except (OSError, sqlite3.Error) as exc:
        LOG.warning("file digest store %s is unavailable, hashing without it: %s", store, exc)


class _DigestStore:
    """Digests of the files below one root, kept in SQLite between processes.

    A row is used only while the file's path, device, inode, size, mtime and
    ctime all equal the ones stored with it, the rule of the in-process cache,
    so any write, replacement or metadata change forces a full re-hash. A
    store that cannot be read or written only costs re-hashing: it is logged
    and never fails the caller.
    """

    def __init__(self, path: Path, root: Path) -> None:
        self._path: Path | None = path
        prefix = os.path.join(os.path.abspath(root), "")
        # Every path that starts with prefix ("/root/"), in binary text order.
        self._range = (prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1))
        self._rows: dict[str, tuple[str, int, str]] = {}
        self._pending: list[tuple[str, str, int, str]] = []
        self._flushed = time.monotonic()
        try:
            connection = self._connect()
            try:
                self._rows = {
                    row[0]: (row[1], int(row[2]), row[3])
                    for row in connection.execute(
                        "SELECT path, identity, size, sha256 FROM file_digests "
                        "WHERE path >= ? AND path < ?",
                        self._range,
                    )
                }
            finally:
                connection.close()
        except (OSError, sqlite3.Error) as exc:
            self._disable(exc)

    @staticmethod
    def _identity(identity: tuple) -> str:
        return ":".join(str(value) for value in identity[1:])

    def _connect(self) -> sqlite3.Connection:
        assert self._path is not None
        return _open_digest_store(self._path)

    def _disable(self, exc: BaseException) -> None:
        LOG.warning(
            "file digest store %s is unavailable, hashing without it: %s",
            self._path,
            exc,
        )
        self._path = None
        self._rows = {}
        self._pending = []

    def get(self, path: Path, identity: tuple) -> tuple[int, str] | None:
        row = self._rows.get(os.path.abspath(path))
        if row is None or row[0] != self._identity(identity):
            return None
        return row[1], row[2]

    def put(self, path: Path, identity: tuple, size: int, file_sha256: str) -> None:
        if self._path is None:
            return
        self._pending.append(
            (os.path.abspath(path), self._identity(identity), size, file_sha256)
        )
        if (
            len(self._pending) >= 1000
            or time.monotonic() - self._flushed >= _DIGEST_STORE_FLUSH_SECONDS
        ):
            self._flush(complete=False)

    def close(self, *, complete: bool) -> None:
        """Write pending rows; after a complete scan also mark this root's rows
        as used and drop the least recently used rows above the limit."""
        self._flush(complete=complete)

    def _flush(self, *, complete: bool) -> None:
        if self._path is None or not (self._pending or complete):
            return
        now = time.time()
        try:
            connection = self._connect()
            try:
                connection.executemany(
                    "INSERT OR REPLACE INTO file_digests "
                    "(path, identity, size, sha256, used_at) VALUES (?, ?, ?, ?, ?)",
                    [(*row, now) for row in self._pending],
                )
                if complete:
                    connection.execute(
                        "UPDATE file_digests SET used_at = ? WHERE path >= ? AND path < ?",
                        (now, *self._range),
                    )
                    (count,) = connection.execute(
                        "SELECT COUNT(*) FROM file_digests"
                    ).fetchone()
                    if count > _DIGEST_STORE_LIMIT:
                        connection.execute(
                            "DELETE FROM file_digests WHERE path IN (SELECT path FROM "
                            "file_digests ORDER BY used_at LIMIT ?)",
                            (count - _DIGEST_STORE_LIMIT,),
                        )
                connection.commit()
            finally:
                connection.close()
        except (OSError, sqlite3.Error) as exc:
            self._disable(exc)
        self._pending = []
        self._flushed = time.monotonic()


def _file_digest(
    path: Path,
    metadata: os.stat_result,
    *,
    reuse: bool,
    store: _DigestStore | None = None,
    moved_from: Path | None = None,
) -> tuple[int, str]:
    identity = _file_identity(path, metadata)
    if reuse:
        with _FILE_DIGEST_CACHE_LOCK:
            cached = _FILE_DIGEST_CACHE.get(identity)
            moved = (
                _FILE_DIGEST_CACHE.get(_file_identity(moved_from, metadata))
                if cached is None and moved_from is not None
                else None
            )
        if moved is not None:
            # Renamed since it was hashed: same device, inode, size, mtime and ctime.
            _remember(identity, *moved)
            cached = moved
        if cached is None and store is not None:
            cached = store.get(path, identity)
            if cached is not None:
                _remember(identity, *cached)
        if cached is not None:
            return cached
    size, file_sha256, identity = hash_regular_file(path)
    if reuse:
        _remember(identity, size, file_sha256)
        if store is not None:
            store.put(path, identity, size, file_sha256)
    return size, file_sha256


def dataset_content_manifest(
    root: Path,
    *,
    reuse_file_digests: bool = False,
    on_bytes: Callable[[int, int], None] | None = None,
    digest_store: Path | None = None,
    include_files: bool = False,
    moved_from: Path | None = None,
) -> dict[str, Any]:
    """Hash every regular file.

    ``reuse_file_digests`` reuses a digest computed earlier in this process only
    while the file's device, inode, size, mtime and ctime are all unchanged. Any
    write, replacement or metadata change produces a new ctime and forces a full
    re-hash, so repeated verification of an immutable source stays cheap.
    ``digest_store`` (a SQLite file, see digest_store_path) also keeps those
    digests for other processes under the same rule: each RQ job runs in a
    fresh process.

    ``on_bytes(done, total)`` is called after each file, so a long hash of a
    large dataset can report measured progress.

    ``include_files`` adds ``files``: relative path -> (size, sha256), for
    copy_verified_files.

    ``moved_from`` is where the tree was before a rename: with
    ``reuse_file_digests``, a digest computed there is reused while the file's
    device, inode, size, mtime and ctime are unchanged.
    """
    entries = _safe_entries(root)
    expected_bytes = sum(metadata.st_size for _, metadata in entries)
    store = (
        _DigestStore(digest_store, root)
        if reuse_file_digests and digest_store is not None
        else None
    )

    tree = TreeDigest()
    files: dict[str, tuple[int, str]] = {}
    complete = False
    try:
        # One slice per file instead of Path.relative_to().as_posix() twice:
        # the same text (os.walk joins with "/"), and most of the time of a
        # repeated check of a tree whose digests are all remembered.
        head = os.fspath(root)
        if not head.endswith("/"):
            head += "/"

        def relative_path(path: Path) -> str:
            text = os.fspath(path)
            # A root such as Path(".") is not a prefix of its entries' text.
            if text.startswith(head):
                return text[len(head) :]
            return path.relative_to(root).as_posix()

        for relative, path, metadata in sorted(
            ((relative_path(path), path, metadata) for path, metadata in entries),
            key=lambda item: item[0],
        ):
            size, file_sha256 = _file_digest(
                path,
                metadata,
                reuse=reuse_file_digests,
                store=store,
                moved_from=None if moved_from is None else moved_from / relative,
            )
            tree.add(relative, size, file_sha256)
            if include_files:
                files[relative] = (size, file_sha256)
            if on_bytes is not None:
                on_bytes(tree.total_bytes, max(expected_bytes, tree.total_bytes))
        complete = True
    finally:
        if store is not None:
            store.close(complete=complete)
    manifest = tree.manifest()
    if include_files:
        manifest["files"] = files
    return manifest


class TreeDigest:
    """The tree hash every manifest shares: sha256 over one
    ``relative\\0size\\0sha256\\n`` line per file, in the order files are added
    (content fingerprints, output and Hugging Face manifests, preview artifacts)."""

    def __init__(self) -> None:
        self._digest = hashlib.sha256()
        self.file_count = 0
        self.total_bytes = 0

    def add(self, relative: str, size: int, file_sha256: str) -> None:
        self._digest.update(f"{relative}\0{size}\0{file_sha256}\n".encode())
        self.file_count += 1
        self.total_bytes += size

    def manifest(self) -> dict[str, Any]:
        return {
            "tree_sha256": self._digest.hexdigest(),
            "file_count": self.file_count,
            "total_bytes": self.total_bytes,
        }


def fresh_tree_manifest(
    root: Path,
    *,
    order: str = "walk",
    exclude_names: frozenset[str] = frozenset(),
    include_files: bool = False,
    remember: bool = False,
    on_bytes: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Manifest of the files under ``root`` as read now, never from a cached
    digest: copies and published outputs are verified against it.
    ``on_bytes(size)`` is called with each file's size after it is hashed.

    ``order`` keeps the file order each stored manifest was made with, so
    stored values stay valid: "walk" (os.walk, sorted subdirectories: output
    manifests), "filesystem" (os.walk in the directory's own order: Hugging
    Face revisions) or "path" (sorted relative paths, like the content
    fingerprint: preview artifacts). Files named in ``exclude_names`` are
    left out; ``include_files`` adds ``files``: relative path -> (size, sha256).
    ``remember`` keeps the digests for reuse_file_digests (same file identity).
    Unsafe entries raise ContentIntegrityError, as in every other tree hash.
    """
    entries = _safe_entries(root, sort_directories=order != "filesystem")
    if order == "path":
        entries = sorted(entries, key=lambda item: item[0].relative_to(root).as_posix())
    elif order not in {"walk", "filesystem"}:
        raise ValueError(f"unknown tree order {order!r}")
    tree = TreeDigest()
    files: dict[str, tuple[int, str]] = {}
    for path, _ in entries:
        if path.name in exclude_names:
            continue
        size, file_sha256, identity = hash_regular_file(path)
        if remember:
            _remember(identity, size, file_sha256)
        if on_bytes is not None:
            on_bytes(size)
        relative = path.relative_to(root).as_posix()
        tree.add(relative, size, file_sha256)
        if include_files:
            files[relative] = (size, file_sha256)
    manifest = tree.manifest()
    if include_files:
        manifest["files"] = files
    return manifest


def copy_tree_with_manifest(
    source_root: Path,
    destination: Path,
    *,
    order: str = "walk",
    on_bytes: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Copy the tree under ``source_root`` into the new folder ``destination``
    (folders, files and their metadata, as shutil.copytree with copy2 does)
    and return the manifest of the bytes copied: the value
    ``fresh_tree_manifest(source_root, order=order)`` gives, with every file
    read once instead of twice. A file that changes while it is read fails the
    copy. The copy is not read back; callers that need it verified hash it.
    ``on_bytes(size)`` follows each file.
    """
    if order not in {"walk", "path"}:
        raise ValueError(f"unknown tree order {order!r}")
    directories: list[tuple[Path, os.stat_result]] = []
    entries = _safe_entries(source_root, directory_stats=directories)
    if order == "path":
        entries = sorted(
            entries, key=lambda item: item[0].relative_to(source_root).as_posix()
        )
    destination.mkdir()
    for path, _ in directories[1:]:
        (destination / path.relative_to(source_root)).mkdir()
    tree = TreeDigest()
    for path, _ in entries:
        relative = path.relative_to(source_root).as_posix()
        target = destination / relative
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        except OSError as exc:
            raise ContentIntegrityError("dataset file is unavailable") from exc
        file_digest = hashlib.sha256()
        size = 0
        with os.fdopen(descriptor, "rb", buffering=0) as reader, open(
            target, "xb"
        ) as writer:
            before = os.fstat(reader.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ContentIntegrityError("dataset tree contains an unsafe file")
            while chunk := reader.read(_COPY_CHUNK_BYTES):
                writer.write(chunk)
                file_digest.update(chunk)
                size += len(chunk)
            after = os.fstat(reader.fileno())
        if not _unchanged(before, after, size):
            raise ContentIntegrityError("dataset file changed during copy")
        shutil.copystat(path, target, follow_symlinks=False)
        tree.add(relative, size, file_digest.hexdigest())
        if on_bytes is not None:
            on_bytes(size)
    for path, _ in reversed(directories):
        shutil.copystat(
            path, destination / path.relative_to(source_root), follow_symlinks=False
        )
    return tree.manifest()


def file_sha256(path: Path) -> str:
    """sha256 of one regular file, reusing a digest of the same file identity
    computed earlier in this process (e.g. while its dataset was verified)."""
    try:
        metadata = path.lstat()
    except OSError as exc:
        raise ContentIntegrityError("dataset file is unavailable") from exc
    if not stat.S_ISREG(metadata.st_mode):
        raise ContentIntegrityError("dataset tree contains an unsafe file")
    return _file_digest(path, metadata, reuse=True)[1]


def copy_verified_files(
    source_root: Path,
    destination: Path,
    files: dict[str, tuple[int, str]],
    *,
    on_bytes: Callable[[int, int], None] | None = None,
    check: Callable[[], None] | None = None,
) -> None:
    """Copy ``files`` (relative path -> (size, sha256) from a manifest of
    ``source_root``) into ``destination``, hashing each file while it is read.

    Bytes that differ from the manifest fail the copy, so the copy needs no
    second read to be verified. File metadata is copied as shutil.copy2 does,
    and each copy's digest is remembered for
    ``dataset_content_manifest(..., reuse_file_digests=True)`` while the
    copy's identity stays unchanged. ``check`` (a job lease check) runs every
    few seconds.
    """
    total = sum(size for size, _ in files.values())
    done = 0
    checked = time.monotonic()
    for relative, (expected_size, expected_sha256) in sorted(files.items()):
        parts = Path(relative).parts
        if Path(relative).is_absolute() or any(part in {"", ".", ".."} for part in parts):
            raise ContentIntegrityError("dataset file path is unsafe")
        if check is not None and time.monotonic() - checked >= _COPY_CHECK_SECONDS:
            check()
            checked = time.monotonic()
        source = source_root / relative
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            descriptor = os.open(source, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        except OSError as exc:
            raise ContentIntegrityError("dataset file is unavailable") from exc
        file_digest = hashlib.sha256()
        size = 0
        with os.fdopen(descriptor, "rb", buffering=0) as reader, open(
            target, "xb"
        ) as writer:
            before = os.fstat(reader.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ContentIntegrityError("dataset tree contains an unsafe file")
            while chunk := reader.read(_COPY_CHUNK_BYTES):
                writer.write(chunk)
                file_digest.update(chunk)
                size += len(chunk)
                done += len(chunk)
                if on_bytes is not None:
                    on_bytes(done, max(total, done))
            after = os.fstat(reader.fileno())
        if not _unchanged(before, after, size):
            raise ContentIntegrityError("dataset file changed during copy")
        if size != expected_size or file_digest.hexdigest() != expected_sha256:
            raise ContentIntegrityError("dataset file does not match its verified digest")
        shutil.copystat(source, target, follow_symlinks=False)
        _remember(_file_identity(target, target.lstat()), size, expected_sha256)


def dataset_tree_identity(root: Path) -> str:
    """Cheap, stat-only identity of every file in a dataset tree.

    Reads no file content. Any write, replacement, addition or removal changes
    the result (size, mtime or ctime moves), so comparing the value taken when
    a job starts with one taken before it publishes detects a source that was
    modified while the job ran. Unsafe entries raise like the full manifest.
    """
    digest = hashlib.sha256()
    for path, metadata in sorted(
        _safe_entries(root), key=lambda item: item[0].relative_to(root).as_posix()
    ):
        relative = path.relative_to(root).as_posix()
        digest.update(
            f"{relative}\0{metadata.st_dev}\0{metadata.st_ino}\0{metadata.st_size}"
            f"\0{metadata.st_mtime_ns}\0{metadata.st_ctime_ns}\n".encode()
        )
    return digest.hexdigest()


def dataset_tree_summary(
    root: Path,
    *,
    file_paths: list[str] | None = None,
) -> tuple[int, int, list[tuple[str, int, int, int, int]]]:
    """File count, total bytes and every directory's (relative path, device,
    inode, mtime_ns, ctime_ns), from one lstat per entry. Reads no file
    content; unsafe entries raise like the full manifest. ``file_paths``
    (when given) receives every file's path relative to ``root``."""
    directories: list[tuple[Path, os.stat_result]] = []
    files = _safe_entries(root, sort_directories=False, directory_stats=directories)
    if file_paths is not None:
        file_paths.extend(path.relative_to(root).as_posix() for path, _ in files)
    return (
        len(files),
        sum(metadata.st_size for _, metadata in files),
        [
            (
                path.relative_to(root).as_posix(),
                metadata.st_dev,
                metadata.st_ino,
                metadata.st_mtime_ns,
                metadata.st_ctime_ns,
            )
            for path, metadata in directories
        ],
    )


def _safe_entries(
    root: Path,
    *,
    sort_directories: bool = True,
    directory_stats: list[tuple[Path, os.stat_result]] | None = None,
) -> list[tuple[Path, os.stat_result]]:
    """Every regular file under ``root`` in os.walk order: each directory's
    files by name, then its subdirectories (by name, or in the directory's
    own order when ``sort_directories`` is false). Symlinks, special files
    and unreadable directories are rejected. ``directory_stats`` (when given)
    receives the root and every directory with its lstat result."""
    try:
        root_metadata = root.lstat()
    except OSError as exc:
        raise ContentIntegrityError("dataset root is unavailable") from exc
    # One lstat per entry: a symlink's own mode is S_IFLNK, never a directory
    # or a regular file, so no second is_symlink() stat is needed.
    if not stat.S_ISDIR(root_metadata.st_mode):
        raise ContentIntegrityError("dataset root is unsafe")
    if directory_stats is not None:
        directory_stats.append((root, root_metadata))

    entries: list[tuple[Path, os.stat_result]] = []
    traversal_errors: list[OSError] = []
    for current, directories, files in os.walk(
        root, followlinks=False, onerror=traversal_errors.append
    ):
        current_path = Path(current)
        if sort_directories:
            directories.sort()
        for name in directories:
            path = current_path / name
            try:
                metadata = path.lstat()
            except OSError as exc:
                raise ContentIntegrityError("dataset tree changed during scan") from exc
            if not stat.S_ISDIR(metadata.st_mode):
                raise ContentIntegrityError("dataset tree contains an unsafe directory")
            if directory_stats is not None:
                directory_stats.append((path, metadata))
        for name in sorted(files):
            path = current_path / name
            try:
                metadata = path.lstat()
            except OSError as exc:
                raise ContentIntegrityError("dataset tree changed during scan") from exc
            if not stat.S_ISREG(metadata.st_mode):
                raise ContentIntegrityError("dataset tree contains an unsafe file")
            entries.append((path, metadata))
    if traversal_errors:
        raise ContentIntegrityError("dataset tree could not be read completely")

    return entries


def hash_regular_file(path: Path) -> tuple[int, str, tuple]:
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except OSError as exc:
        raise ContentIntegrityError("dataset file is unavailable") from exc
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode):
            raise ContentIntegrityError("dataset tree contains an unsafe file")
        file_digest = hashlib.sha256()
        size = 0
        while chunk := os.read(descriptor, 1024 * 1024):
            file_digest.update(chunk)
            size += len(chunk)
        after = os.fstat(descriptor)
        if not _unchanged(before, after, size):
            raise ContentIntegrityError("dataset file changed during scan")
        return size, file_digest.hexdigest(), _file_identity(path, before)
    finally:
        os.close(descriptor)


def _unchanged(before: os.stat_result, after: os.stat_result, size: int) -> bool:
    """The file read between two fstat calls kept its identity and length."""
    return (
        (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
        == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)
        and size == after.st_size
        and before.st_ctime_ns == after.st_ctime_ns
    )
