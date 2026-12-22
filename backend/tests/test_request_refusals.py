"""Refusals DatasetUI words itself reach the person.

The fixture episode has 4 frames; a limit of 2 stands in for an episode
longer than DATASETUI_SEGMENTATION_MAX_FRAMES.
"""

from __future__ import annotations

import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from test_segmentation import DeterministicEngine, _registered, _spec

from datasetui.application import create_application
from datasetui.queueing import RecordingDispatcher
from datasetui.segmentation.catalog import _episode_lengths, dataset_catalog
from datasetui.segmentation.errors import frame_limit_refusal
from datasetui.tasks import _public_failure
from datasetui.transform_errors import RequestRefusedError

LIMIT_SENTENCE = "분할 제한 2프레임을 넘는 에피소드가 있습니다(에피소드 0: 4프레임)"
APPLY_LIMIT_SENTENCE = (
    "분할 제한 2프레임을 넘는 에피소드가 1개 있어 YOLO 전체 적용을 할 수 없습니다"
    "(예: 에피소드 0: 4프레임). 이 화면은 모든 에피소드에 적용하므로, 관리자에게 제한"
    "(DATASETUI_SEGMENTATION_MAX_FRAMES)을 올려 달라고 요청하세요."
)
TRASH_SENTENCE = "다른 데이터셋을 휴지통으로 옮기거나 복구하는 중입니다. 잠시 후 다시 시도하세요."

# One wording per refusal, character for character the same as src/lib/request-errors.ts.
SENTENCES = {
    "dataset_not_found (404)": "데이터셋을 찾을 수 없습니다. 지워졌거나 주소가 바뀌었을 수 있으니 라이브러리에서 다시 고르세요.",
    "profile_not_found (404)": "사용자를 찾을 수 없습니다. 보관되었거나 지워졌을 수 있으니 사용자 화면에서 다시 고르세요.",
    "profile_name_exists (409)": "같은 이름의 사용자가 이미 있습니다(보관된 사용자 포함). 다른 이름을 쓰거나, 보관된 사용자라면 사용자 화면에서 되살리세요.",
    "flag_conflict (409)": "다른 창이나 다른 사용자가 검토 표시(Flag)를 먼저 바꿨습니다. 화면을 새로 고쳐 최신 표시를 불러온 뒤 다시 바꾸세요.",
    "queue_unavailable (503)": "작업 대기열에 연결할 수 없어 작업을 시작하지 못했습니다. 잠시 후 다시 시도하세요. 반복되면 관리자에게 알려 주세요.",
    "idempotency_conflict (409)": "같은 요청이 다른 내용으로 이미 접수되어 있습니다. 화면을 새로 고친 뒤 다시 시도하세요.",
    "dataset_or_profile_not_found (404)": "데이터셋 또는 사용자를 찾을 수 없습니다. 라이브러리와 사용자 화면을 새로 고친 뒤 다시 고르세요.",
    "recipe_not_found (404)": "Recipe를 찾을 수 없습니다. 숨겨졌거나 다른 사용자의 Recipe일 수 있으니 「다시 불러오기」로 목록을 새로 읽은 뒤 다시 고르세요.",
    "recipe_revision_changed (409, run and snapshot)": "Recipe를 저장한 뒤 원본 데이터셋이 바뀌었거나 지금 쓸 수 없습니다. 「다시 불러오기」로 상태를 새로 읽으세요. 원본이 바뀌었다면 이 Recipe는 「이전 리비전 Recipe」로 옮겨지니, 거기서 「불러오기」로 열어 현재 원본에 맞춰 새로 저장한 뒤 실행하세요.",
    "merge_sources_not_ready (409)": "합칠 원본 중 준비되지 않았거나 읽을 수 없는 데이터셋이 있습니다. 라이브러리에서 원본 상태를 확인한 뒤 다시 요청하세요.",
    "dataset_not_ready (409)": "데이터셋이 아직 준비되지 않았거나 지금 읽을 수 없습니다. 라이브러리에서 상태를 확인한 뒤 다시 시도하세요.",
}


