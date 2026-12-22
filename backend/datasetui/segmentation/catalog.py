"""Metadata-only dataset catalog and per-selection frame references."""

from __future__ import annotations

import hashlib
import json

from datasetui.database import RecipeRevisionMismatchError
from datasetui.dataset_io.files import read_regular_bytes, safe_dataset_root
from datasetui.dataset_io.source import DatasetSource
from datasetui.segmentation.frames import (
    _select_reference,
    safe_snapshot_path,
    verified_file_sha256,
)


def _metadata(database, settings, dataset_id):
    record = database.get_dataset(dataset_id)
    if not record["available"] or record["readiness"] != "ready":
        raise RecipeRevisionMismatchError(dataset_id)
    root = safe_dataset_root(
        settings.nas_root, record["storage_area"], record["relative_path"]
    )
    path = safe_snapshot_path(root, root / "meta/info.json")
    raw = read_regular_bytes(path, max_bytes=2 * 1024 * 1024)
    info = json.loads(raw)
    return record, root, info, hashlib.sha256(raw).hexdigest()


def dataset_catalog(database, settings, dataset_id):
    _, _, info, revision = _metadata(database, settings, dataset_id)
    keys = [
        key
        for key, value in info.get("features", {}).items()
        if isinstance(value, dict) and value.get("dtype") == "video"
    ]
    if any(key in {"", ".", ".."} or "/" in key or "\\" in key for key in keys):
        raise ValueError("데이터셋의 카메라 이름에 쓸 수 없는 문자가 있어 열 수 없습니다. 관리자에게 알려 주세요.")
    return {
        "metadata_revision": revision,
        "total_episodes": int(info["total_episodes"]),
        "video_keys": keys,
        "fps": float(info["fps"]),
    }


def selection_reference(database, settings, dataset_id, episode_index, video_key):
    """The verified video reference of one episode camera under the current
    metadata: (metadata revision, reference, fps)."""
    record, root, info, revision = _metadata(database, settings, dataset_id)
    catalog = dataset_catalog(database, settings, dataset_id)
    if (
        not 0 <= episode_index < catalog["total_episodes"]
        or video_key not in catalog["video_keys"]
    ):
        raise ValueError("고른 에피소드나 카메라가 이 데이터셋에 없습니다. 화면을 새로 고친 뒤 다시 고르세요.")
    dependencies = [{"path": "meta/info.json", "sha256": revision}]
    metadata = None
    if info["codebase_version"] == "v3.0":
        import pyarrow.parquet as pq

        directory = root / "meta/episodes"
        # Read only episode metadata columns, never action/state parquet.
        for candidate in sorted(directory.glob("chunk-*/*.parquet")):
            path = safe_snapshot_path(root, candidate)
            columns = [
                "episode_index",
                "length",
                f"videos/{video_key}/chunk_index",
                f"videos/{video_key}/file_index",
                f"videos/{video_key}/from_timestamp",
            ]
            digest = verified_file_sha256(path)
            table = pq.read_table(
                path, columns=columns, filters=[("episode_index", "=", episode_index)]
            )
            if table.num_rows:
                if table.num_rows != 1:
                    raise ValueError("에피소드 메타데이터에 같은 에피소드가 두 번 있어 열 수 없습니다. 검증 화면에서 데이터셋을 검사한 뒤 관리자에게 알려 주세요.")
                metadata = table.to_pylist()[0]
                dependencies.append(
                    {"path": path.relative_to(root).as_posix(), "sha256": digest}
                )
                break
    else:
        path = safe_snapshot_path(root, root / "meta/episodes.jsonl")
        digest = verified_file_sha256(path)
        with path.open() as stream:
            for line in stream:
                row = json.loads(line)
                if row["episode_index"] == episode_index:
                    metadata = row
                    break
        dependencies.append({"path": "meta/episodes.jsonl", "sha256": digest})
    if metadata is None or int(metadata["length"]) < 1:
        raise ValueError("이 에피소드의 메타데이터를 찾을 수 없습니다. 라이브러리에서 데이터셋 상태를 확인한 뒤 다시 고르세요.")
    # Reuse the path resolver only; never run its eager constructor or episode().
    resolver = object.__new__(DatasetSource)
    resolver.root, resolver.info = root, info
    resolver.version, resolver.fps = info["codebase_version"], float(info["fps"])
    path, start = resolver.video_source(episode_index, video_key, metadata)
    path = safe_snapshot_path(root, path)
    reference = {
        "registry_fingerprint": record["fingerprint"],
        "episode_index": episode_index,
        "video_key": video_key,
        "video_path": path.relative_to(root).as_posix(),
        "start": start,
        "count": int(metadata["length"]),
        "sha256": verified_file_sha256(path),
        "metadata_dependencies": dependencies,
    }
    for dependency in dependencies:
        if (
            verified_file_sha256(safe_snapshot_path(root, root / dependency["path"]))
            != dependency["sha256"]
        ):
            raise RecipeRevisionMismatchError(dataset_id)
    return revision, reference, resolver.fps


def selected_scope(database, settings, dataset_id, episode_index, video_key):
    revision, reference, fps = selection_reference(
        database, settings, dataset_id, episode_index, video_key
    )
    refs_json = json.dumps([reference])
    # The same episode, camera and verified file digests: the token an earlier
    # selection stored is reused instead of adding a row per selection.
    token = database.segmentation_selection_token(dataset_id, refs_json)
    return {
        "metadata_revision": revision,
        "frame_token": token,
        "episode_index": episode_index,
        "video_key": video_key,
        "length": reference["count"],
        "fps": fps,
    }


