"""Give upstream only private byte copies, never writable source hardlinks."""

from __future__ import annotations

import hashlib
import os
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from datasetui.config import _enabled
from datasetui.content_integrity import (
    ContentIntegrityError,
    _file_identity,
    _remember,
    dataset_tree_identity,
    dataset_tree_summary,
)
from datasetui.job_progress import ByteProgress
from datasetui.transform_errors import CurationTransformError


def _identity(value):
    return (
        value.st_dev,
        value.st_ino,
        value.st_size,
        value.st_mtime_ns,
        value.st_ctime_ns,
    )


def private_source_stat_check() -> bool:
    """DATASETUI_PRIVATE_SOURCE_STAT_CHECK (on by default): the source tree's
    stat identity (path, device, inode, size, mtime and ctime of every file)
    taken before the copy, right after it and when processing ends stands in
    for hashing the whole source three more times. Any write, replacement,
    addition or removal changes it. A file changed in the minute before the
    copy could change again within the same timestamp tick unseen, so those
    files are hashed again and compared with the digest taken while copying."""
    return _enabled("DATASETUI_PRIVATE_SOURCE_STAT_CHECK")


def official_subset_shared_copy() -> bool:
    """DATASETUI_OFFICIAL_SUBSET_SHARED_COPY (on by default): the outputs of
    one curation job that the pinned LeRobot split_dataset writes (a
    Train/Eval pair) are split from one protected copy of the source, made
    once, and the source is checked unchanged until the last of them is built.
    Off, each output copies the whole source for itself."""
    return _enabled("DATASETUI_OFFICIAL_SUBSET_SHARED_COPY")


# Files whose ctime is this close to the start of the capture are compared by
# content as well: a second write within one timestamp tick keeps the stat
# identity. Generous for coarse NAS timestamps and small clock offsets: the
# ctime comes from the file server's clock and the start from this worker's,
# so this assumes the two differ by less than a minute. A server clock
# further behind makes a just-changed file look older, and only its stat
# identity is compared.
RECENT_CHANGE_NS = 60 * 10**9


def _tree_identity(root: Path) -> str:
    try:
        return dataset_tree_identity(root)
    except ContentIntegrityError as exc:
        raise CurationTransformError(
            "Official operation source contains a symlink or special file"
        ) from exc


def _tree_bytes(root: Path) -> int:
    try:
        return dataset_tree_summary(root)[1]
    except ContentIntegrityError as exc:
        raise CurationTransformError(
            "Official operation source contains a symlink or special file"
        ) from exc


def _copy_directory(descriptor, destination, manifest, changed, relative, progress):
    """Copy and hash every file; ``changed[key]`` is each file's ctime.

    With the stat check, each copy's digest is remembered under the copy's
    identity, so the official operation's checks of its private copies hash
    only files that changed since."""
    for name in sorted(os.listdir(descriptor)):
        metadata = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
        key = f"{relative}/{name}" if relative else name
        if stat.S_ISDIR(metadata.st_mode):
            child = os.open(
                name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
            )
            try:
                (destination / name).mkdir()
                _copy_directory(
                    child, destination / name, manifest, changed, key, progress
                )
            finally:
                os.close(child)
        elif stat.S_ISREG(metadata.st_mode):
            child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=descriptor)
            digest = hashlib.sha256()
            size = 0
            try:
                before = os.fstat(child)
                if not stat.S_ISREG(before.st_mode) or _identity(before) != _identity(
                    metadata
                ):
                    raise CurationTransformError(
                        "Source changed while preparing private input"
                    )
                with (destination / name).open("xb") as output:
                    while block := os.read(child, 1024 * 1024):
                        digest.update(block)
                        output.write(block)
                        size += len(block)
                        progress(len(block), f"원본 보호용 복사 · {key}")
                if _identity(before) != _identity(os.fstat(child)):
                    raise CurationTransformError(
                        "Source changed while preparing private input"
                    )
            finally:
                os.close(child)
            manifest[key] = digest.hexdigest()
            changed[key] = before.st_ctime_ns
            if private_source_stat_check():
                target = destination / name
                _remember(_file_identity(target, target.lstat()), size, manifest[key])
        else:
            raise CurationTransformError("Source contains a symlink or special file")


class _SourceCheck:
    """One source's state before the copy, compared again later."""

    def __init__(self, root: Path, stat_check: bool, progress) -> None:
        from datasetui.official.operations import inventory

        self.root = root
        self.stat_check = stat_check
        self.started_ns = time.time_ns()
        self.recent: list[str] = []
        self.copied: dict[str, str] = {}
        self.baseline = (
            _tree_identity(root)
            if stat_check
            else inventory(root, on_bytes=lambda size: progress(size, "원본 해시 확인"))
        )

    def copied_from(self, copied: dict[str, str], changed: dict[str, int]) -> None:
        self.copied = copied
        self.recent = [
            key
            for key, ctime in changed.items()
            if ctime >= self.started_ns - RECENT_CHANGE_NS
        ]

    def unchanged(self, on_bytes=None) -> bool:
        from datasetui.content_integrity import hash_regular_file
        from datasetui.official.operations import inventory

        if not self.stat_check:
            return inventory(self.root, on_bytes=on_bytes) == self.baseline
        if _tree_identity(self.root) != self.baseline:
            return False
        try:
            return all(
                hash_regular_file(self.root / key)[1] == self.copied[key]
                for key in self.recent
            )
        except ContentIntegrityError:
            return False


@contextmanager
def private_sources(roots: list[Path], parent: Path, *, on_progress=None):
    """Private byte copies of ``roots`` for the duration of the block. Raises when
    a source changes before the block ends, so the result is not published.

    Progress ("preparing", bytes) covers the copy and, with
    DATASETUI_PRIVATE_SOURCE_STAT_CHECK=0, the source hashes around it.
    """
    stat_check = private_source_stat_check()
    for root in roots:
        if root.is_symlink() or not root.is_dir():
            raise CurationTransformError("Unsafe official operation source")
    sizes = [_tree_bytes(root) for root in roots]
    # Without the stat check every source is read three times before the
    # block: hashed, copied and hashed again (the last check reports nothing).
    progress = ByteProgress(
        on_progress, stage="preparing", total=sum(sizes) * (1 if stat_check else 3)
    )

    with tempfile.TemporaryDirectory(
        prefix=".official-inputs-", dir=parent
    ) as temporary:
        copies, checks = [], []
        for index, root in enumerate(roots):
            check = _SourceCheck(root, stat_check, progress)
            copy = Path(temporary) / str(index)
            copy.mkdir()
            descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                copied: dict[str, str] = {}
                changed: dict[str, int] = {}
                _copy_directory(descriptor, copy, copied, changed, "", progress)
            finally:
                os.close(descriptor)
            check.copied_from(copied, changed)
            if (not stat_check and copied != check.baseline) or not check.unchanged(
                None if stat_check else lambda size: progress(size, "원본 해시 확인")
            ):
                raise CurationTransformError(
                    "Source changed during protected input capture"
                )
            copies.append(copy)
            checks.append(check)
        try:
            yield copies
        finally:
            if not all(check.unchanged() for check in checks):
                raise CurationTransformError(
                    "Original source changed during processing; refuse publication"
                )