@pytest.fixture
def short_limit(tmp_path, monkeypatch):
    settings, database, _, dataset = _registered(tmp_path)
    checkpoint = tmp_path / "fixture-model.pt"
    checkpoint.write_bytes(b"synthetic")
    settings = replace(
        settings,
        segmentation_max_frames=2,
        sam3_checkpoint=checkpoint,
        sam3_checkpoint_sha256="a" * 64,
    )
    import datasetui.config as config_module
    import datasetui.segmentation.engine as engine_module

    monkeypatch.setattr(config_module.Settings, "from_env", classmethod(lambda cls: settings))
    monkeypatch.setattr(engine_module, "default_engine", lambda settings, **kwargs: DeterministicEngine())
    client = TestClient(
        create_application(
            database=database,
            dispatcher=RecordingDispatcher(),
            allowed_origins=["https://example.test"],
            settings=settings,
        )
    )
    profile = client.post("/api/v1/profiles", json={"name": "검사"}).json()
    return settings, database, dataset, client, profile["id"]


def _prepare_body(settings, database, dataset, client, profile_id, key="prepare"):
    catalog = dataset_catalog(database, settings, dataset["id"])
    camera = {
        "video_key": "observation.images.top",
        "camera_mode": "fixed",
        "manual_regions": [{"frame_index": 0, "box": [0.1, 0.1, 0.2, 0.2]}],
        "reuse_policy": "text_by_default",
    }
    template = client.post(
        "/api/v1/segmentation/templates",
        json={
            "profile_id": profile_id,
            "dataset_id": dataset["id"],
            "metadata_revision": catalog["metadata_revision"],
            "name": "검사",
            "cameras": [camera],
        },
    )
    assert template.status_code == 201
    return {
        "profile_id": profile_id,
        "idempotency_key": key,
        "template_id": template.json()["id"],
        "dataset_id": dataset["id"],
        "metadata_revision": catalog["metadata_revision"],
        "episode_indices": [0],
        "video_keys": ["observation.images.top"],
    }


def test_frame_limit_refusal_names_episodes_and_numbers():
    assert frame_limit_refusal({0: 3600, 1: 1}, 3600) is None
    refusal = frame_limit_refusal({4: 4391, 2: 3000}, 3600)
    assert isinstance(refusal, RequestRefusedError) and isinstance(refusal, ValueError)
    assert "에피소드 4: 4,391프레임" in str(refusal) and "3,600프레임" in str(refusal)
    assert "에피소드 2" not in str(refusal)
    many = frame_limit_refusal({index: 5000 for index in range(8)}, 3600)
    assert "에피소드 4: 5,000프레임" in str(many) and "외 3개" in str(many)
    assert "에피소드 5:" not in str(many)
    assert "프레임이 없어" in str(frame_limit_refusal({7: 0}, 3600))


def test_episode_lengths_of_a_v21_dataset_come_from_episodes_jsonl(tmp_path):
    (tmp_path / "meta").mkdir()
    rows = [{"episode_index": 0, "length": 120}, {"episode_index": 1, "length": 4391}]
    (tmp_path / "meta/episodes.jsonl").write_text(
        "\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8"
    )
    assert _episode_lengths(tmp_path, {"codebase_version": "v2.1"}, {1}) == {1: 4391}


def test_public_failure_passes_only_datasetui_refusals():
    refusal = RequestRefusedError("에피소드 4: 4,391프레임으로 …")
    assert _public_failure(refusal) == ("request_refused", str(refusal))
    code, message = _public_failure(ValueError("library text /private/path"))
    assert code == "job_failed" and "/private/path" not in message
    assert message.startswith("예상하지 못한 오류로")


def test_capabilities_report_the_frame_limit(short_limit):
    _, _, _, client, _ = short_limit
    assert client.get("/api/v1/segmentation/capabilities").json()["max_frames"] == 2


def test_long_episode_preview_is_refused_at_request_time(short_limit):
    _, database, dataset, client, profile_id = short_limit
    response = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile_id, "idempotency_key": "long", "spec": _spec(dataset)},
    )
    assert response.status_code == 409
    assert response.json()["detail"].startswith(LIMIT_SENTENCE)
    assert database.get_job_for_idempotency(profile_id, "long") is None


