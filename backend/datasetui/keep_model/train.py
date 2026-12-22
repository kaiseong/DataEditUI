"""The `keep_model.train` GPU job and the keep_models registry.

A request (``resolve_training_previews``) records the approved previews of the
named batches. The job checks each one again (still bound and approved, its
files unchanged), builds the training set (keep_model.training_set), fine-tunes
the base weights and publishes

  jobs_root/keep-models/<model_id>/   (model_id = the job id)
    weights.pt         the best checkpoint of the run
    record.json        base, options, training set summary, metrics, file digests
    results.csv        per-epoch metrics written by the trainer (when present)

The record's SHA-256 and the weights' SHA-256 are stored in keep_models; a
later job (a model trained on top of this one, or one that applies it) verifies
both before using the weights. Training images are not kept: they are rebuilt
from the approved previews.
"""

from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from datasetui.config import Settings
from datasetui.database import Database, utc_now
from datasetui.keep_model.contract import TRAIN_KIND, TrainCreate, TrainPayload, TrainingPreview
from datasetui.keep_model.errors import KeepModelError

RECORD_SCHEMA = 1


class Trainer(Protocol):
    def __call__(
        self,
        *,
        base_weights: Path,
        data_yaml: Path,
        run_dir: Path,
        options: dict[str, Any],
        on_epoch: Callable[[int, int, dict[str, float]], None],
        check_lease: Callable[[], None],
    ) -> tuple[Path, dict[str, float]]: ...


def initialize(database: Database) -> None:
    database.ensure_keep_model_tables()


def models_root(settings: Settings) -> Path:
    return settings.jobs_root / "keep-models"


def model_dir(settings: Settings, model_id: str) -> Path:
    from uuid import UUID

    return models_root(settings) / str(UUID(str(model_id)))


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


# --------------------------------------------------------------------------- registry


def _row(row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "profile_id": row["profile_id"],
        "name": row["name"],
        "base_model_id": row["base_model_id"],
        "base_name": row["base_name"],
        "video_keys": json.loads(row["video_keys_json"]),
        "dataset_ids": json.loads(row["dataset_ids_json"]),
        "status": row["status"],
        "summary": json.loads(row["summary_json"]) if row["summary_json"] else None,
        "metrics": json.loads(row["metrics_json"]) if row["metrics_json"] else None,
        "weights_sha256": row["weights_sha256"],
        "error": row["error"],
        "created_at": row["created_at"],
        "finished_at": row["finished_at"],
        "round": row["round"],
    }


def list_models(database: Database, *, profile_id: str) -> list[dict[str, Any]]:
    """Keep models of one user profile, newest first, with the job's live state."""
    rows = database.list_keep_models(profile_id=profile_id)
    models = []
    for row in rows:
        item = _row(row)
        item["job_status"] = row["job_status"]
        item["progress"] = json.loads(row["progress_json"]) if row["progress_json"] else None
        item["applications"] = list_applications(database, row["id"])
        # The job's end wins over a row the job could not update (worker lost).
        if row["job_status"] in {"failed", "cancelled"} and item["status"] in {"queued", "running"}:
            item["status"] = row["job_status"]
            item["error"] = item["error"] or row["error_message"]
        models.append(item)
    return models


def get_model(database: Database, model_id: str, *, profile_id: str | None = None) -> dict[str, Any]:
    row = database.get_keep_model(str(model_id))
    if row is None or (profile_id is not None and row["profile_id"] != profile_id):
        raise FileNotFoundError(str(model_id))
    return _row(row)


def verify_model(database: Database, settings: Settings, model_id: str, *, profile_id: str | None = None) -> tuple[dict[str, Any], Path]:
    """(row, weights path) of a succeeded model whose files match the stored digests."""
    from datasetui.segmentation.frames import verified_file_sha256

    item = get_model(database, model_id, profile_id=profile_id)
    if item["status"] != "succeeded" or not item["weights_sha256"]:
        raise KeepModelError("학습이 끝난 모델만 사용할 수 있습니다.")
    root = model_dir(settings, model_id)
    weights = root / "weights.pt"
    if models_root(settings).is_symlink() or root.is_symlink() or weights.is_symlink() or not weights.is_file():
        raise KeepModelError("모델 파일을 찾을 수 없습니다. 다시 학습하세요.")
    if verified_file_sha256(weights) != item["weights_sha256"]:
        raise KeepModelError("모델 파일이 바뀌었습니다. 다시 학습하세요.")
    return item, weights


