"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { LuBrainCircuit, LuCheck, LuWandSparkles } from "react-icons/lu";
import {
  applyKeepModel,
  approvedTraining,
  canTrain,
  carryOverVideos,
  getKeepModelCarryOver,
  defaultBaseModelId,
  isActiveKeepModel,
  keepModelFlow,
  keepModelLabel,
  keepModelLine,
  listKeepModels,
  MASK_MAP_KEY,
  trainKeepModel,
  trainingEstimate,
  type KeepModel,
  type KeepModelBase,
  type KeepModelCarryOver,
} from "@/lib/keep-model-api";
import { formatDuration } from "@/lib/job-presentation";
import type { SegmentationBatch } from "@/lib/segmentation-api";
import { segmentationBatchHref } from "@/lib/segmentation-location";
import type { Job } from "@/lib/workbench-api";
import { usePolling } from "@/lib/use-polling";
import { errorText } from "./support";

type Props = {
  profileId: string;
  batch: SegmentationBatch;
  /** Episodes of the dataset an application covers; unknown while the scope loads. */
  datasetEpisodes?: number;
  /** An application's batch preparation, followed like any preparation. */
  onPrepareJob?: (job: Job) => void;
};

/**
 * "YOLO로 전체 적용": approve a few videos, train, apply the model to every
 * episode, correct what it marks and train again. The steps show where the
 * dataset is; the button that moves it on is the primary one. Each round
 * starts from the last model trained on this dataset unless another base is
 * chosen under 고급 설정.
 */
