"""Copies source video files into a new dataset without re-encoding."""

from __future__ import annotations

import os
import stat
from pathlib import Path

from datasetui.job_progress import ProgressCallback, report_progress
from datasetui.transform_errors import CurationTransformError


_COPY_CHUNK_BYTES = 1024 * 1024


def _open_regular_file(path: Path, root: Path) -> int:
    try:
        relative = path.relative_to(root)
    except ValueError as exc:
        raise CurationTransformError("Source episode video is unavailable") from exc
    if not relative.parts or any(part in {"", ".", ".."} for part in relative.parts):
        raise CurationTransformError("Source episode video is unavailable")
    opened: list[int] = []
    try:
        current = os.open(
            root, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_DIRECTORY
        )
        opened.append(current)
        for component in relative.parts[:-1]:
            current = os.open(
                component,
                os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_DIRECTORY,
                dir_fd=current,
            )
            opened.append(current)
        descriptor = os.open(
            relative.parts[-1],
            os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=current,
        )
    except OSError as exc:
        raise CurationTransformError("Source episode video is unavailable") from exc
    finally:
        for directory in reversed(opened):
            os.close(directory)
    metadata = os.fstat(descriptor)
    if not stat.S_ISREG(metadata.st_mode):
        os.close(descriptor)
        raise CurationTransformError("Source episode video is unavailable")
    return descriptor


def _regular_file_size(path: Path, root: Path) -> int:
    descriptor = _open_regular_file(path, root)
    try:
        return os.fstat(descriptor).st_size
    finally:
        os.close(descriptor)


def _copy_regular_file(
    source: Path,
    destination: Path,
    source_root: Path,
    *,
    copied: int,
    total: int,
    on_progress: ProgressCallback | None,
) -> int:
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor = _open_regular_file(source, source_root)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode):
            raise CurationTransformError("Source episode video is unavailable")
        with os.fdopen(descriptor, "rb", closefd=False) as input_stream:
            with destination.open("xb") as output_stream:
                while True:
                    chunk = input_stream.read(_COPY_CHUNK_BYTES)
                    if not chunk:
                        break
                    output_stream.write(chunk)
                    copied += len(chunk)
                    report_progress(
                        on_progress,
                        stage="video",
                        completed=copied,
                        total=total,
                        unit="bytes",
                        current_item="원본 영상 복사 (재인코딩 없음)",
                    )
        after = os.fstat(descriptor)
        if (
            before.st_dev,
            before.st_ino,
            before.st_size,
            before.st_mtime_ns,
            before.st_ctime_ns,
        ) != (
            after.st_dev,
            after.st_ino,
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            raise CurationTransformError("Source episode video changed during merge")
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        os.close(descriptor)
    return copied


def copy_videos(
    copies: list[tuple[Path, Path, Path]], on_progress: ProgressCallback | None
) -> None:
    if not copies:
        return
    total = sum(_regular_file_size(source, root) for source, _, root in copies)
    copied = 0
    report_progress(
        on_progress,
        stage="video",
        completed=0,
        total=total,
        unit="bytes",
        current_item="원본 영상 복사 (재인코딩 없음)",
        force=True,
    )
    for source, destination, source_root in copies:
        copied = _copy_regular_file(
            source,
            destination,
            source_root,
            copied=copied,
            total=total,
            on_progress=on_progress,
        )
    report_progress(
        on_progress,
        stage="video",
        completed=copied,
        total=total,
        unit="bytes",
        current_item="원본 영상 복사 (재인코딩 없음)",
        force=True,
    )
