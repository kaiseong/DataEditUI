import type { Job, JobBatchSummary } from "./workbench-api";
import {
  datasetOverviewPath,
  validationRecordPath,
} from "./dataset-navigation";
import { queueLabel } from "./system-status";
import { segmentationBatchHref } from "./segmentation-location";
import { cameraLabel } from "./segmentation-draft";

const LABELS: Record<string, string> = {
  "datasets.scan": "라이브러리 새로 확인",
  "phase2.smoke": "시스템 확인",
  "hf.import": "Hugging Face 원본 가져오기",
  "curation.materialize": "선별·가공 데이터셋 생성",
  "datasets.merge": "데이터셋 합치기",
  "datasets.validate": "데이터셋 검증",
  "datasets.convert_v21": "v2.1 작업본 변환",
  "datasets.export_nas": "NAS로 내보내기",
  "datasets.upload_hf": "Hugging Face 업로드",
  "datasets.copy_pc_key": "학습 PC로 복사",
  "datasets.copy_pc_password": "학습 PC로 복사",
  "datasets.delivery_preflight": "전달 전 전체 검사",
  "hf.delete": "Hugging Face 영구 삭제",
  "datasets.empty_trash": "NAS 휴지통 비우기",
  "segmentation.sample": "현재 프레임 분할 샘플",
  "segmentation.batch_prepare": "영역 분할 원본 확인 · 일괄 준비",
  "segmentation.preview": "작업 영역 마스크 · 미리보기",
  "segmentation.export": "영역 분할 데이터셋 생성",
  "segmentation.batch_export": "영역 분할 일괄 데이터셋 생성",
  "robot_body.calibrate": "로봇 몸체 캘리브레이션",
  "keep_model.train": "YOLO 보존 모델 학습",
};

const BATCH_LABEL = "분할 묶음";

/** Other words for the same kinds that a search also finds. */
const OTHER_WORDS: Record<string, string[]> = {
  "curation.materialize": ["큐레이션"],
  "datasets.merge": ["병합"],
  "datasets.copy_pc_key": ["사용자 PC"],
  "datasets.copy_pc_password": ["사용자 PC"],
  "segmentation.batch_prepare": ["segmentation"],
  "segmentation.export": ["segmentation"],
  "segmentation.batch_export": ["segmentation"],
};

export function jobLabel(
  job: Pick<Job, "kind"> & Partial<Pick<Job, "batch_summary">>,
): string {
  if (job.batch_summary) return BATCH_LABEL;
  return LABELS[job.kind] ?? `작업 · ${job.kind}`;
}

/**
 * Kinds whose screen label (or another word for it) holds the search text: the
 * server only knows kind names, so "합치기" is sent along as datasets.merge.
 */
export function kindsMatchingLabel(text: string): string[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return [];
  const kinds = Object.entries(LABELS)
    .filter(([kind, label]) =>
      [label, ...(OTHER_WORDS[kind] ?? [])].some((word) =>
        word.toLowerCase().includes(needle),
      ),
    )
    .map(([kind]) => kind);
  if (BATCH_LABEL.includes(needle)) kinds.push("segmentation.preview");
  return [...new Set(kinds)];
}

