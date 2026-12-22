import type {
  CurationOperation,
  CurationRecipe,
  CurationSelectionMode,
  DatasetSummary,
  Job,
  TrimConfig,
  TrimPreviewEpisode,
  TrainEvalSplitConfig,
} from "./workbench-api";
import { formatBytes } from "./library-presentation";
import { episodeRangePart } from "./viewer-episodes";

export const CREATABLE_CURATION_OPERATIONS: ReadonlyArray<{
  value: Exclude<CurationOperation, "delete_flagged">;
  label: string;
  description: string;
}> = [
  {
    value: "subset",
    label: "선택본 만들기",
    description: "고른 에피소드로 새 데이터셋 하나",
  },
  {
    value: "train_eval_split",
    label: "Train / Eval",
    description: "Train과 Eval 두 데이터셋으로 나눔",
  },
];

export function curationOperationLabel(operation: CurationOperation): string {
  if (operation === "delete_flagged") return "Flag 삭제본 (기존 Recipe)";
  return (
    CREATABLE_CURATION_OPERATIONS.find((item) => item.value === operation)
      ?.label ?? operation
  );
}

/** Named by what each does to the video. */
export function trimMethodLabel(method: TrimConfig["method"]): string {
  return method === "stationary"
    ? "State 정지 판정 · 영상 그대로"
    : "움직임 판정 · 영상 다시 인코딩";
}

export function supportsStationaryTrim(
  codebaseVersion: string | null | undefined,
): boolean {
  return codebaseVersion === "v3.0";
}

export function effectiveCurationSelectionMode(recipe: {
  operation: CurationOperation;
  selection_mode: CurationSelectionMode;
  split_config?: { method: TrainEvalSplitConfig["method"] };
}): CurationSelectionMode {
  if (recipe.operation === "delete_flagged") return "unflagged";
  if (
    recipe.operation === "train_eval_split" &&
    recipe.split_config?.method === "flagged"
  )
    return "all";
  return recipe.selection_mode;
}

export function curationSelectionCount(
  mode: CurationSelectionMode,
  total: number | null | undefined,
  flagged: number | undefined,
): number | null {
  if (total === null || total === undefined) return null;
  if (mode === "all") return total;
  if (flagged === undefined) return null;
  return mode === "flagged" ? flagged : total - flagged;
}

export function validateExplicitEval(
  indices: readonly number[],
  total: number | null | undefined,
  mode: CurationSelectionMode,
  flagged: readonly number[] | undefined,
): string | null {
  if (total === null || total === undefined)
    return "원본 에피소드 수를 확인하세요.";
  if (!indices.length) return "Eval 에피소드를 하나 이상 지정하세요.";
  if (indices.some((index) => !Number.isSafeInteger(index) || index < 0))
    return "Eval 번호는 0 이상의 정수여야 합니다.";
  if (new Set(indices).size !== indices.length)
    return "Eval 번호가 중복되었습니다.";
  if (indices.some((index) => index >= total))
    return "원본 범위를 벗어난 Eval 번호가 있습니다.";
  if (mode !== "all" && flagged === undefined)
    return "검토 Flag를 불러온 뒤 선택 범위를 확인하세요.";
  const flags = new Set(flagged);
  if (
    indices.some((index) =>
      mode === "flagged"
        ? !flags.has(index)
        : mode === "unflagged" && flags.has(index),
    )
  )
    return "Eval 번호가 선택한 데이터 범위에 포함되지 않습니다. 범위나 번호를 수정하세요.";
  if (indices.length === curationSelectionCount(mode, total, flagged?.length))
    return "Train과 Eval에 각각 하나 이상의 에피소드가 필요합니다.";
  return null;
}

/** Most Eval numbers one input may expand to: a typo such as 0-99999999 is
 * refused before the browser builds the list. */
export const MAX_EXPLICIT_EVAL_EPISODES = 1_000_000;

/**
 * Eval episode numbers as typed: numbers and ranges (`100-299` or `100~299`,
 * both ends included) separated by commas, spaces or new lines, in typed
 * order. Repeats stay in the list so validateExplicitEval reports them
 * instead of dropping them.
 */