export function KeepModelPanel({
  profileId,
  batch,
  datasetEpisodes,
  onPrepareJob,
}: Props) {
  const [models, setModels] = useState<KeepModel[]>([]);
  const [configuredBase, setConfiguredBase] = useState<KeepModelBase>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [chosenBase, setChosenBase] = useState<string | null | undefined>(
    undefined,
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const active = models.some(isActiveKeepModel);
  usePolling(
    async (signal) => {
      try {
        const body = await listKeepModels(profileId, signal);
        setModels(body.models);
        setConfiguredBase(body.configured_base);
        setLoaded(true);
        setLoadFailed(false);
        return body.models.some(isActiveKeepModel) ? 3000 : 30000;
      } catch (error) {
        // The loop asks again by itself; the panel says why it is idle.
        if (!signal.aborted) setLoadFailed(true);
        throw error;
      }
    },
    `${profileId}:${active ? "active" : "idle"}`,
  );

  const { videos, episodes } = approvedTraining(batch);
  const finished = models.filter((model) => model.status === "succeeded");
  const baseModelId =
    chosenBase === undefined
      ? defaultBaseModelId(models, batch.dataset_id, configuredBase)
      : chosenBase;

  // On top of an earlier model, a round also keeps that model's training
  // videos and the ones corrected where it was applied.
  const [carryOver, setCarryOver] = useState<KeepModelCarryOver | null>(null);
  const finishedCount = finished.length;
  useEffect(() => {
    setCarryOver(null);
    if (!baseModelId) return;
    const controller = new AbortController();
    getKeepModelCarryOver(baseModelId, profileId, controller.signal)
      .then(setCarryOver)
      .catch(() => {
        if (!controller.signal.aborted) setCarryOver(null);
      });
    return () => controller.abort();
  }, [baseModelId, profileId, finishedCount, batch.id]);
  const carried = carryOverVideos(carryOver);
  const ready =
    canTrain(videos, baseModelId, configuredBase, carried) && !active;

  const flow = keepModelFlow({
    models,
    datasetId: batch.dataset_id,
    approvedVideos: videos,
    approvedEpisodes: episodes,
    correctedVideos: carryOver?.corrected ?? 0,
  });
  const { applyTarget, training, application } = flow;
  const applying =
    application?.job_status === "queued" ||
    application?.job_status === "running";
  // The batch an application made, unless it is the one open now.
  const appliedBatch =
    application?.batch_ids.find((id) => id !== batch.id) ?? null;
  const estimate = training ? trainingEstimate(training) : null;
  const lastFailed = models[0]?.status === "failed" ? models[0] : null;
  const episodeWords =
    typeof datasetEpisodes === "number" && datasetEpisodes > 0
      ? `에피소드 ${datasetEpisodes.toLocaleString()}개 전체`
      : "전체 에피소드";

  async function start() {
    setBusy(true);
    setMessage(null);
    try {
      const { model } = await trainKeepModel({
        profile_id: profileId,
        idempotency_key: `keep-model:${batch.id}:${crypto.randomUUID()}`,
        batch_ids: [batch.id],
        include_group: true,
        carry_over: true,
        base_model_id: baseModelId,
      });
      setModels((current) => [
        model,
        ...current.filter((item) => item.id !== model.id),
      ]);
      setMessage("학습을 대기열에 넣었습니다. 끝나면 점수가 표시됩니다.");
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function apply(target: KeepModel) {
    const score = target.metrics?.[MASK_MAP_KEY];
    if (
      !window.confirm(
        [
          "YOLO 모델을 전체 에피소드에 적용합니다.",
          "",
          `모델: ${keepModelLabel(target)}${typeof score === "number" ? ` (mask mAP50-95 ${score.toFixed(3)})` : ""}`,
          `대상: 이 데이터셋의 ${episodeWords} → 새 작업 묶음`,
          "",
          "신뢰도가 낮은 프레임이 있는 영상만 검토 대상으로 표시됩니다. 나머지는 검토 목록의 「신호 없는 검토 대기 일괄 승인」으로 한 번에 승인할 수 있습니다.",
        ].join("\n"),
      )
    )
      return;
    setBusy(true);
    setMessage(null);
    try {
      const job = await applyKeepModel(target.id, {
        profile_id: profileId,
        idempotency_key: `keep-apply:${target.id}:${crypto.randomUUID()}`,
        dataset_id: batch.dataset_id,
      });
      onPrepareJob?.(job);
      setMessage(
        "전체 에피소드 적용을 시작했습니다. 작업 묶음이 준비되면 열립니다.",
      );
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="segmentation-output-card segmentation-keep-model"
      aria-label="YOLO로 전체 적용"
    >
      <p className="segmentation-keep-model__lead">
        몇 개 에피소드만 꼼꼼히 승인하면, 그 마스크로 YOLO를 학습해 나머지
        에피소드를 한 번에 분할합니다.
      </p>
      <ol className="segmentation-keep-model__steps">
        {flow.steps.map((step, index) => (
          <li
            key={step.key}
            data-state={step.state}
            aria-current={step.state === "current" ? "step" : undefined}
          >
            <span className="segmentation-keep-model__mark" aria-hidden>
              {step.state === "done" ? <LuCheck /> : index + 1}
            </span>
            <div>
              <strong>
                {step.label}
                {step.state === "done" && (
                  <span className="sr-only"> (완료)</span>
                )}
              </strong>
              <small>{step.detail}</small>
              {step.key === "apply" && appliedBatch && !applying && (
                <Link
                  className="segmentation-keep-model__link"
                  href={segmentationBatchHref(appliedBatch, batch.dataset_id)}
                >
                  적용한 묶음 열기
                </Link>
              )}
            </div>
          </li>
        ))}
      </ol>
      {training && (
        <div
          className="validation-progress"
          data-active="true"
          data-determinate={estimate !== null}
          data-status={training.status}
        >
          <div
            className="validation-progress__track"
            role="progressbar"
            aria-label="YOLO 학습 진행률"
            aria-valuemin={estimate === null ? undefined : 0}
            aria-valuemax={estimate === null ? undefined : 100}
            aria-valuenow={estimate?.percent}
          >
            <span
              style={
                estimate === null
                  ? undefined
                  : { width: `${estimate.percent}%`, minWidth: 0 }
              }
            />
          </div>
          <p>
            {training.status === "queued"
              ? "대기 중 · 앞선 GPU 작업이 끝나면 시작합니다"
              : (training.progress?.current_item ?? "학습 중")}
          </p>
          {estimate !== null && (
            <p>
              <strong>{estimate.percent}%</strong>
              {estimate.remainingSeconds !== null && (
                <>
                  {" "}
                  · 남은 예상 약{" "}
                  <strong>{formatDuration(estimate.remainingSeconds)}</strong>
                </>
              )}
            </p>
          )}
        </div>
      )}
      <div className="segmentation-keep-model__actions">
        <button
          type="button"
          className={`workbench-button${flow.next === "train" ? " workbench-button--primary" : ""}`}
          disabled={!ready || busy}
          onClick={() => void start()}
        >
          <LuBrainCircuit aria-hidden />{" "}
          {active
            ? "학습 중…"
            : videos === 0 && carried > 0
              ? "보정한 영상으로 이어 학습"
              : "승인한 영상으로 YOLO 학습"}
        </button>
        {applyTarget && (
          <button
            type="button"
            className={`workbench-button${flow.next === "apply" ? " workbench-button--primary" : ""}`}
            disabled={busy || applying}
            onClick={() => void apply(applyTarget)}
          >
            <LuWandSparkles aria-hidden />{" "}
            {applying ? "적용 준비 중…" : `${episodeWords}에 적용`}
          </button>
        )}
      </div>
      {baseModelId && carried > 0 && !active && (
        <p className="segmentation-keep-model__note">
          다음 학습에는 이전 학습 영상 {carryOver?.previous ?? 0}개와 적용 후
          고쳐서 승인한 영상 {carryOver?.corrected ?? 0}개가 함께 들어갑니다.
        </p>
      )}
      {loaded && !active && videos === 0 && carried === 0 && (
        <p className="segmentation-keep-model__note">
          왼쪽 목록에서 영상을 승인하면 학습할 수 있습니다. YOLO 결과를 고치지
          않고 승인한 영상은 학습에서 빠집니다.
        </p>
      )}
      {loadFailed && (
        <p className="segmentation-warning" role="alert">
          YOLO 모델 목록을 불러오지 못했습니다. 잠시 뒤 자동으로 다시
          시도합니다.
        </p>
      )}
      {loaded && !configuredBase?.available && finished.length === 0 && (
        <p className="segmentation-warning" role="alert">
          기본 YOLO 가중치 파일이 서버에 없어 첫 학습을 시작할 수 없습니다. 서버
          설정(DATASETUI_KEEP_MODEL_BASE)이 필요합니다.
        </p>
      )}
      {lastFailed && !active && (
        <p className="segmentation-keep-model__failure" role="alert">
          마지막 학습이 실패했습니다
          {lastFailed.error ? `: ${lastFailed.error}` : "."}
        </p>
      )}
      {message && (
        <p className="segmentation-keep-model__note" aria-live="polite">
          {message}
        </p>
      )}
      <details className="segmentation-disclosure segmentation-keep-model__more">
        <summary>고급 설정</summary>
        <label>
          <span>시작 가중치</span>
          <select
            className="workbench-input"
            value={baseModelId ?? ""}
            disabled={!loaded || busy}
            onChange={(event) => setChosenBase(event.target.value || null)}
          >
            <option value="" disabled={!configuredBase?.available}>
              {configuredBase
                ? `기본 가중치 · ${configuredBase.name}${configuredBase.available ? "" : " (파일 없음)"}`
                : "기본 가중치 (설정 안 됨)"}
            </option>
            {finished.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
          <small>
            따로 고르지 않으면 이 데이터셋에서 마지막으로 학습한 모델에서 이어
            갑니다.
          </small>
        </label>
      </details>
      {models.length > 0 && (
        <details className="segmentation-disclosure segmentation-keep-model__more">
          <summary>학습한 모델 {models.length}개</summary>
          <ul className="segmentation-keep-model__list">
            {models.map((model) => (
              <li key={model.id} data-status={model.status}>
                <span className="segmentation-keep-model__name">
                  {model.name}
                </span>
                <small>{keepModelLine(model)}</small>
                <time dateTime={model.created_at}>
                  {new Date(model.created_at).toLocaleString("ko-KR", {
                    dateStyle: "short",
                    timeStyle: "short",
                  })}
                </time>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