/** "완료 3 · 실패 1 · 대기 250" for a folded segmentation batch. */
export function batchCountsText(summary: JobBatchSummary): string {
  const count = (...statuses: Array<keyof JobBatchSummary["counts"]>) =>
    statuses.reduce((sum, status) => sum + (summary.counts[status] ?? 0), 0);
  const parts: Array<[string, number]> = [
    ["완료", count("succeeded")],
    ["실패", count("failed", "interrupted")],
    ["실행", count("running")],
    ["대기", count("queued")],
    ["중지", count("cancelled")],
  ];
  return parts
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label} ${value}`)
    .join(" · ");
}

export function jobDescription(
  job: Pick<Job, "kind" | "payload"> &
    Partial<Pick<Job, "dataset_name" | "batch_summary">>,
): string {
  if (job.batch_summary) {
    return [job.dataset_name, batchCountsText(job.batch_summary)]
      .filter(Boolean)
      .join(" · ");
  }
  for (const key of [
    "output_name",
    "dataset_name",
    "repo_name",
    "destination",
  ]) {
    const value = job.payload[key];
    if (typeof value === "string") return value;
  }
  // Checks and previews only carry ids: the server names the dataset, and the
  // last folder of the stored path stands in for rows it could not name.
  const relativePath = job.payload.relative_path;
  const dataset =
    job.dataset_name ||
    (typeof relativePath === "string"
      ? relativePath.split("/").filter(Boolean).pop()
      : undefined);
  // segmentation jobs carry their target inside the spec
  const spec = job.payload.spec;
  if (spec && typeof spec === "object") {
    const { episode_index, video_key } = spec as {
      episode_index?: unknown;
      video_key?: unknown;
    };
    const parts = [
      dataset,
      typeof episode_index === "number" ? `Episode ${episode_index}` : null,
      typeof video_key === "string" ? cameraLabel(video_key) : null,
    ].filter(Boolean);
    if (parts.length) return parts.join(" · ");
  }
  if (dataset) return dataset;
  return job.kind === "datasets.scan" ? "공유 저장소에서 데이터셋 찾기" : "";
}

/**
 * Where a queued job stands: the queue in plain words, its place, and the job
 * it waits behind. No time estimate: queue order alone gives no basis for one.
 */
export function queueWaitText(
  job: Pick<Job, "queue_name" | "queue_position" | "queue_ahead">,
): string | null {
  if (job.queue_position == null) return null;
  const place = `${queueLabel(job.queue_name)} 대기열 ${job.queue_position}번째`;
  const ahead = job.queue_ahead;
  if (!ahead) return `${place} · 작업자 배정을 기다리고 있습니다.`;
  const owner = ahead.profile_name ? `${ahead.profile_name} · ` : "";
  const state = ahead.status === "running" ? "실행 중" : "대기 중";
  return `${place} · 앞 작업: ${owner}${jobLabel({ kind: ahead.kind })} (${state})`;
}

/** "2번째 시도" once a worker was lost; null for a first run. */
export function attemptText(
  job: Pick<Job, "status" | "error_code"> & Partial<Pick<Job, "attempt">>,
): string | null {
  const attempt = job.attempt ?? 0;
  if (job.status === "running" && attempt > 1) return `${attempt}번째 시도`;
  if (job.status === "queued" && job.error_code === "worker_lost" && attempt)
    return `${attempt + 1}번째 시도 대기 · 작업자가 중단되어 처음부터 다시 실행합니다`;
  return null;
}

export function jobResultLinks(
  job: Pick<Job, "kind" | "status" | "result"> &
    Partial<Pick<Job, "id" | "payload">>,
) {
  if (job.status !== "succeeded" || !job.result) return [];
  const links: Array<{ label: string; href: string }> = [];
  const registered = job.result.registered_outputs;
  if (Array.isArray(registered)) {
    for (const output of registered) {
      if (
        output &&
        typeof output === "object" &&
        typeof output.dataset_id === "string" &&
        /^[a-f0-9-]{36}$/.test(output.dataset_id)
      ) {
        links.push({
          label:
            typeof output.name === "string"
              ? `${output.name} 열기`
              : "출력 데이터셋 열기",
          href: datasetOverviewPath(output.dataset_id),
        });
      }
    }
  }
  const id = job.result.dataset_id;
  const datasetId =
    typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)
      ? id
      : typeof job.payload?.dataset_id === "string"
        ? job.payload.dataset_id
        : null;
  if (["datasets.validate", "datasets.delivery_preflight"].includes(job.kind)) {
    if (datasetId)
      links.push({
        label: "상세 검증 결과",
        href: validationRecordPath(datasetId, job.id),
      });
  } else if (
    typeof id === "string" &&
    /^[a-f0-9-]{36}$/.test(id) &&
    !links.some((link) => link.href === datasetOverviewPath(id))
  ) {
    links.push({ label: "데이터셋 열기", href: datasetOverviewPath(id) });
  }
  if (links.length === 0) {
    const outputs = Array.isArray(job.result.outputs)
      ? job.result.outputs
      : [job.result.output];
    for (const output of outputs) {
      if (
        output &&
        typeof output === "object" &&
        typeof output.relative_path === "string"
      ) {
        const query = new URLSearchParams({ output: output.relative_path });
        links.push({
          label: `${typeof output.name === "string" ? output.name : "이전 출력"} 경로 찾기`,
          href: `/library?${query}`,
        });
      }
    }
  }
  // A segmentation batch job leads back to the batch's review (step 3).
  const batch =
    job.kind === "segmentation.batch_prepare"
      ? job.result.batch_id
      : job.kind === "segmentation.batch_export"
        ? job.payload?.batch_id
        : undefined;
  if (typeof batch === "string" && /^[a-f0-9-]{36}$/.test(batch)) {
    const source = job.payload?.dataset_id;
    links.push({
      label: "작업 묶음 검토 열기",
      href: segmentationBatchHref(
        batch,
        typeof source === "string" && /^[a-f0-9-]{36}$/.test(source)
          ? source
          : null,
      ),
    });
  }
  const repo = job.result.repo_id;
  if (
    job.kind !== "hf.delete" &&
    typeof repo === "string" &&
    /^[\w.-]+\/[\w.-]+$/.test(repo)
  ) {
    links.push({
      label: "Hugging Face 열기",
      href: `https://huggingface.co/datasets/${repo}`,
    });
  }
  return links;
}