def get_record(settings: Settings, model_id: str) -> dict[str, Any]:
    path = model_dir(settings, model_id) / "record.json"
    if models_root(settings).is_symlink() or path.parent.is_symlink() or path.is_symlink() or not path.is_file():
        raise FileNotFoundError(str(path))
    return json.loads(path.read_text(encoding="utf-8"))


def verify_model_reference(database: Database, settings: Settings, spec: Any, profile_id: str) -> None:
    """Preview submission: every keep-model object names a usable model of this profile."""
    for prompt in getattr(spec, "prompts", []):
        if getattr(prompt, "source", "sam") == "keep_model":
            verify_model(database, settings, str(prompt.keep_model.model_id), profile_id=profile_id)


def _mark(database: Database, model_id: str, **fields: Any) -> None:
    database.update_keep_model(model_id, fields)


def register_model(
    database: Database, job: dict[str, Any], payload: TrainPayload, *, base_name: str, round_number: int = 1
) -> None:
    """The registry row of a newly created training job (kept when the request is replayed)."""
    database.insert_keep_model(
        model_id=job["id"],
        profile_id=str(payload.profile_id),
        name=payload.name or default_name(payload, round_number),
        base_model_id=str(payload.base_model_id) if payload.base_model_id else None,
        base_name=base_name,
        video_keys_json=json.dumps(sorted({p.video_key for p in payload.previews})),
        dataset_ids_json=json.dumps(sorted({str(p.dataset_id) for p in payload.previews})),
        created_at=job["created_at"],
        round_number=round_number,
    )


def default_name(payload: TrainPayload, round_number: int = 1) -> str:
    episodes = {(str(p.dataset_id), p.episode_index) for p in payload.previews}
    corrected = sum(p.origin == "corrected" for p in payload.previews)
    return f"keep r{round_number} · 에피소드 {len(episodes)}개 · 영상 {len(payload.previews)}개" + (
        f" (보정 {corrected})" if corrected else ""
    )


# --------------------------------------------------------------------------- bases


def configured_base(settings: Settings) -> dict[str, Any] | None:
    """The configured starting weights (DATASETUI_KEEP_MODEL_BASE), if any."""
    path = getattr(settings, "keep_model_base", None)
    if path is None:
        return None
    path = Path(path)
    return {"name": path.name, "available": path.is_file() and not path.is_symlink()}


def resolve_base(
    database: Database, settings: Settings, request: TrainCreate
) -> tuple[Path, str, str]:
    """(weights, display name, sha256) the training starts from."""
    if request.base_model_id is not None:
        item, weights = verify_model(database, settings, str(request.base_model_id), profile_id=str(request.profile_id))
        return weights, item["name"], item["weights_sha256"]
    base = configured_base(settings)
    if base is None or not base["available"]:
        raise KeepModelError("기본 YOLO 가중치가 설정되지 않았습니다(DATASETUI_KEEP_MODEL_BASE). 이전 모델에서 시작하거나 설정을 확인하세요.")
    path = Path(settings.keep_model_base)
    digest = _sha256(path)
    expected = (getattr(settings, "keep_model_base_sha256", "") or "").strip().lower()
    if expected and digest != expected:
        raise KeepModelError("기본 YOLO 가중치의 SHA-256이 설정과 다릅니다.")
    return path, base["name"], digest


# --------------------------------------------------------------------------- request


def _uses_keep_model(spec: dict[str, Any]) -> bool:
    return any(prompt.get("source") == "keep_model" for prompt in spec.get("prompts", []))


def _guidance(spec: dict[str, Any]) -> list[Any]:
    """What the user can change on a video: objects, brushes and regions."""
    return [spec.get("prompts", []), spec.get("corrections", []), spec.get("manual_regions", [])]


