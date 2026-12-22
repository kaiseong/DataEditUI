"""Immutable frame snapshots: content-verified single-frame reads."""

from __future__ import annotations

from dataclasses import dataclass

import hashlib
import json
import os
import stat
import threading
import uuid
from collections import OrderedDict
from io import BytesIO
from pathlib import Path
from typing import Any, NamedTuple

from PIL import Image

from datasetui.config import Settings
from datasetui.database import Database, RecipeRevisionMismatchError
from datasetui.dataset_io.files import safe_dataset_root
from datasetui.segmentation.media import decode_frame, MAX_IMAGE_PIXELS
from datasetui.segmentation.paths import safe_regular_path
from datasetui.segmentation.source import load_source


# Verified digests by full file identity. A per-episode dataset has one video
# per episode and camera, so a few thousand entries keep a whole review session
# from re-reading videos it already checked (about 300 bytes each).
_DIGEST_CACHE_LIMIT = 4096


class _FileIdentity(NamedTuple):
    path: str
    device: int
    inode: int
    size: int
    mtime_ns: int
    ctime_ns: int


_digest_cache: OrderedDict[_FileIdentity, str] = OrderedDict()


# Guards the cache and the in-flight map only, never a file read: requests for
# other files proceed while one large video is hashed.
_digest_cache_lock = threading.Lock()
# One lock per file identity being hashed: concurrent requests for the same
# file wait for one read instead of each reading it.
_digest_in_flight: dict[_FileIdentity, threading.Lock] = {}


def create_frame_snapshot(
    database: Database,
    settings: Settings,
    dataset_id: str,
    scope: dict[str, Any],
) -> str:
    """Hash the source and store which video file, start frame and length each
    episode and camera has. Returns the token that frame requests use."""
    fingerprint, scope_episodes, scope_video_keys = _validate_scope(scope)
    root, source = load_source(
        database,
        settings,
        dataset_id,
        fingerprint,
        verify_content=True,
    )
    if scope_video_keys != list(source.video_keys):
        raise RecipeRevisionMismatchError(dataset_id)

    total_episodes = int(source.info.get("total_episodes", 0))
    if len(scope_episodes) != total_episodes:
        raise RecipeRevisionMismatchError(dataset_id)

    registry_fingerprint = database.get_dataset(dataset_id)["fingerprint"]
    refs: list[dict[str, Any]] = []
    video_digests: dict[str, str] = {}
    for episode_index, descriptor in enumerate(scope_episodes):
        if descriptor["episode_index"] != episode_index:
            raise RecipeRevisionMismatchError(dataset_id)
        data, metadata = source.episode(episode_index)
        frame_count = len(data)
        if descriptor["length"] != frame_count:
            raise RecipeRevisionMismatchError(dataset_id)
        for video_key in scope_video_keys:
            path, start = source.video_source(episode_index, video_key, metadata)
            if isinstance(start, bool) or not isinstance(start, int) or start < 0:
                raise RecipeRevisionMismatchError(dataset_id)
            path = safe_snapshot_path(root, path)
            relative_path = path.relative_to(root).as_posix()
            digest = video_digests.get(relative_path)
            if digest is None:
                digest = verified_file_sha256(path)
                video_digests[relative_path] = digest
            refs.append(
                {
                    "registry_fingerprint": registry_fingerprint,
                    "episode_index": episode_index,
                    "video_key": video_key,
                    "video_path": relative_path,
                    "start": start,
                    "count": frame_count,
                    "sha256": digest,
                }
            )

    # Hashing the videos may take time. Recheck the complete source immediately
    # before publishing the snapshot so it cannot bind a mixed tree revision.
    load_source(
        database,
        settings,
        dataset_id,
        fingerprint,
        verify_content=True,
    )
    token = str(uuid.uuid4())
    database.insert_segmentation_frame_snapshot(
        token,
        dataset_id,
        fingerprint,
        json.dumps(refs, sort_keys=True, separators=(",", ":")),
    )
    return token


