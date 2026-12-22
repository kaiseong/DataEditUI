"""Free-space admission for jobs that write a whole dataset copy under staging_root.

Merge, curation, v2.1 conversion, Hugging Face import and upload, and PC copies
build their output (or a verified copy) in ``settings.staging_root`` before
publishing it, and several of them can run at once on the one staging disk. Each
reserves its expected size before writing: it starts only when the free space,
minus what the other running reservations still have to write, keeps
``settings.staging_min_free_bytes`` free. Otherwise it fails at once with the
numbers instead of hitting ENOSPC hours later and taking the other jobs with it.

A reservation is a small file its job keeps flock-ed until release. The kernel
drops the lock when the process dies, so a killed worker's reservation is ignored
(and removed) by the next job. Nothing else under staging is touched.
DATASETUI_STAGING_SPACE_CHECK=0 turns the check off.

Hugging Face downloads kept for a later try of the same revision
(DATASETUI_HF_IMPORT_RESUME) hold space no job shows, so a shortage message
also names their size and folder.
"""

from __future__ import annotations

import fcntl
import json
import os
import shutil
import stat
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import IO

from datasetui.config import Settings
from datasetui.transform_errors import CurationTransformError

GIB = 1024**3
RESERVATIONS_DIRECTORY = ".space-reservations"
# Where Hugging Face imports download (one folder per repository revision).
HF_IMPORT_DOWNLOADS_DIRECTORY = "hf-imports"


class StagingSpaceError(CurationTransformError):
    """Too little free staging space to start the job."""


@dataclass
class StagingReservation:
    path: Path
    handle: IO[str]  # holds the flock that marks the reservation as live

    def release(self) -> None:
        try:
            self.path.unlink(missing_ok=True)
        finally:
            self.handle.close()


def tree_bytes(root: Path) -> int:
    """Size of the regular files under ``root``; an estimate, unreadable entries count 0."""
    total = 0
    for current, _directories, files in os.walk(
        root, followlinks=False, onerror=lambda _error: None
    ):
        for name in files:
            try:
                metadata = os.lstat(os.path.join(current, name))
            except OSError:
                continue
            if stat.S_ISREG(metadata.st_mode):
                total += metadata.st_size
    return total


def reserve_staging_space(
    settings: Settings,
    *,
    path: Path,
    required_bytes: int | Callable[[], int],
    written_bytes: int = 0,
) -> StagingReservation | None:
    """Reserve ``required_bytes`` for the job writing under ``path``.

    ``required_bytes`` may be a function, such as a walk of the NAS source tree:
    it runs only when the check is on. ``written_bytes`` of them are already
    under ``path`` (a resumed download), so only the rest has to fit. Raises
    StagingSpaceError when the space is not there. Returns None when the check
    is turned off. Release the reservation when the job stops writing.
    """
    if not settings.staging_space_check:
        return None
    if callable(required_bytes):
        required_bytes = required_bytes()
    directory = settings.staging_root / RESERVATIONS_DIRECTORY
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        pending, others, writing = _pending_bytes(directory)
        free = shutil.disk_usage(settings.staging_root).free
        available = free - pending - settings.staging_min_free_bytes
        needed = max(0, required_bytes - written_bytes)
        if needed > available:
            raise StagingSpaceError(
                f"작업 공간(staging) 부족: 이 작업에 약 {_gib(needed)}가 필요하지만 "
                f"{_gib(max(0, available))}만 쓸 수 있습니다 (남은 공간 {_gib(free)}, "
                f"실행 중인 다른 작업 {others}개가 더 쓸 {_gib(pending)}와 "
                f"최소 여유 {_gib(settings.staging_min_free_bytes)} 제외). "
                + _kept_downloads_text(settings.staging_root, writing | {path})
                + "다른 작업이 끝난 뒤 다시 실행하거나 관리자에게 공간 확보를 요청하세요."
            )
        reservation = directory / f"{uuid.uuid4().hex}.json"
        handle = reservation.open("w+", encoding="utf-8")
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            handle.write(json.dumps({"bytes": required_bytes, "path": str(path)}))
            handle.flush()
        except BaseException:
            reservation.unlink(missing_ok=True)
            handle.close()
            raise
    return StagingReservation(reservation, handle)


def release_staging_space(reservation: StagingReservation | None) -> None:
    if reservation is not None:
        reservation.release()


def release_before_publishing(
    settings: Settings, reservation: StagingReservation | None
) -> None:
    """For a job whose outputs are finished: only their copy to ``derived`` is left.

    On another disk (the NAS) the copy takes no staging space: the room that
    LeRobot's copies took is free for other jobs. On one disk the copy needs it.
    """
    if not _datasets_on_staging_disk(settings):
        release_staging_space(reservation)


def _datasets_on_staging_disk(settings: Settings) -> bool:
    derived = os.stat(settings.nas_root / "derived")
    return derived.st_dev == os.stat(settings.staging_root).st_dev


def _pending_bytes(directory: Path) -> tuple[int, int, set[Path]]:
    """Bytes the live reservations have yet to write, how many there are,
    and the folders they write."""
    pending = 0
    live = 0
    writing: set[Path] = set()
    for entry in directory.glob("*.json"):
        try:
            handle = entry.open("r", encoding="utf-8")
        except FileNotFoundError:
            continue
        with handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                live += 1
                try:
                    value = json.loads(handle.read())
                    reserved = int(value["bytes"])
                    path = Path(value["path"])
                    written = tree_bytes(path)
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                writing.add(path)
                pending += max(0, reserved - written)
                continue
            # Nobody holds it: the job that made it has ended without releasing.
            entry.unlink(missing_ok=True)
    return pending, live, writing


def _kept_downloads_text(staging_root: Path, writing: set[Path]) -> str:
    """The Hugging Face downloads under staging that no running job writes
    (kept for a later try of the same revision, or left by a killed
    worker), for a shortage message; empty when there are none."""
    root = staging_root / HF_IMPORT_DOWNLOADS_DIRECTORY
    try:
        kept = [
            entry
            for entry in root.iterdir()
            if entry not in writing and entry.is_dir() and not entry.is_symlink()
        ]
    except OSError:
        return ""
    sizes = [size for size in map(tree_bytes, kept) if size]
    if not sizes:
        return ""
    return (
        f"이전 Hugging Face 가져오기가 남긴 다운로드 {len(sizes)}개가 "
        f"{_gib(sum(sizes))}를 차지합니다({root}). 같은 리비전을 다시 가져오면 "
        "이어받지만, 그럴 계획이 없으면 지워서 공간을 확보할 수 있습니다. "
    )


def _gib(value: int) -> str:
    return f"{value / GIB:.1f} GiB"