export function parseExplicitEval(value: string): {
  indices: number[];
  error: string | null;
} {
  const indices: number[] = [];
  // "100 - 299" is one range; a lone "-1" stays a part of its own.
  const parts = value
    .replace(/(\d)\s*([-~])\s*(?=\d)/g, "$1$2")
    .split(/[\s,]+/)
    .filter(Boolean);
  for (const part of parts) {
    const range = episodeRangePart(part);
    if (!range)
      return {
        indices: [],
        error: `‘${part}’은(는) 0 이상의 번호나 범위(예: 100-299)가 아닙니다.`,
      };
    const [start, end] = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end))
      return { indices: [], error: `‘${part}’은(는) 너무 큰 번호입니다.` };
    if (end < start)
      return {
        indices: [],
        error: `‘${part}’의 끝 번호가 시작 번호보다 작습니다.`,
      };
    if (indices.length + end - start + 1 > MAX_EXPLICIT_EVAL_EPISODES)
      return {
        indices: [],
        error: `Eval 번호는 한 번에 ${MAX_EXPLICIT_EVAL_EPISODES.toLocaleString()}개까지 지정할 수 있습니다.`,
      };
    for (let index = start; index <= end; index += 1) indices.push(index);
  }
  return { indices, error: null };
}

/** Numbers as parseExplicitEval reads them back, in the same order: three or
 * more consecutive numbers become one range. */
export function formatEpisodeList(indices: readonly number[]): string {
  const parts: string[] = [];
  let start = 0;
  while (start < indices.length) {
    let end = start;
    while (end + 1 < indices.length && indices[end + 1] === indices[end] + 1)
      end += 1;
    if (end - start >= 2) parts.push(`${indices[start]}-${indices[end]}`);
    else parts.push(...indices.slice(start, end + 1).map(String));
    start = end + 1;
  }
  return parts.join(", ");
}

/**
 * The run summary's size line: the source's recorded bytes in proportion to the
 * selected episodes. A v3 output that copies video files whole (no Trim or the
 * stationary Trim) can grow up to the source size per output.
 */