@dataclass(frozen=True)
class SnapshotVideo:
    """One episode's camera video exactly as a frame snapshot pinned it."""

    root: Path
    path: Path
    start: int
    count: int
    sha256: str
    identity: "_FileIdentity"


def snapshot_episode_video(
    database: Database,
    settings: Settings,
    dataset_id: str,
    token: str,
    episode_index: int,
    video_key: str,
) -> SnapshotVideo:
    """Resolve and content-verify the video a frame snapshot refers to."""
    _validate_uuid_token(token)
    if (
        isinstance(episode_index, bool)
        or not isinstance(episode_index, int)
        or episode_index < 0
        or not isinstance(video_key, str)
        or not video_key
    ):
        raise ValueError("프레임 선택이 올바르지 않습니다. 화면을 새로 고친 뒤 다시 고르세요.")

    row = database.get_segmentation_frame_snapshot(token, dataset_id)
    if row is None:
        raise ValueError("프레임 목록이 만료되었거나 없습니다. 화면을 새로 고친 뒤 다시 시도하세요.")

    record = database.get_dataset(dataset_id)
    reference = _select_reference(
        row["refs_json"], episode_index=episode_index, video_key=video_key
    )
    fingerprint = str(reference.get("registry_fingerprint", row["fingerprint"]))
    if (
        not record["available"]
        or record["readiness"] != "ready"
        or record["fingerprint"] != fingerprint
    ):
        raise RecipeRevisionMismatchError(dataset_id)

    try:
        root = safe_dataset_root(
            settings.nas_root, record["storage_area"], record["relative_path"]
        )
    except Exception as exc:
        raise ValueError("데이터셋 위치를 읽을 수 없습니다. 라이브러리에서 데이터셋 상태를 확인하세요.") from exc
    for dependency in reference.get("metadata_dependencies", []):
        dependency_path = safe_snapshot_path(
            root, root / _validate_relative_path(dependency["path"])
        )
        if verified_file_sha256(dependency_path) != dependency["sha256"]:
            raise RecipeRevisionMismatchError(dataset_id)
    relative_path = _validate_relative_path(reference["video_path"])
    path = safe_snapshot_path(root, root / relative_path)

    actual_digest, verified_identity = _verified_file(path)
    if actual_digest != reference["sha256"]:
        raise RecipeRevisionMismatchError(dataset_id)
    return SnapshotVideo(
        root=root,
        path=path,
        start=int(reference["start"]),
        count=int(reference["count"]),
        sha256=actual_digest,
        identity=verified_identity,
    )


def read_snapshot_frame(
    database: Database,
    settings: Settings,
    dataset_id: str,
    token: str,
    episode_index: int,
    video_key: str,
    frame_index: int,
    *,
    verify_only: bool = False,
) -> bytes:
    """Decode one frame from a scope-bound, content-verified video reference."""
    if isinstance(frame_index, bool) or not isinstance(frame_index, int) or frame_index < 0:
        raise ValueError("프레임 선택이 올바르지 않습니다. 화면을 새로 고친 뒤 다시 고르세요.")
    video = snapshot_episode_video(
        database, settings, dataset_id, token, episode_index, video_key
    )
    if frame_index >= video.count:
        raise ValueError("고른 프레임이 에피소드 범위 밖입니다. 화면을 새로 고친 뒤 다시 고르세요.")
    path, verified_identity = video.path, video.identity
    if verify_only:
        return b""
    frame = decode_frame(path, video.start + frame_index)
    if _file_identity(path) != verified_identity:
        raise RecipeRevisionMismatchError(dataset_id)
    if frame.shape[0] * frame.shape[1] > MAX_IMAGE_PIXELS:
        raise ValueError("영상 프레임이 이미지 크기 제한을 넘어 열 수 없습니다. 관리자에게 알려 주세요.")

    output = BytesIO()
    Image.fromarray(frame, mode="RGB").save(output, format="PNG", compress_level=6)
    return output.getvalue()