def test_long_episode_preview_job_fails_with_the_same_sentence(short_limit):
    # A job queued before the request check (or whose metadata the request
    # could not read) refuses with the same words and its own code.
    from datasetui.tasks import run_job

    _, database, dataset, _, profile_id = short_limit
    job, _ = database.create_job(
        kind="segmentation.preview",
        queue_name="gpu",
        profile_id=profile_id,
        payload={"spec": _spec(dataset)},
        idempotency_key="queued-before",
    )
    with pytest.raises(RequestRefusedError):
        run_job(job["id"])
    stored = database.get_job(job["id"])
    assert stored["error_code"] == "request_refused"
    assert stored["error_message"].startswith(LIMIT_SENTENCE)


def test_long_episode_batch_preparation_is_refused_at_request_time(short_limit):
    settings, database, dataset, client, profile_id = short_limit
    body = _prepare_body(settings, database, dataset, client, profile_id)
    response = client.post("/api/v1/segmentation/batches/prepare", json=body)
    assert response.status_code == 409
    assert response.json()["detail"].startswith(LIMIT_SENTENCE)
    assert database.get_job_for_idempotency(profile_id, "prepare") is None


def test_long_episode_batch_preparation_job_fails_with_the_sentence(short_limit):
    from datasetui.tasks import run_job

    settings, database, dataset, client, profile_id = short_limit
    body = _prepare_body(settings, database, dataset, client, profile_id, key="queued")
    job, _ = database.create_job(
        kind="segmentation.batch_prepare",
        queue_name="io",
        profile_id=profile_id,
        payload=body,
        idempotency_key="queued",
    )
    with pytest.raises(RequestRefusedError):
        run_job(job["id"])
    stored = database.get_job(job["id"])
    assert stored["error_code"] == "request_refused"
    assert stored["error_message"].startswith(LIMIT_SENTENCE)


def test_batch_of_an_unknown_episode_names_it(short_limit):
    settings, database, dataset, client, profile_id = short_limit
    body = _prepare_body(settings, database, dataset, client, profile_id)
    body.pop("metadata_revision")
    body["episode_indices"] = [99]
    body["fingerprint"] = dataset["fingerprint"]
    response = client.post("/api/v1/segmentation/batches", json=body)
    assert response.status_code == 409
    assert response.json()["detail"].startswith("원본에 없는 에피소드 99를 선택했습니다")


def test_registry_refusals_are_korean_and_say_what_to_do(short_limit):
    _, _, dataset, client, profile_id = short_limit
    duplicate = client.post("/api/v1/profiles", json={"name": "검사"})
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"] == SENTENCES["profile_name_exists (409)"]
    missing = client.get("/api/v1/datasets/00000000-0000-0000-0000-000000000000")
    assert missing.status_code == 404 and missing.json()["detail"] == SENTENCES["dataset_not_found (404)"]
    job = client.get("/api/v1/jobs/00000000-0000-0000-0000-000000000000")
    assert job.status_code == 404 and job.json()["detail"].startswith("작업을 찾을 수 없습니다")
    first = client.post(
        f"/api/v1/datasets/{dataset['id']}/validations",
        json={"profile_id": profile_id, "mode": "quick", "idempotency_key": "same"},
    )
    assert first.status_code == 202
    reused = client.post(
        f"/api/v1/datasets/{dataset['id']}/validations",
        json={"profile_id": profile_id, "mode": "full", "idempotency_key": "same"},
    )
    assert reused.status_code == 409
    assert reused.json()["detail"] == SENTENCES["idempotency_conflict (409)"]


def test_refusal_detail_keeps_korean_and_explains_english():
    from datasetui.api.messages import refusal_detail

    korean = "고른 에피소드나 카메라가 이 데이터셋에 없습니다."
    assert refusal_detail(ValueError(korean)) == korean
    english = refusal_detail(ValueError("Mask inputs changed"))
    assert english.startswith("요청을 처리할 수 없습니다. 화면을 새로 고친 뒤")
    assert english.endswith("(원인: Mask inputs changed)")