def _approved_items(
    database: Database, batch_id: str, profile_id: str, *, corrected_only: bool = False
) -> list[tuple[dict[str, Any], dict[str, Any], str]]:
    """(item, preview job, dataset id) of the batch's approved items.

    A video the keep model produced and the user approved unchanged is left
    out (always with ``corrected_only``): training on the model's own output
    teaches it nothing. A corrected one (objects, brushes or regions changed
    from what the batch made) is kept.
    """
    from datasetui.segmentation.workflows import get_batch

    batch = get_batch(database, batch_id, profile_id, detail="summary")
    approved = [item for item in batch["items"] if item["review_status"] == "approved"]
    jobs = database.get_jobs([item["preview_id"] for item in approved])
    specs = {
        row["id"]: json.loads(row["spec_json"])
        for row in database.keep_model_batch_item_specs(batch_id)
    }
    result = []
    for item in approved:
        job = jobs[item["preview_id"]]
        original = specs.get(item["id"], {})
        current = job["payload"]["spec"]
        corrected = _guidance(current) != _guidance(original)
        if (corrected_only or _uses_keep_model(original)) and not corrected:
            continue
        result.append((item, job, batch["dataset_id"]))
    return result


def _preview(item, job, dataset_id, batch_id, origin) -> TrainingPreview:
    return TrainingPreview(
        preview_id=item["preview_id"],
        batch_id=batch_id,
        item_id=item["id"],
        dataset_id=dataset_id,
        episode_index=item["episode_index"],
        video_key=item["video_key"],
        artifact_fingerprint=job["result"]["artifact_fingerprint"],
        origin=origin,
    )


def list_applications(database: Database, model_id: str) -> list[dict[str, Any]]:
    rows = database.list_keep_model_applications(model_id)
    applications = []
    for row in rows:
        result = json.loads(row["result_json"]) if row["result_json"] else {}
        applications.append(
            {
                "job_id": row["id"],
                "dataset_id": row["dataset_id"],
                "template_id": row["template_id"],
                "video_keys": json.loads(row["video_keys_json"]),
                "episode_count": row["episode_count"],
                "job_status": row["job_status"],
                "batch_ids": result.get("batch_ids") or ([result["batch_id"]] if result.get("batch_id") else []),
                "created_at": row["created_at"],
            }
        )
    return applications


def carry_over_previews(database: Database, base_model_id: str, profile_id: str) -> list[TrainingPreview]:
    """What a round on top of ``base_model_id`` keeps without asking: the base
    model's own training videos that are still approved, and every video
    corrected and approved in the batches the base model was applied to."""
    previews: list[TrainingPreview] = []
    get_model(database, base_model_id, profile_id=profile_id)
    # The base model's training job recorded the videos it trained on.
    row = database.get_job_payload_row(base_model_id)
    record_previews = json.loads(row["payload_json"]).get("previews", []) if row is not None else []
    batches: dict[str, set[str]] = {}
    for recorded in record_previews:
        batches.setdefault(str(recorded["batch_id"]), set()).add(str(recorded["preview_id"]))
    for batch_id, preview_ids in batches.items():
        try:
            approved = _approved_items(database, batch_id, profile_id)
        except FileNotFoundError:
            continue
        for item, job, dataset_id in approved:
            if item["preview_id"] in preview_ids:
                previews.append(_preview(item, job, dataset_id, batch_id, "previous"))
    for application in list_applications(database, base_model_id):
        for batch_id in application["batch_ids"]:
            try:
                corrected = _approved_items(database, batch_id, profile_id, corrected_only=True)
            except FileNotFoundError:
                continue
            for item, job, dataset_id in corrected:
                previews.append(_preview(item, job, dataset_id, batch_id, "corrected"))
    return previews