def verified_file_sha256(path: Path) -> str:
    """Return a stable SHA-256, cached by immutable file identity attributes."""
    return _verified_file(path)[0]


def _cached_digest(identity: _FileIdentity) -> str | None:
    with _digest_cache_lock:
        cached = _digest_cache.get(identity)
        if cached is not None:
            _digest_cache.move_to_end(identity)
        return cached


def _verified_file(path: Path) -> tuple[str, _FileIdentity]:
    identity = _file_identity(path)
    digest = _cached_digest(identity) or _hash_once(path, identity)
    if _file_identity(path) != identity:
        raise ValueError("확인하는 동안 원본 파일이 바뀌었습니다. 잠시 후 다시 시도하세요.")
    return digest, identity


def _hash_once(path: Path, identity: _FileIdentity) -> str:
    """Hash a file not in the cache; requests for the same file identity
    wait for that one read, requests for other files do not wait."""
    with _digest_cache_lock:
        hashing = _digest_in_flight.setdefault(identity, threading.Lock())
    try:
        with hashing:
            # A request that hashed this file meanwhile left its digest.
            cached = _cached_digest(identity)
            if cached is not None:
                return cached
            value = _hash_verified(path, identity)
            with _digest_cache_lock:
                _digest_cache[identity] = value
                while len(_digest_cache) > _DIGEST_CACHE_LIMIT:
                    _digest_cache.popitem(last=False)
            return value
    finally:
        with _digest_cache_lock:
            if _digest_in_flight.get(identity) is hashing:
                del _digest_in_flight[identity]


def _hash_verified(path: Path, identity: _FileIdentity) -> str:
    """sha256 of the file, read while its identity stays ``identity``."""
    digest = hashlib.sha256()
    flags = os.O_RDONLY | os.O_CLOEXEC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        descriptor = os.open(path, flags)
        try:
            opened = _identity_from_stat(path, os.fstat(descriptor))
            if opened != identity:
                raise ValueError("확인하는 동안 원본 파일이 바뀌었습니다. 잠시 후 다시 시도하세요.")
            while chunk := os.read(descriptor, 8 * 1024 * 1024):
                digest.update(chunk)
            after_read = _identity_from_stat(path, os.fstat(descriptor))
        finally:
            os.close(descriptor)
    except OSError as exc:
        raise ValueError("원본 파일을 읽어 확인하지 못했습니다. 잠시 후 다시 시도하고, 반복되면 관리자에게 알려 주세요.") from exc
    if after_read != identity or _file_identity(path) != identity:
        raise ValueError("확인하는 동안 원본 파일이 바뀌었습니다. 잠시 후 다시 시도하세요.")
    return digest.hexdigest()


def _file_identity(path: Path) -> _FileIdentity:
    try:
        metadata = path.lstat()
    except OSError as exc:
        raise ValueError("원본 파일을 찾을 수 없습니다. 라이브러리에서 데이터셋 상태를 확인하세요.") from exc
    if path.is_symlink() or not stat.S_ISREG(metadata.st_mode):
        raise ValueError("원본 파일 경로가 안전하지 않아(링크 등) 읽지 않았습니다. 관리자에게 알려 주세요.")
    return _identity_from_stat(path, metadata)


def _identity_from_stat(path: Path, metadata: os.stat_result) -> _FileIdentity:
    return _FileIdentity(
        str(path.absolute()),
        metadata.st_dev,
        metadata.st_ino,
        metadata.st_size,
        metadata.st_mtime_ns,
        metadata.st_ctime_ns,
    )