def test_segmentation_selection_outside_the_dataset_is_korean(short_limit):
    _, _, dataset, client, _ = short_limit
    response = client.get(
        f"/api/v1/segmentation/datasets/{dataset['id']}/selection",
        params={"episode_index": 99, "video_key": "observation.images.top"},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == (
        "고른 에피소드나 카메라가 이 데이터셋에 없습니다. 화면을 새로 고친 뒤 다시 고르세요."
    )


def test_segmentation_family_uses_the_shared_idempotency_sentence(short_limit):
    from datasetui.api.messages import IDEMPOTENCY_CONFLICT

    _, database, dataset, client, profile_id = short_limit
    database.create_job(
        kind="validation",
        queue_name="cpu",
        profile_id=profile_id,
        payload={"dataset_id": dataset["id"], "mode": "quick"},
        idempotency_key="taken",
    )
    response = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile_id, "idempotency_key": "taken", "spec": _spec(dataset)},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == IDEMPOTENCY_CONFLICT


def test_the_refusal_sentences_match_character_for_character():
    from datasetui.api import messages
    from datasetui.database import IDEMPOTENCY_CONFLICT_MESSAGE

    held = {
        "dataset_not_found (404)": messages.DATASET_NOT_FOUND,
        "profile_not_found (404)": messages.PROFILE_NOT_FOUND,
        "profile_name_exists (409)": messages.PROFILE_NAME_EXISTS,
        "flag_conflict (409)": messages.FLAG_CONFLICT,
        "queue_unavailable (503)": messages.QUEUE_UNAVAILABLE,
        "idempotency_conflict (409)": messages.IDEMPOTENCY_CONFLICT,
        "dataset_or_profile_not_found (404)": messages.DATASET_OR_PROFILE_NOT_FOUND,
        "recipe_not_found (404)": messages.RECIPE_NOT_FOUND,
        "recipe_revision_changed (409, run and snapshot)": messages.RECIPE_REVISION_CHANGED,
        "merge_sources_not_ready (409)": messages.MERGE_SOURCES_NOT_READY,
        "dataset_not_ready (409)": messages.DATASET_NOT_READY,
    }
    assert held == SENTENCES
    assert IDEMPOTENCY_CONFLICT_MESSAGE == SENTENCES["idempotency_conflict (409)"]


def test_archived_profile_name_says_where_to_restore_it(short_limit):
    _, _, _, client, profile_id = short_limit
    other = client.post("/api/v1/profiles", json={"name": "보관할 사람"}).json()
    assert client.patch(f"/api/v1/profiles/{other['id']}", json={"archived": True}).status_code == 200
    added = client.post("/api/v1/profiles", json={"name": "보관할 사람"})
    renamed = client.patch(f"/api/v1/profiles/{profile_id}", json={"name": "보관할 사람"})
    assert (added.status_code, renamed.status_code) == (409, 409)
    assert added.json()["detail"] == renamed.json()["detail"] == SENTENCES["profile_name_exists (409)"]


def test_flag_conflict_uses_the_shared_sentence(short_limit):
    _, _, dataset, client, profile_id = short_limit
    path = f"/api/v1/datasets/{dataset['id']}/flags"
    change = {"profile_id": profile_id, "changes": [{"episode_index": 0, "flagged": True}]}
    first = client.patch(path, json={**change, "expected_revision": 0})
    assert first.status_code == 200, first.text
    stale = client.patch(path, json={**change, "expected_revision": 0})
    assert stale.status_code == 409
    assert stale.json()["detail"] == SENTENCES["flag_conflict (409)"]


def test_episode_lengths_of_a_v30_dataset_stop_at_the_asked_episodes(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq

    files = {
        "chunk-000/file-000.parquet": range(0, 3),
        "chunk-000/file-001.parquet": range(3, 6),
        "chunk-001/file-000.parquet": range(6, 9),
    }
    for name, indices in files.items():
        path = tmp_path / "meta/episodes" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.table({"episode_index": list(indices), "length": [10 * i + 1 for i in indices]}), path)
    info = {"codebase_version": "v3.0"}
    assert _episode_lengths(tmp_path, info, {1}) == {1: 11}
    assert _episode_lengths(tmp_path, info, {7, 4}) == {4: 41, 7: 71}
    assert _episode_lengths(tmp_path, info, set(range(9))) == {i: 10 * i + 1 for i in range(9)}
    assert _episode_lengths(tmp_path, info, {99}) == {}
    assert _episode_lengths(tmp_path, info, set()) == {}
    # Files after the last asked episode, and files whose footer shows they
    # cannot hold it, are not read at all.
    (tmp_path / "meta/episodes/chunk-001/file-000.parquet").write_bytes(b"not parquet")
    assert _episode_lengths(tmp_path, info, {1, 4}) == {1: 11, 4: 41}


