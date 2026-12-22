import type { SegmentationBatch } from "./segmentation-api";
import { wholeJobEstimate } from "./job-presentation";
import { notifyJobAccepted, requestJson, type Job } from "./workbench-api";

/**
 * Keep models: YOLO segmentation models fine-tuned on the masks of approved
 * segmentation previews (backend `datasetui.keep_model`).
 */

export type KeepModelStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type KeepModelSummary = {
  split_policy: "episodes" | "frames";
  episodes: number;
  train_frames: number;
  val_frames: number;
  empty_frames?: number;
  label_iou_mean?: number | null;
  /** Frames left out because the approved mask breaks for a moment there. */
  skipped_suspect_frames?: number;
  /** Approved videos that have such a break. */
  suspect_videos?: number;
  /** Frames left out because almost the whole frame is kept. */
  skipped_full_frames?: number;
  validation_episodes?: Array<{ dataset_id: string; episode_index: number }>;
};

/** One application of a model to a dataset. */
export type KeepModelApplication = {
  job_id: string;
  dataset_id: string;
  template_id: string;
  video_keys: string[];
  episode_count: number;
  job_status: string;
  batch_ids: string[];
  created_at: string;
};

export type KeepModel = {
  id: string;
  /** 1 for a model trained from the configured base, +1 per round on top. */
  round?: number;
  applications?: KeepModelApplication[];
  profile_id: string;
  name: string;
  base_model_id: string | null;
  base_name: string | null;
  video_keys: string[];
  dataset_ids: string[];
  status: KeepModelStatus;
  job_status?: string;
  summary: KeepModelSummary | null;
  metrics: Record<string, number> | null;
  weights_sha256: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  /** The training job's progress, as the job reports it. */
  progress?: {
    overall?: number;
    current_item?: string;
    stage?: string;
    elapsed_seconds?: number;
  } | null;
};

export type KeepModelBase = { name: string; available: boolean } | null;

export type KeepModelList = {
  configured_base: KeepModelBase;
  models: KeepModel[];
};

export type KeepModelTrainOptions = {
  frames_per_video?: number;
  tail_seconds?: number;
  one_instance?: boolean;
  max_keep_share?: number;
  label_check?: boolean;
  epochs?: number;
  imgsz?: number;
  batch?: number;
  patience?: number;
};

export type KeepModelTrainRequest = {
  profile_id: string;
  idempotency_key: string;
  batch_ids: string[];
  include_group?: boolean;
  /** With a base model: add its training videos and the corrected ones. */
  carry_over?: boolean;
  video_keys?: string[] | null;
  base_model_id?: string | null;
  name?: string | null;
  options?: KeepModelTrainOptions;
};

const ROOT = "/api/v1/segmentation/keep-models";

export function listKeepModels(profileId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ profile_id: profileId });
  return requestJson<KeepModelList>(`${ROOT}?${query}`, { signal }).then(
    (body) => ({
      configured_base: body?.configured_base ?? null,
      models: Array.isArray(body?.models) ? body.models : [],
    }),
  );
}

export async function trainKeepModel(input: KeepModelTrainRequest) {
  const body = await requestJson<{ job: Job; model: KeepModel }>(
    `${ROOT}/train`,
    { method: "POST", body: JSON.stringify(input) },
  );
  notifyJobAccepted(body.job);
  return body;
}

/** What a round on top of a model adds by itself, by origin. */
export type KeepModelCarryOver = { previous: number; corrected: number };

export function getKeepModelCarryOver(
  modelId: string,
  profileId: string,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ profile_id: profileId });
  return requestJson<KeepModelCarryOver>(
    `${ROOT}/${modelId}/carry-over?${query}`,
    { signal },
  ).then((body) => ({
    previous: Number(body?.previous) || 0,
    corrected: Number(body?.corrected) || 0,
  }));
}

export type KeepModelApplyRequest = {
  profile_id: string;
  idempotency_key: string;
  dataset_id: string;
  /** Null: the cameras the model was trained on. */
  video_keys?: string[] | null;
  /** Null: every episode of the dataset. */
  episode_indices?: number[] | null;
};