export function curationOutputSize(
  recipe: Pick<CurationRecipe, "operation" | "trim_config">,
  dataset: Pick<
    DatasetSummary,
    "total_bytes" | "total_episodes" | "codebase_version"
  > | null,
  selected: number | null,
): string {
  const totalBytes = dataset?.total_bytes;
  const total = dataset?.total_episodes;
  if (
    totalBytes === null ||
    totalBytes === undefined ||
    !Number.isFinite(totalBytes)
  )
    return "원본 용량 기록 없음 · 스캔에서 용량을 기록한 뒤 표시";
  if (selected === null || !total) return "선택 수 확인 중";
  const share = (totalBytes * Math.min(selected, total)) / total;
  const wholeFiles =
    dataset?.codebase_version === "v3.0" &&
    (!recipe.trim_config.enabled || recipe.trim_config.method === "stationary");
  return [
    `${recipe.operation === "train_eval_split" ? "Train·Eval 합계 " : ""}약 ${formatBytes(share)}`,
    `원본 ${formatBytes(totalBytes)} × 선택 ${selected}/${total} 에피소드 비율로 추정`,
    wholeFiles
      ? `v3 영상은 선택 에피소드가 든 파일을 통째로 복사하므로 출력마다 최대 ${formatBytes(totalBytes)}`
      : recipe.trim_config.enabled
        ? "Trim으로 잘린 만큼 줄어듦"
        : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** An earlier curation run: seconds from its start to its end, and episodes. */
export type CurationRunPace = {
  readonly seconds: number;
  readonly episodes: number;
};

/**
 * Earlier curation runs that tell how long a run takes: succeeded runs that
 * wrote their outputs (one that reused an identical earlier result took no
 * time), from start to finish (queue wait left out), with the episodes of all
 * their outputs (Train and Eval together).
 */
export function curationRunPaces(
  jobs: readonly Pick<
    Job,
    "kind" | "status" | "started_at" | "finished_at" | "result"
  >[],
): CurationRunPace[] {
  const paces: CurationRunPace[] = [];
  for (const job of jobs) {
    if (job.kind !== "curation.materialize" || job.status !== "succeeded")
      continue;
    const result = job.result;
    if (!result || result.reused === true || !Array.isArray(result.outputs))
      continue;
    let episodes = 0;
    for (const output of result.outputs as unknown[]) {
      const count = (output as { episodes?: unknown } | null)?.episodes;
      if (typeof count === "number" && Number.isFinite(count))
        episodes += count;
    }
    const seconds =
      (Date.parse(job.finished_at ?? "") - Date.parse(job.started_at ?? "")) /
      1000;
    if (episodes > 0 && Number.isFinite(seconds) && seconds > 0)
      paces.push({ seconds, episodes });
  }
  return paces;
}

/** Minutes for an estimate (seconds would claim a precision it lacks). */
function roughDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return "1분 미만";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${minutes}분`;
  return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

/**
 * The run summary's time line, before the run: the earlier run of this
 * dataset whose episode count is closest to this selection, scaled to it
 * (scaling a much smaller run would multiply its fixed costs too).
 * `paces` is null while loading and "failed" when the runs could not be read.
 */
export function curationTimeEstimate(
  paces: readonly CurationRunPace[] | "failed" | null,
  selected: number | null,
): string {
  const atRun = "실행 후 작업 도크의 남은 시간으로 확인";
  if (paces === "failed")
    return `지난 실행 기록을 읽지 못해 추정하지 않음 · ${atRun}`;
  if (paces === null) return "지난 실행 기록 확인 중";
  if (!paces.length)
    return `이 데이터셋의 완료된 실행 기록이 없어 추정하지 않음 · ${atRun}`;
  if (selected === null) return "선택 수 확인 중";
  if (selected <= 0) return "선택한 에피소드 없음";
  const nearest = paces.reduce((best, pace) =>
    Math.abs(Math.log(pace.episodes / selected)) <
    Math.abs(Math.log(best.episodes / selected))
      ? pace
      : best,
  );
  return [
    `약 ${roughDuration((nearest.seconds * selected) / nearest.episodes)}`,
    `에피소드 수가 가장 비슷한 이 데이터셋의 지난 실행(${nearest.episodes.toLocaleString()}개 · ${roughDuration(nearest.seconds)}) 기준`,
    "대기 시간 제외 · Trim·Relative·출력 형식이 다르면 크게 달라짐",
  ].join(" · ");
}

export function curationOutputName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Episodes a selection rule picks; episode indices run 0..total-1. */
export function curationSelectedEpisodes(
  mode: CurationSelectionMode,
  total: number,
  flagged: readonly number[],
): number[] {
  const all = Array.from({ length: Math.max(0, total) }, (_, index) => index);
  if (mode === "all") return all;
  const marked = new Set(flagged);
  return all.filter((index) => marked.has(index) === (mode === "flagged"));
}

/** At most `count` of `episodes`, spread evenly from the first to the last. */
export function evenlySpacedEpisodes(
  episodes: readonly number[],
  count: number,
): number[] {
  if (episodes.length <= count) return [...episodes];
  if (count < 2) return episodes.slice(0, Math.max(0, count));
  const picked = new Set<number>();
  for (let step = 0; step < count; step += 1) {
    picked.add(
      episodes[Math.round((step * (episodes.length - 1)) / (count - 1))],
    );
  }
  return [...picked];
}

/**
 * Scratch bytes exact Relative statistics need: every action dimension of
 * every valid chunk as float64 (backend relative.actions.scratch_bytes).
 */
export function relativeScratchBytes(
  actionWidth: number,
  lengths: Iterable<number>,
  chunkSize: number,
): number {
  let chunks = 0;
  for (const length of lengths) {
    if (length >= chunkSize) chunks += length - chunkSize + 1;
  }
  return actionWidth * chunks * chunkSize * 8;
}

/** A joint tolerance in rad with its value in degrees. */
export function radiansWithDegrees(radians: number): string {
  if (!Number.isFinite(radians)) return "—";
  const degrees = (radians * 180) / Math.PI;
  return `${radians} rad ≈ ${degrees.toPrecision(2)}°`;
}

export type TrimPreviewRow = {
  episode: number;
  length: number | null;
  range: string;
  kept: number | null;
  removedStart: number | null;
  removedEnd: number | null;
  verdict: string;
  failed: boolean;
};

const TRIM_VERDICTS: Record<string, string> = {
  stationary: "정지 구간 판정",
  motion: "움직임 판정",
  no_sustained_motion: "지속 움직임 없음 · 자르지 않음",
  manual: "수동 범위",
  disabled: "Trim 끔",
};

/** One preview episode as the table shows it. */
export function trimPreviewRow(episode: TrimPreviewEpisode): TrimPreviewRow {
  const base = { episode: episode.episode_index, length: episode.length };
  if (
    episode.error ||
    episode.start_frame === null ||
    episode.end_frame === null ||
    episode.length === null
  ) {
    return {
      ...base,
      range: "—",
      kept: null,
      removedStart: null,
      removedEnd: null,
      verdict: `판정 실패 · ${episode.error ?? "결과 없음"}`,
      failed: true,
    };
  }
  return {
    ...base,
    range: `${episode.start_frame}–${episode.end_frame - 1}`,
    kept: episode.end_frame - episode.start_frame,
    removedStart: episode.start_frame,
    removedEnd: episode.length - episode.end_frame,
    verdict: TRIM_VERDICTS[episode.method ?? ""] ?? episode.method ?? "—",
    failed: false,
  };
}

/**
 * Whether a refused run offers 「다시 불러오기」 in its card: a refusal that
 * reading the list and the source again can change (a recipe or dataset gone
 * or changed, a full queue, no answer). An input the server rejected (422,
 * such as the output name's rule) is fixed in the card instead, and a reload
 * would clear its guidance.
 */
export function runRefusalOffersReload(error: unknown): boolean {
  return !(
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 422
  );
}