def test_episode_lengths_of_an_episode_listed_twice_do_not_depend_on_the_request(tmp_path):
    # Broken metadata (LeRobot does not write it): the first row in file order
    # counts, whichever other episodes are asked with it.
    import pyarrow as pa
    import pyarrow.parquet as pq

    for name, rows in {
        "chunk-000/file-000.parquet": [(0, 100), (1, 200)],
        "chunk-000/file-001.parquet": [(2, 300), (0, 9999)],
    }.items():
        path = tmp_path / "meta/episodes" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.table({"episode_index": [r[0] for r in rows], "length": [r[1] for r in rows]}), path)
    info = {"codebase_version": "v3.0"}
    assert _episode_lengths(tmp_path, info, {0}) == {0: 100}
    assert _episode_lengths(tmp_path, info, {0, 2}) == {0: 100, 2: 300}


def test_apply_to_every_episode_job_refuses_in_the_request_words(short_limit):
    # 「YOLO로 전체 적용」's preparation job (key prefix keep-apply:) says what
    # its request says, before the source is hashed.
    from datasetui.segmentation.errors import keep_apply_frame_limit_refusal
    from datasetui.tasks import run_job

    assert keep_apply_frame_limit_refusal({0: 4}, 2).args[0] == APPLY_LIMIT_SENTENCE
    assert keep_apply_frame_limit_refusal({0: 2}, 2) is None
    settings, database, dataset, client, profile_id = short_limit
    body = _prepare_body(settings, database, dataset, client, profile_id, key="keep-apply:queued")
    job, _ = database.create_job(
        kind="segmentation.batch_prepare",
        queue_name="io",
        profile_id=profile_id,
        payload=body,
        idempotency_key="keep-apply:queued",
    )
    with pytest.raises(RequestRefusedError):
        run_job(job["id"])
    stored = database.get_job(job["id"])
    assert stored["error_code"] == "request_refused"
    assert stored["error_message"] == APPLY_LIMIT_SENTENCE


def test_apply_to_every_episode_batch_counts_every_long_episode(short_limit):
    # The frames themselves (the last check, when the metadata said otherwise).
    from datasetui.segmentation import workflows as workflow

    settings, database, dataset, client, profile_id = short_limit
    body = _prepare_body(settings, database, dataset, client, profile_id, key="keep-apply:frames:0")
    body.pop("metadata_revision")
    body["fingerprint"] = dataset["fingerprint"]
    with pytest.raises(RequestRefusedError) as refused:
        workflow.create_batch(database, RecordingDispatcher(), settings, workflow.BatchCreate.model_validate(body))
    assert str(refused.value) == APPLY_LIMIT_SENTENCE
    body["idempotency_key"] = "frames"
    with pytest.raises(RequestRefusedError) as plain:
        workflow.create_batch(database, RecordingDispatcher(), settings, workflow.BatchCreate.model_validate(body))
    assert str(plain.value).startswith(LIMIT_SENTENCE)


def _trash_row(database, dataset_id, profile_id, state):
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO dataset_trash(dataset_id, storage_area, original_relative_path, trash_relative_path, state,"
            " requested_by_profile_id, requested_at, updated_at) VALUES (?, 'raw', 'lab/other', '.trash/other', ?, ?,"
            " '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')",
            (dataset_id, state, profile_id),
        )


def _other_dataset(database, settings):
    from test_segmentation import _dataset, inspect_dataset

    _dataset(settings.nas_root / "raw/lab/other")
    records = [
        inspect_dataset(area_root=settings.nas_root / "raw", storage_area="raw", relative_path=path).as_record()
        for path in ("lab/source", "lab/other")
    ]
    generation = database.begin_dataset_scan("raw")
    database.synchronize_datasets(storage_area="raw", records=records, scan_generation=generation)
    return next(d for d in database.list_datasets() if d["relative_path"] == "lab/other")


@pytest.fixture
def roomy(short_limit, monkeypatch):
    settings, database, dataset, _, profile_id = short_limit
    settings = replace(settings, segmentation_max_frames=3600)
    import datasetui.config as config_module

    monkeypatch.setattr(config_module.Settings, "from_env", classmethod(lambda cls: settings))

    client = TestClient(
        create_application(
            database=database,
            dispatcher=RecordingDispatcher(),
            allowed_origins=["https://example.test"],
            settings=settings,
        ),
        raise_server_exceptions=False,
    )
    return settings, database, dataset, client, profile_id