/**
 * Apply a model to a dataset: the server saves a template and queues the
 * batch preparation; the returned job is followed like any preparation.
 */
export async function applyKeepModel(
  modelId: string,
  input: KeepModelApplyRequest,
) {
  const job = await requestJson<Job>(`${ROOT}/${modelId}/apply`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  notifyJobAccepted(job);
  return job;
}

/** Mask mAP50-95 on the held-out frames, the number the list shows. */
export const MASK_MAP_KEY = "metrics/mAP50-95(M)";

export function isActiveKeepModel(model: KeepModel): boolean {
  return model.status === "queued" || model.status === "running";
}

/** What the batch would train on: approved videos and their episodes. */
export function approvedTraining(batch: SegmentationBatch): {
  videos: number;
  episodes: number;
} {
  const approved = batch.items.filter(
    (item) => item.review_status === "approved",
  );
  return {
    videos: approved.length,
    episodes: new Set(approved.map((item) => item.episode_index)).size,
  };
}

/**
 * The weights a new round starts from: the newest finished model trained on
 * this dataset (each round builds on the last), otherwise the configured base
 * (null), otherwise the newest finished model of any dataset.
 */
export function defaultBaseModelId(
  models: readonly KeepModel[],
  datasetId: string,
  configuredBase: KeepModelBase,
): string | null {
  const finished = models.filter((model) => model.status === "succeeded");
  const same = finished.find((model) => model.dataset_ids.includes(datasetId));
  if (same) return same.id;
  if (configuredBase?.available) return null;
  return finished[0]?.id ?? null;
}

/** Videos a round adds by itself on top of the base (0 without a base). */
export function carryOverVideos(carryOver: KeepModelCarryOver | null): number {
  return carryOver ? carryOver.previous + carryOver.corrected : 0;
}

/**
 * Whether training can start from the chosen base: approved videos in the
 * batch, or (on top of an earlier model) the videos it carries over.
 */
export function canTrain(
  approvedVideos: number,
  baseModelId: string | null,
  configuredBase: KeepModelBase,
  carriedVideos = 0,
): boolean {
  if (approvedVideos < 1 && !(baseModelId !== null && carriedVideos > 0))
    return false;
  return baseModelId !== null || !!configuredBase?.available;
}

/** One line under a model's name: state, score and set size. */
export function keepModelLine(model: KeepModel): string {
  if (model.status === "queued") return "대기 중";
  if (model.status === "running") {
    const overall = model.progress?.overall;
    const step = model.progress?.current_item ?? "학습 중";
    return typeof overall === "number"
      ? `${step} · ${Math.round(overall * 100)}%`
      : step;
  }
  if (model.status === "failed")
    return `실패${model.error ? ` · ${model.error}` : ""}`;
  if (model.status === "cancelled") return "취소됨";
  const parts = [];
  const score = model.metrics?.[MASK_MAP_KEY];
  if (typeof score === "number")
    parts.push(`mask mAP50-95 ${score.toFixed(3)}`);
  const summary = model.summary;
  if (summary) {
    parts.push(
      `에피소드 ${summary.episodes}개 · 학습 ${summary.train_frames} / 검증 ${summary.val_frames} 프레임`,
    );
    if (summary.split_policy === "frames")
      parts.push("에피소드가 3개 미만이라 프레임으로 검증");
    if (summary.skipped_suspect_frames)
      parts.push(
        `승인 마스크가 끊긴 영상 ${summary.suspect_videos ?? 0}개의 ${summary.skipped_suspect_frames}프레임 제외`,
      );
  }
  return parts.join(" · ") || "완료";
}

/** "3차 모델": the round when the server sends one, otherwise the model's name. */
export function keepModelLabel(model: KeepModel): string {
  return typeof model.round === "number" && model.round > 0
    ? `${model.round}차 모델`
    : model.name;
}

/** Percent and remaining time of a running training (null before the job reports a plan). */
export function trainingEstimate(
  model: KeepModel,
): { percent: number; remainingSeconds: number | null } | null {
  return wholeJobEstimate(
    model.progress?.overall,
    model.progress?.elapsed_seconds ?? null,
  );
}

export type KeepFlowStepKey = "approve" | "train" | "apply" | "correct";

export type KeepFlowStep = {
  key: KeepFlowStepKey;
  label: string;
  state: "done" | "current" | "todo";
  detail: string;
};

export type KeepFlow = {
  steps: KeepFlowStep[];
  /** The model a new application uses: the dataset's newest, otherwise the newest of any dataset. */
  applyTarget: KeepModel | null;
  /** The model being trained now. */
  training: KeepModel | null;
  /** The newest application of `applyTarget` to this dataset. */
  application: KeepModelApplication | null;
  /** The button that moves the flow on; null while a training runs. */
  next: "train" | "apply" | null;
};

/**
 * Where the dataset is in "approve a few videos → train → apply to every
 * episode → correct and train again", from the models and their applications.
 */
export function keepModelFlow(input: {
  models: readonly KeepModel[];
  datasetId: string;
  approvedVideos: number;
  approvedEpisodes: number;
  /** Videos corrected where the base model was applied (carry-over). */
  correctedVideos: number;
}): KeepFlow {
  const { models, datasetId, approvedVideos, approvedEpisodes } = input;
  const finished = models.filter((model) => model.status === "succeeded");
  const own = finished.find((model) => model.dataset_ids.includes(datasetId));
  const applyTarget = own ?? finished[0] ?? null;
  const training = models.find(isActiveKeepModel) ?? null;
  const application =
    applyTarget?.applications
      ?.filter((item) => item.dataset_id === datasetId)
      .at(-1) ?? null;
  const applying =
    application?.job_status === "queued" ||
    application?.job_status === "running";
  const applied = application?.job_status === "succeeded";

  const score = applyTarget?.metrics?.[MASK_MAP_KEY];
  const trainDetail = training
    ? "학습 중"
    : applyTarget
      ? `${keepModelLabel(applyTarget)}${typeof score === "number" ? ` · mask mAP50-95 ${score.toFixed(3)}` : ""}${own ? "" : " · 다른 데이터셋에서 학습"}`
      : "아직 학습한 모델이 없습니다";
  const applyDetail = applying
    ? "작업 묶음 준비 중"
    : applied
      ? `에피소드 ${application.episode_count.toLocaleString()}개에 적용함`
      : application
        ? "적용이 끝나지 않았습니다. 다시 적용할 수 있습니다"
        : "학습한 모델로 모든 에피소드를 분할합니다";
  const correctDetail =
    input.correctedVideos > 0
      ? `고쳐서 승인한 영상 ${input.correctedVideos}개가 다음 학습에 들어갑니다`
      : "표시된 영상만 고쳐 승인하면 다음 학습에 들어갑니다";

  const approved = approvedVideos > 0;
  const reached: Record<KeepFlowStepKey, boolean> = {
    approve: approved || !!applyTarget || !!training,
    train: !!applyTarget && !training,
    apply: !!applied,
    correct: false,
  };
  const order: KeepFlowStepKey[] = ["approve", "train", "apply", "correct"];
  const current = order.find((key) => !reached[key]) ?? "correct";
  const details: Record<KeepFlowStepKey, string> = {
    approve: approved
      ? `승인한 영상 ${approvedVideos}개 · 에피소드 ${approvedEpisodes}개`
      : reached.approve
        ? "이 묶음에서 새로 승인한 영상은 없습니다"
        : "몇 개 에피소드만 꼼꼼히 승인하면 됩니다",
    train: trainDetail,
    apply: applyDetail,
    correct: correctDetail,
  };
  const labels: Record<KeepFlowStepKey, string> = {
    approve: "영상 승인",
    train: "YOLO 학습",
    apply: "전체 에피소드 적용",
    correct: "고쳐서 다시 학습",
  };
  return {
    steps: order.map((key) => ({
      key,
      label: labels[key],
      state: reached[key] ? "done" : key === current ? "current" : "todo",
      detail: details[key],
    })),
    applyTarget,
    training,
    application,
    // A model of another dataset is applied as it is only when nothing is
    // approved here to train on.
    next: training
      ? null
      : applyTarget && !applied && !applying && (own || !approved)
        ? "apply"
        : "train",
  };
}