def resolve_training_previews(
    database: Database, request: TrainCreate
) -> list[TrainingPreview]:
    """Every approved preview of the named batches (and their groups), by the
    batch's own approval rule, plus the base model's carry-over; raises when
    there is none."""
    from datasetui.segmentation.workflows import get_batch, group_batch_ids

    profile_id = str(request.profile_id)
    batch_ids: list[str] = []
    for batch_id in map(str, request.batch_ids):
        batch = get_batch(database, batch_id, profile_id, detail="summary")
        members = (
            group_batch_ids(database, batch["group_id"], profile_id)
            if request.include_group and batch.get("group_id")
            else [batch_id]
        )
        batch_ids.extend(member for member in members if member not in batch_ids)
    wanted = set(request.video_keys) if request.video_keys else None
    candidates: list[TrainingPreview] = []
    if request.base_model_id is not None and request.carry_over:
        candidates.extend(carry_over_previews(database, str(request.base_model_id), profile_id))
    for batch_id in batch_ids:
        for item, job, dataset_id in _approved_items(database, batch_id, profile_id):
            candidates.append(_preview(item, job, dataset_id, batch_id, "approved"))
    previews: list[TrainingPreview] = []
    seen: set[str] = set()
    # A video corrected after an application counts as corrected even when its batch is named too.
    for preview in sorted(candidates, key=lambda p: p.origin != "corrected"):
        key = str(preview.preview_id)
        if key in seen or (wanted and preview.video_key not in wanted):
            continue
        seen.add(key)
        previews.append(preview)
    if not previews:
        raise KeepModelError("승인된 영상이 없습니다. 몇 개 에피소드를 꼼꼼히 분할·승인한 뒤 학습하세요.")
    from datasetui.keep_model.contract import MAX_TRAIN_PREVIEWS

    if len(previews) > MAX_TRAIN_PREVIEWS:
        raise KeepModelError(f"한 번에 학습할 수 있는 승인 영상은 {MAX_TRAIN_PREVIEWS}개까지입니다.")
    return previews


def next_round(database: Database, base_model_id: str | None) -> int:
    if base_model_id is None:
        return 1
    return int(get_model(database, base_model_id)["round"] or 1) + 1


def _verify_previews(database: Database, settings: Settings, payload: TrainPayload) -> list[Any]:
    """The job's check: each recorded preview is still its item's approved
    preview and its files are those approved (fails closed otherwise)."""
    from datasetui.keep_model.training_set import PreviewSource
    from datasetui.segmentation.preview import preview_directory, verified_preview
    from datasetui.segmentation.workflows import get_batch

    profile_id = str(payload.profile_id)
    batches: dict[str, dict[str, Any]] = {}
    sources = []
    for preview in payload.previews:
        batch_id = str(preview.batch_id)
        if batch_id not in batches:
            batches[batch_id] = get_batch(database, batch_id, profile_id, detail="summary")
        item = next((item for item in batches[batch_id]["items"] if item["id"] == str(preview.item_id)), None)
        if item is None or item["preview_id"] != str(preview.preview_id) or item["review_status"] != "approved":
            raise KeepModelError(
                f"에피소드 {preview.episode_index} · {preview.video_key}의 승인이 해제되었습니다. 다시 승인한 뒤 학습을 요청하세요."
            )
        _, result = verified_preview(database, settings, str(preview.preview_id), verify_source=False)
        if result["artifact_fingerprint"] != preview.artifact_fingerprint:
            raise KeepModelError("학습 요청 뒤 미리보기 파일이 바뀌었습니다. 다시 요청하세요.")
        sources.append(
            PreviewSource(
                preview_id=str(preview.preview_id),
                root=preview_directory(settings, str(preview.preview_id)),
                dataset_id=str(preview.dataset_id),
                episode_index=preview.episode_index,
                video_key=preview.video_key,
            )
        )
    return sources


# --------------------------------------------------------------------------- the job