def episode_video_change(old: dict, new: dict) -> str | None:
    """How an episode camera's video differs between two references (None:
    the same file bytes, start and frame count, so the same pictures)."""
    if old.get("count") != new.get("count"):
        return (
            f"이 에피소드의 프레임 수가 {old.get('count')}개에서 "
            f"{new.get('count')}개로 바뀌었습니다."
        )
    if old.get("video_path") != new.get("video_path") or old.get("start") != new.get("start"):
        return "이 에피소드의 영상 위치(파일·시작 프레임)가 바뀌었습니다."
    if old.get("sha256") != new.get("sha256"):
        return "이 카메라 영상 파일의 내용이 바뀌었습니다."
    return None


def recorded_reference(database, dataset_id, episode_index, video_key, metadata_revision):
    """The episode camera's reference a selection stored under an earlier
    metadata revision (meta/info.json sha256), or None when none was kept."""
    rows = database.list_segmentation_selection_refs(dataset_id, metadata_revision)
    for row in rows:
        try:
            references = json.loads(row["refs_json"])
        except ValueError:
            continue
        for reference in references if isinstance(references, list) else []:
            if (
                isinstance(reference, dict)
                and reference.get("episode_index") == episode_index
                and reference.get("video_key") == video_key
                and any(
                    item.get("path") == "meta/info.json"
                    and item.get("sha256") == metadata_revision
                    for item in reference.get("metadata_dependencies", [])
                    if isinstance(item, dict)
                )
            ):
                return reference
    return None


def snapshot_video_unchanged(database, settings, dataset_id, token, episode_index, video_key) -> bool:
    """Whether a frame token's episode camera video is still exactly the
    current one (only metadata such as meta/info.json changed since)."""
    row = database.get_segmentation_frame_snapshot_refs(token, dataset_id)
    if row is None:
        return False
    try:
        old = _select_reference(row["refs_json"], episode_index=episode_index, video_key=video_key)
        _, current, _ = selection_reference(database, settings, dataset_id, episode_index, video_key)
    except (OSError, KeyError, ValueError, RecipeRevisionMismatchError):
        # Not provably the same video: the caller keeps its own refusal.
        return False
    return episode_video_change(old, current) is None


def _may_hold(metadata, wanted: set[int]) -> bool:
    """Whether a meta/episodes file can hold one of ``wanted``, from its
    footer's episode_index statistics alone; True when a row group has none."""
    schema = metadata.schema
    column = next(
        (i for i in range(len(schema)) if schema.column(i).path == "episode_index"),
        None,
    )
    if column is None:
        return True
    for group in range(metadata.num_row_groups):
        statistics = metadata.row_group(group).column(column).statistics
        if statistics is None or not statistics.has_min_max:
            return True
        low, high = int(statistics.min), int(statistics.max)
        if any(low <= index <= high for index in wanted):
            return True
    return False


def _episode_lengths(root, info, wanted: set[int]) -> dict[int, int]:
    """{episode index: length} of the wanted episodes from the episode
    metadata alone (never the data or video files)."""
    lengths: dict[int, int] = {}
    if info["codebase_version"] == "v3.0":
        import pyarrow.parquet as pq

        for candidate in sorted((root / "meta/episodes").glob("chunk-*/*.parquet")):
            if len(lengths) == len(wanted):
                break  # every asked episode is found: the other files are not read
            path = safe_snapshot_path(root, candidate)
            parquet = pq.ParquetFile(path)
            if not _may_hold(parquet.metadata, wanted - lengths.keys()):
                continue
            table = parquet.read(columns=["episode_index", "length"])
            for row in table.to_pylist():
                index = int(row["episode_index"])
                # Broken metadata may list an episode twice: the first row
                # (in file order) counts, whichever episodes are asked with it.
                if index in wanted and index not in lengths:
                    lengths[index] = int(row["length"])
    else:
        path = safe_snapshot_path(root, root / "meta/episodes.jsonl")
        with path.open() as stream:
            for line in stream:
                if line.strip():
                    row = json.loads(line)
                    if int(row["episode_index"]) in wanted:
                        lengths[int(row["episode_index"])] = int(row["length"])
    return lengths


def refuse_episodes_over_frame_limit(
    database, settings, dataset_id, episode_indices, *, apply_to_all: bool = False
) -> None:
    """Refuse a preview or batch request when one of its episodes is outside
    the segmentation frame limit, from the episode metadata (lengths) before
    the job is queued. Metadata that cannot be read here refuses nothing: the
    job reads the frames themselves and refuses the same way. ``apply_to_all``:
    the sentence of 「YOLO로 전체 적용」, which cannot leave an episode out."""
    from datasetui.segmentation.errors import (
        frame_limit_refusal,
        keep_apply_frame_limit_refusal,
    )

    try:
        _, root, info, _ = _metadata(database, settings, dataset_id)
        lengths = _episode_lengths(root, info, {int(index) for index in episode_indices})
    except Exception:
        return
    refuse = keep_apply_frame_limit_refusal if apply_to_all else frame_limit_refusal
    refusal = refuse(lengths, int(settings.segmentation_max_frames))
    if refusal is not None:
        raise refusal