/**
 * One line for a finished Hugging Face import: it registers its dataset in the
 * NAS list itself (no 새로 확인 needed), and when that last step did not happen
 * the files are on the NAS without a row. Older rows have no `registered`
 * field: no line.
 */
export function jobResultNote(
  job: Pick<Job, "kind" | "status" | "result">,
): string | null {
  if (job.kind !== "hf.import" || job.status !== "succeeded") return null;
  const registered = job.result?.registered;
  // A ready dataset needs no line: the card's 「데이터셋 열기」 link says it.
  if (registered === true)
    return job.result?.readiness === "ready"
      ? null
      : "NAS 목록에 등록했지만 아직 열람 가능 상태가 아닙니다. 「데이터셋 열기」에서 이유를 확인하세요.";
  if (registered !== false) return null;
  return job.result?.registration_problem === "path_in_trash"
    ? "가져온 파일은 NAS에 있지만, 같은 경로의 데이터셋이 휴지통에 있어 NAS 목록에 등록하지 않았습니다."
    : "가져온 파일은 NAS에 있지만 NAS 목록에 등록하지 못했습니다. 라이브러리에서 새로 확인을 누르면 등록됩니다.";
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}시간 ${minutes}분`;
  if (minutes) return `${minutes}분 ${rest}초`;
  return `${rest}초`;
}

/** A remaining time on one line: whole minutes from one minute on. */
export function formatRemaining(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}초`;
  const minutes = Math.round(total / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}시간 ${minutes % 60}분` : `${minutes}분`;
}

/** A started job's whole-job estimate at `now`; null without a whole-job progress. */
export function runningEstimate(
  job: Pick<Job, "started_at" | "progress">,
  now: number,
) {
  const started = job.started_at ? Date.parse(job.started_at) : NaN;
  return wholeJobEstimate(
    job.progress?.overall,
    Number.isFinite(started)
      ? Math.max(0, Math.floor((now - started) / 1000))
      : null,
  );
}

/** Whole-job percent and remaining time, extrapolated from elapsed time. */
export function wholeJobEstimate(
  overall: number | undefined,
  elapsedSeconds: number | null,
): { percent: number; remainingSeconds: number | null } | null {
  if (overall === undefined || !Number.isFinite(overall)) return null;
  const fraction = Math.min(1, Math.max(0, overall));
  const remainingSeconds =
    elapsedSeconds !== null &&
    elapsedSeconds >= 3 &&
    fraction >= 0.03 &&
    fraction < 1
      ? (elapsedSeconds * (1 - fraction)) / fraction
      : null;
  return { percent: Math.floor(fraction * 100), remainingSeconds };
}