def run_training(
    database: Database,
    settings: Settings,
    *,
    job_id: str,
    worker_id: str,
    payload: dict[str, Any],
    trainer: Trainer | None = None,
) -> dict[str, Any]:
    from datasetui.job_progress import JobProgressReporter, WeightedProgress, report_progress
    from datasetui.keep_model.training_set import build_training_set
    from datasetui.segmentation.paths import output_lock

    request = TrainPayload.model_validate(payload)
    options = request.options.model_dump(mode="json")
    reporter = JobProgressReporter(database, job_id=job_id, worker_id=worker_id)
    frames = options["frames_per_video"] * len(request.previews)
    progress = WeightedProgress(
        reporter,
        {
            "preparing": frames * 0.2,
            "read": frames,
            # One epoch over the set costs about one pass of reading it.
            "train": frames * 0.8 * options["epochs"],
            "publish": frames * 0.05,
        },
    )

    def lease() -> None:
        database.assert_job_lease(job_id, worker_id=worker_id)

    initialize(database)
    final = model_dir(settings, job_id)
    if final.exists():
        # The job ran before and published (a worker lost after the rename).
        item = get_model(database, job_id)
        return {"model_id": job_id, "metrics": item["metrics"], "weights_sha256": item["weights_sha256"]}
    _mark(database, job_id, status="running", error=None)
    report_progress(progress, stage="preparing", completed=0, total=1, unit="items", current_item="승인한 미리보기 확인", force=True)
    models_root(settings).mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{job_id}-", dir=models_root(settings)))
    try:
        sources = _verify_previews(database, settings, request)
        base_weights, base_name, base_sha256 = resolve_base(database, settings, request)
        lease()
        report_progress(progress, stage="preparing", completed=1, total=1, unit="items", current_item="승인한 미리보기 확인")

        def on_frame(done: int, total: int) -> None:
            report_progress(progress, stage="read", completed=done, total=total, unit="frames", current_item="학습 세트 만들기")

        work = staging / "work"
        summary = build_training_set(
            sources,
            work / "dataset",
            frames_per_video=options["frames_per_video"],
            tail_seconds=options["tail_seconds"],
            one_instance=options["one_instance"],
            max_keep_share=options["max_keep_share"],
            label_check=options["label_check"],
            check_lease=lease,
            on_frame=on_frame,
        )
        _mark(database, job_id, summary_json=json.dumps(summary), base_sha256=base_sha256)

        def on_epoch(epoch: int, epochs: int, metrics: dict[str, float]) -> None:
            fitness = metrics.get("metrics/mAP50-95(M)")
            report_progress(
                progress,
                stage="train",
                completed=epoch,
                total=epochs,
                unit="epochs",
                current_item=f"YOLO 학습 {epoch}/{epochs}"
                + (f" · mask mAP50-95 {fitness:.3f}" if isinstance(fitness, float) else ""),
            )

        report_progress(progress, stage="train", completed=0, total=options["epochs"], unit="epochs", current_item="YOLO 학습 준비", force=True)
        release_gpu_models()
        run = trainer or ultralytics_trainer(settings)
        best, metrics = run(
            base_weights=base_weights,
            data_yaml=work / "dataset" / "data.yaml",
            run_dir=work / "run",
            options=options,
            on_epoch=on_epoch,
            check_lease=lease,
        )
        if best.is_symlink() or not best.is_file():
            raise KeepModelError("학습이 체크포인트를 남기지 않았습니다.")
        report_progress(progress, stage="publish", completed=0, total=1, unit="items", current_item="모델 등록", force=True)
        shutil.copyfile(best, staging / "weights.pt")
        results = next((work / "run").rglob("results.csv"), None) if (work / "run").exists() else None
        if results is not None and results.is_file() and not results.is_symlink():
            shutil.copyfile(results, staging / "results.csv")
        shutil.rmtree(work)
        files = {path.name: _sha256(path) for path in sorted(staging.iterdir()) if path.is_file()}
        record = {
            "schema_version": RECORD_SCHEMA,
            "model_id": job_id,
            "name": get_model(database, job_id)["name"],
            "base": {
                "model_id": str(request.base_model_id) if request.base_model_id else None,
                "name": base_name,
                "sha256": base_sha256,
            },
            "options": options,
            "training_set": summary,
            "previews": [preview.model_dump(mode="json") for preview in request.previews],
            "metrics": metrics,
            "trainer": trainer_identity(trainer),
            "files": files,
            "created_at": utc_now(),
        }
        (staging / "record.json").write_text(json.dumps(record, indent=1, ensure_ascii=False), encoding="utf-8")
        record_sha256 = _sha256(staging / "record.json")
        lease()
        with output_lock(settings, f"keep-model-{job_id}"):
            if final.exists() or final.is_symlink():
                shutil.rmtree(staging, ignore_errors=True)
                item = get_model(database, job_id)
                return {"model_id": job_id, "metrics": item["metrics"], "weights_sha256": item["weights_sha256"]}
            database.begin_job_finalization(job_id, worker_id=worker_id)
            staging.rename(final)
        _mark(
            database,
            job_id,
            status="succeeded",
            metrics_json=json.dumps(metrics),
            weights_sha256=files["weights.pt"],
            record_sha256=record_sha256,
            finished_at=utc_now(),
        )
        report_progress(progress, stage="publish", completed=1, total=1, unit="items", current_item="모델 등록")
        return {"model_id": job_id, "metrics": metrics, "weights_sha256": files["weights.pt"], "training_set": summary}
    except BaseException as exc:
        shutil.rmtree(staging, ignore_errors=True)
        try:
            _mark(database, job_id, status="failed", error=str(exc)[:500], finished_at=utc_now())
        except Exception:
            pass
        raise