@pytest.mark.parametrize("state", ["moving", "restoring"])
def test_preview_while_another_dataset_moves_to_the_trash(roomy, state):
    settings, database, dataset, client, profile_id = roomy
    _trash_row(database, _other_dataset(database, settings)["id"], profile_id, state)
    response = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile_id, "idempotency_key": f"p-{state}", "spec": _spec(dataset)},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "trash_operation_in_progress", "message": TRASH_SENTENCE}
    assert database.get_job_for_idempotency(profile_id, f"p-{state}") is None


def test_batch_preparation_while_another_dataset_moves_to_the_trash(roomy):
    settings, database, dataset, client, profile_id = roomy
    body = _prepare_body(settings, database, dataset, client, profile_id, key="prep-moving")
    _trash_row(database, _other_dataset(database, settings)["id"], profile_id, "moving")
    response = client.post("/api/v1/segmentation/batches/prepare", json=body)
    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "trash_operation_in_progress", "message": TRASH_SENTENCE}


def test_batch_preparation_of_a_dataset_in_the_trash_is_not_ready(roomy):
    settings, database, dataset, client, profile_id = roomy
    body = _prepare_body(settings, database, dataset, client, profile_id, key="prep-trashed")
    _trash_row(database, dataset["id"], profile_id, "trashed")
    response = client.post("/api/v1/segmentation/batches/prepare", json=body)
    assert response.status_code == 409
    assert response.json()["detail"] == SENTENCES["dataset_not_ready (409)"]


def test_segmentation_requests_for_a_missing_dataset_or_profile_use_the_shared_sentences(roomy):
    # A dataset in the trash is hidden from the registry: the preview answers
    # the one 「데이터셋을 찾을 수 없습니다」 sentence of every other screen.
    settings, database, dataset, client, profile_id = roomy
    _trash_row(database, dataset["id"], profile_id, "trashed")
    response = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": profile_id, "idempotency_key": "p-trashed", "spec": _spec(dataset)},
    )
    assert response.status_code == 404
    assert response.json()["detail"] == SENTENCES["dataset_not_found (404)"]
    with database.connect() as connection:
        connection.execute("DELETE FROM dataset_trash")
    missing = client.post(
        "/api/v1/segmentation/previews",
        json={"profile_id": "00000000-0000-4000-8000-000000000000", "idempotency_key": "p-nobody", "spec": _spec(dataset)},
    )
    assert missing.status_code == 404
    assert missing.json()["detail"] == SENTENCES["profile_not_found (404)"]
    # Anything else the route looks up keeps its own sentence.
    job = client.get(
        "/api/v1/segmentation/previews/00000000-0000-4000-8000-000000000000", params={"profile_id": profile_id}
    )
    assert job.status_code == 404
    assert job.json()["detail"] == "데이터셋 또는 작업을 찾을 수 없습니다."


def test_a_lost_worker_recorded_as_failed_does_not_promise_a_retry(tmp_path):
    from datasetui.database import Database, JobLeaseLostError

    code, message = _public_failure(JobLeaseLostError("job"))
    assert code == "worker_lost"
    assert message == "작업자와의 연결이 끊겨 이 실행을 실패로 끝냈습니다. 자동으로 다시 시도하지 않으니 다시 실행하세요."
    # The server's own requeue keeps its retry sentence (the lifecycle is unchanged).
    database = Database(tmp_path / "registry.sqlite3")
    database.initialize()
    profile = database.create_profile("작업자")
    job, _ = database.create_job(kind="phase2.smoke", queue_name="cpu", profile_id=profile["id"], payload={}, idempotency_key="k")
    database.claim_job(job["id"], worker_id="w")
    with database.connect() as connection:
        connection.execute("UPDATE jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", (job["id"],))
    assert database.requeue_expired_jobs(max_attempts=3) == [job["id"]]
    requeued = database.get_job(job["id"])
    assert (requeued["status"], requeued["error_code"]) == ("queued", "worker_lost")
    assert "자동으로 다시 시도합니다" in requeued["error_message"]
