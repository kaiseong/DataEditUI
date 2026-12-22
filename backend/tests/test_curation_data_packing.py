"""v3 curation outputs pack consecutive episodes into shared data files."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import pytest

from datasetui.curation import writer
from datasetui.dataset_io.source import DatasetSource
from datasetui.dataset_io.tables import language_column_types, write_parquet
from datasetui.transform_errors import CurationTransformError

VIDEO_KEY = "observation.images.top"


class _Source:
    """The parts of a v3 source the re-encode writer reads (videos stubbed)."""

    def __init__(self) -> None:
        self.root = Path("/unused")
        self.fps = 10.0
        self.video_keys = [VIDEO_KEY]
        self.info = {
            "codebase_version": "v3.0",
            "fps": 10,
            "features": {
                VIDEO_KEY: {"dtype": "video", "shape": [2, 2, 3]},
                "action": {"dtype": "float32", "shape": [2]},
            },
        }


def _episodes(lengths: list[int]) -> list[tuple[pd.DataFrame, dict, int, int]]:
    episodes = []
    offset = 0
    for index, length in enumerate(lengths):
        data = pd.DataFrame(
            {
                "episode_index": np.full(length, index, dtype=np.int64),
                "frame_index": np.arange(length, dtype=np.int64),
                "timestamp": (np.arange(length) / 10).astype(np.float32),
                "index": np.arange(offset, offset + length, dtype=np.int64),
                "task_index": np.zeros(length, dtype=np.int64),
                "action": [[float(index), float(frame)] for frame in range(length)],
            }
        )
        episodes.append((data, {"_source_episode_index": index}, 0, length))
        offset += length
    return episodes


def _write(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    episodes: list[tuple[pd.DataFrame, dict, int, int]],
    file_mb: str | None = None,
) -> Path:
    if file_mb is None:
        monkeypatch.delenv("DATASETUI_CURATION_DATA_FILE_MB", raising=False)
    else:
        monkeypatch.setenv("DATASETUI_CURATION_DATA_FILE_MB", file_mb)
    monkeypatch.setattr(writer, "_write_episode_videos", lambda *a, **k: 0)
    root = tmp_path / "output"
    (root / "meta").mkdir(parents=True)
    (root / "data").mkdir()
    writer._write_v3(
        _Source(),
        root,
        episodes,
        [{"task_index": 0, "task": "pick"}],
        language_column_types(episodes),
    )
    return root


def _metadata(root: Path) -> pd.DataFrame:
    return pd.read_parquet(root / "meta/episodes/chunk-000/file-000.parquet")


def _data_files(root: Path) -> list[Path]:
    return sorted((root / "data").rglob("*.parquet"))


def test_default_packs_episodes_into_one_file_that_reads_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    episodes = _episodes([4, 6, 3, 5])
    root = _write(tmp_path, monkeypatch, episodes)

    files = _data_files(root)
    assert files == [root / "data/chunk-000/file-000.parquet"]
    # One row group per episode, so a viewer reading one episode's rows only
    # touches that episode.
    assert pq.ParquetFile(files[0]).metadata.num_row_groups == 4
    metadata = _metadata(root)
    assert metadata["data/chunk_index"].tolist() == [0, 0, 0, 0]
    assert metadata["data/file_index"].tolist() == [0, 0, 0, 0]
    assert metadata["dataset_from_index"].tolist() == [0, 4, 10, 13]
    assert metadata["dataset_to_index"].tolist() == [4, 10, 13, 18]
    assert metadata["meta/episodes/file_index"].tolist() == [0, 0, 0, 0]
    # Re-encoded videos stay one file per episode and camera.
    prefix = f"videos/{VIDEO_KEY}"
    assert metadata[f"{prefix}/file_index"].tolist() == [0, 1, 2, 3]
    assert metadata[f"{prefix}/from_timestamp"].tolist() == [0.0] * 4
    assert metadata[f"{prefix}/to_timestamp"].tolist() == pytest.approx(
        [0.4, 0.6, 0.3, 0.5]
    )

    info = json.loads((root / "meta/info.json").read_text())
    assert info["total_episodes"] == 4 and info["total_frames"] == 18
    source = DatasetSource(root, info)
    for index, (expected, _, _, _) in enumerate(episodes):
        data, _ = source.episode(index)
        pd.testing.assert_frame_equal(
            data.drop(columns=["action"]), expected.drop(columns=["action"])
        )
        assert [list(row) for row in data["action"]] == expected["action"].tolist()


def test_zero_writes_one_file_per_episode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    episodes = _episodes([4, 6, 3])
    root = _write(tmp_path, monkeypatch, episodes, file_mb="0")

    files = _data_files(root)
    assert [path.name for path in files] == [
        "file-000.parquet",
        "file-001.parquet",
        "file-002.parquet",
    ]
    metadata = _metadata(root)
    assert metadata["data/file_index"].tolist() == [0, 1, 2]
    assert metadata["dataset_from_index"].tolist() == [0, 4, 10]
    for path, (data, _, _, _) in zip(files, episodes, strict=True):
        previous = tmp_path / f"previous-{path.name}"
        write_parquet(data, previous, {})
        assert path.read_bytes() == previous.read_bytes()


def test_a_full_file_or_different_columns_start_the_next_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    episodes = _episodes([4, 4, 4, 4])
    root = _write(tmp_path / "tiny", monkeypatch, episodes, file_mb="0.000001")
    assert _metadata(root)["data/file_index"].tolist() == [0, 1, 2, 3]

    annotated = _episodes([4, 4, 4, 4])
    annotated[2][0]["language_events"] = [
        [
            {
                "role": "user",
                "content": "careful",
                "style": "interjection",
                "camera": None,
                "tool_calls": None,
            }
        ],
        [],
        [],
        [],
    ]
    root = _write(tmp_path / "mixed", monkeypatch, annotated)
    metadata = _metadata(root)
    assert metadata["data/file_index"].tolist() == [0, 0, 1, 2]
    columns = [pq.read_schema(path).names for path in _data_files(root)]
    assert "language_events" not in columns[0]
    assert "language_events" in columns[1]
    assert "language_events" not in columns[2]
    info = json.loads((root / "meta/info.json").read_text())
    events, _ = DatasetSource(root, info).episode(2)
    assert events["language_events"].iloc[0][0]["content"] == "careful"


@pytest.mark.parametrize("value", ["abc", "-1", "nan", "inf"])
def test_invalid_data_file_size_is_refused(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("DATASETUI_CURATION_DATA_FILE_MB", value)
    with pytest.raises(CurationTransformError, match="DATA_FILE_MB"):
        writer.curation_data_file_bytes()


def test_default_data_file_size_matches_lerobot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DATASETUI_CURATION_DATA_FILE_MB", raising=False)
    assert writer.curation_data_file_bytes() == 100 * 1024 * 1024


def test_invalid_data_file_size_fails_before_any_episode_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DATASETUI_CURATION_DATA_FILE_MB", "abc")
    root = tmp_path / "source"
    (root / "meta").mkdir(parents=True)
    (root / "meta/info.json").write_text("{}")

    class _Unread:
        version = "v3.0"
        video_keys: list[str] = []

        def __init__(self) -> None:
            self.root = root

        def episode(self, index: int):
            pytest.fail("an episode was read before the setting was checked")

    with pytest.raises(CurationTransformError, match="DATA_FILE_MB"):
        writer.write_dataset(
            source=_Unread(),
            destination=tmp_path / "output",
            source_indices=[0],
            trim_config={"enabled": True, "method": "stationary"},
            annotations={},
        )
    assert not (tmp_path / "output").exists()