def _validate_scope(
    scope: dict[str, Any],
) -> tuple[str, list[dict[str, int]], list[str]]:
    if not isinstance(scope, dict):
        raise ValueError("데이터셋 범위 정보가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    fingerprint = scope.get("fingerprint")
    episodes = scope.get("episodes")
    video_keys = scope.get("video_keys")
    if (
        not isinstance(fingerprint, str)
        or len(fingerprint) != 64
        or any(character not in "0123456789abcdef" for character in fingerprint)
        or not isinstance(episodes, list)
        or not isinstance(video_keys, list)
        or not video_keys
        or any(not isinstance(key, str) or not key for key in video_keys)
    ):
        raise ValueError("데이터셋 범위 정보가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    normalized_episodes: list[dict[str, int]] = []
    for descriptor in episodes:
        if not isinstance(descriptor, dict):
            raise ValueError("데이터셋 범위 정보가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
        episode_index = descriptor.get("episode_index")
        length = descriptor.get("length")
        if (
            isinstance(episode_index, bool)
            or not isinstance(episode_index, int)
            or episode_index < 0
            or isinstance(length, bool)
            or not isinstance(length, int)
            or length < 1
        ):
            raise ValueError("데이터셋 범위 정보가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
        normalized_episodes.append({"episode_index": episode_index, "length": length})
    return fingerprint, normalized_episodes, list(video_keys)


def _select_reference(
    refs_json: str, *, episode_index: int, video_key: str
) -> dict[str, Any]:
    try:
        references = json.loads(refs_json)
    except (TypeError, ValueError) as exc:
        raise ValueError("프레임 목록 기록이 손상되었습니다. 화면을 새로 고친 뒤 다시 시도하세요.") from exc
    if not isinstance(references, list):
        raise ValueError("프레임 목록 기록이 손상되었습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    matches = [
        reference
        for reference in references
        if isinstance(reference, dict)
        and reference.get("episode_index") == episode_index
        and reference.get("video_key") == video_key
    ]
    if len(matches) != 1:
        raise ValueError("프레임 목록에 고른 에피소드·카메라가 없습니다. 화면을 새로 고친 뒤 다시 고르세요.")
    reference = matches[0]
    if (
        isinstance(reference.get("start"), bool)
        or not isinstance(reference.get("start"), int)
        or reference["start"] < 0
        or isinstance(reference.get("count"), bool)
        or not isinstance(reference.get("count"), int)
        or reference["count"] < 1
        or not isinstance(reference.get("video_path"), str)
        or not isinstance(reference.get("sha256"), str)
        or len(reference["sha256"]) != 64
        or any(character not in "0123456789abcdef" for character in reference["sha256"])
    ):
        raise ValueError("프레임 목록 기록이 손상되었습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    return reference


def _validate_uuid_token(token: str) -> None:
    try:
        parsed = uuid.UUID(token)
    except (AttributeError, TypeError, ValueError) as exc:
        raise ValueError("프레임 목록 번호가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.") from exc
    if parsed.version != 4 or str(parsed) != token:
        raise ValueError("프레임 목록 번호가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")


def _validate_relative_path(value: str) -> Path:
    if not isinstance(value, str) or not value or "://" in value or "\\" in value:
        raise ValueError("프레임 목록의 파일 경로가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    path = Path(value)
    if path.is_absolute() or any(part in {"", ".", ".."} for part in path.parts):
        raise ValueError("프레임 목록의 파일 경로가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.")
    return path


SNAPSHOT_FILE_MESSAGES = {
    "invalid": "프레임 목록의 파일 경로가 올바르지 않습니다. 화면을 새로 고친 뒤 다시 시도하세요.",
    "unavailable": "프레임 목록이 가리키는 원본 파일이 없습니다. 라이브러리에서 데이터셋 상태를 확인하세요.",
    "unsafe_path": "프레임 목록의 파일 경로가 안전하지 않아 읽지 않았습니다. 관리자에게 알려 주세요.",
    "unsafe_file": "프레임 목록이 가리키는 파일이 안전하지 않아(링크 등) 읽지 않았습니다. 관리자에게 알려 주세요.",
}


def safe_snapshot_path(root: Path, path: Path) -> Path:
    """Snapshot reads report problems as ValueError (HTTP 409, not job errors)."""
    return safe_regular_path(
        root, path, error=ValueError, messages=SNAPSHOT_FILE_MESSAGES
    )