def release_gpu_models() -> None:
    """Free the SAM models a GPU worker keeps between jobs before training."""
    try:
        from datasetui.segmentation.engine import release_cached_models

        release_cached_models()
    except ImportError:
        return


def trainer_identity(trainer: Trainer | None) -> dict[str, Any]:
    if trainer is not None:
        return {"name": getattr(trainer, "__name__", type(trainer).__name__)}
    try:
        import ultralytics

        return {"name": "ultralytics", "version": ultralytics.__version__}
    except ImportError:
        return {"name": "ultralytics"}


# --------------------------------------------------------------------------- ultralytics


def _number(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def ultralytics_trainer(settings: Settings) -> Trainer:
    """Fine-tune with Ultralytics (imported only on the GPU worker)."""

    def train(*, base_weights, data_yaml, run_dir, options, on_epoch, check_lease):
        # Ultralytics writes its settings file under the home directory, which
        # the NAS UID may not have; keep it in the cache instead.
        os.environ.setdefault("YOLO_CONFIG_DIR", str(Path(settings.cache_root) / "ultralytics"))
        os.environ.setdefault("YOLO_OFFLINE", "1")
        try:
            from ultralytics import YOLO
        except ImportError as exc:
            raise KeepModelError("GPU 작업자에 ultralytics가 설치되어 있지 않습니다.") from exc
        model = YOLO(str(base_weights))
        if getattr(model, "task", None) != "segment":
            raise KeepModelError("YOLO 세그멘테이션(-seg) 가중치에서만 시작할 수 있습니다.")
        batches = {"count": 0}

        def batch_end(_trainer) -> None:
            batches["count"] += 1
            if batches["count"] % 10 == 0:
                check_lease()

        def fit_epoch_end(trainer) -> None:
            check_lease()
            metrics = {key: n for key, value in (getattr(trainer, "metrics", None) or {}).items() if (n := _number(value)) is not None}
            # The final validation of best.pt fires this once more, past the last epoch.
            epochs = int(trainer.epochs)
            on_epoch(min(int(trainer.epoch) + 1, epochs), epochs, metrics)

        model.add_callback("on_train_batch_end", batch_end)
        model.add_callback("on_fit_epoch_end", fit_epoch_end)
        results = model.train(
            data=str(data_yaml),
            epochs=options["epochs"],
            imgsz=options["imgsz"],
            batch=options["batch"],
            patience=options["patience"],
            seed=options["seed"],
            deterministic=True,
            project=str(run_dir),
            name="train",
            exist_ok=True,
            plots=False,
            workers=2,
            verbose=False,
        )
        trainer = model.trainer
        best = Path(trainer.best) if Path(trainer.best).is_file() else Path(trainer.last)
        raw = getattr(results, "results_dict", None) or getattr(trainer, "metrics", None) or {}
        metrics = {key: n for key, value in raw.items() if (n := _number(value)) is not None}
        metrics["epochs_run"] = float(int(trainer.epoch) + 1)
        return best, metrics

    return train


def read_results(path: Path) -> list[dict[str, float]]:
    """Per-epoch rows of a results.csv (for the model detail view)."""
    if path.is_symlink() or not path.is_file():
        return []
    with path.open(newline="", encoding="utf-8") as stream:
        rows = []
        for row in csv.DictReader(stream):
            rows.append({key.strip(): n for key, value in row.items() if key and (n := _number(value)) is not None})
        return rows
