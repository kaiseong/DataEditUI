import type {
  SegmentationBatch,
  SegmentationBatchItem,
  SegmentationBatchRow,
  SegmentationPreviewResult,
  SegmentationSourceChange,
  SegmentationWorkspaceImpact,
} from "./segmentation-api";
import {
  batchItemAttention,
  batchItemCount,
  cameraLabel,
} from "./segmentation-draft";
import { publicJobError } from "./workbench-api";

/** Videos (episode x camera) in one batch; a larger selection becomes a group. */
export const MAX_BATCH_ITEMS = 256;
/** Batches one prepared selection may be split into (server rule). */
export const MAX_GROUP_BATCHES = 64;

/** Whole episodes per batch when a selection is split into a group. */
export function episodesPerBatch(cameras: number): number {
  return Math.max(1, Math.floor(MAX_BATCH_ITEMS / Math.max(1, cameras)));
}

/** How a selection is created: one batch, or a group of whole-episode batches. */
export function batchPlan(
  episodes: number,
  cameras: number,
): { items: number; batches: number; perBatch: number; tooLarge: boolean } {
  const items = episodes * cameras;
  const perBatch = episodesPerBatch(cameras);
  const batches = !items
    ? 0
    : items <= MAX_BATCH_ITEMS
      ? 1
      : Math.ceil(episodes / perBatch);
  return { items, batches, perBatch, tooLarge: batches > MAX_GROUP_BATCHES };
}

const RERUNNABLE = new Set(["failed", "cancelled", "interrupted"]);
const OPENABLE = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

/** The item has a preview result or a stopped run to open in the editor. */
export function batchItemOpenable(item: SegmentationBatchItem): boolean {
  return OPENABLE.has(item.job_status);
}

/**
 * The same settings can run again: failed, stopped or interrupted. A guidance
 * error fails the same way again, so that item is opened and corrected instead.
 */
export function batchItemRerunnable(item: SegmentationBatchItem): boolean {
  return (
    RERUNNABLE.has(item.job_status) &&
    item.error_code !== "segmentation_guidance"
  );
}

/** Not handed to a worker queue yet: "대기열 등록 재시도" sends it. */
export function batchItemNeedsDispatch(item: SegmentationBatchItem): boolean {
  return (
    item.job_status === "pending" ||
    (item.job_status === "queued" && item.error_code === "queue_unavailable")
  );
}

/**
 * The row reads 「검토 대기」: a finished, unapproved preview that can be
 * approved as it is. Missing-object ranges do not change that; the
 * 「검토 대기」 filter and the row's words both use this one condition.
 */
export function batchItemAwaitingReview(
  item: SegmentationBatchItem,
  dirty = false,
): boolean {
  return (
    !dirty &&
    item.review_status !== "approved" &&
    item.job_status === "succeeded" &&
    !item.result?.review_blocked &&
    !item.result?.selection_required
  );
}

/**
 * Waiting for review with nothing to rework (no missing object, failure or
 * edit): the rows 「신호 없는 검토 대기 일괄 승인」 may look at.
 */
export function batchItemCleanWaiting(
  item: SegmentationBatchItem,
  dirty = false,
): boolean {
  return (
    item.job_status === "succeeded" &&
    item.review_status !== "approved" &&
    batchItemAttention(item, dirty) === null
  );
}

/** Status words of a review row. */
export function batchItemStatus(
  item: SegmentationBatchItem,
  dirty = false,
): string {
  if (dirty) return "수정됨 · 재생성 필요";
  if (item.review_status === "approved") return "승인됨";
  switch (item.job_status) {
    case "succeeded":
      return batchItemAwaitingReview(item)
        ? "검토 대기"
        : item.result?.review_blocked
          ? "보존 영역 없음 · 보정 필요"
          : "후보 선택 필요";
    case "failed":
      return "실패 · 확인 필요";
    case "cancelled":
      return "중지됨";
    case "interrupted":
      return "중단됨 · 확인 필요";
    case "queued":
      if (batchItemNeedsDispatch(item)) return "대기열 미등록";
      // "io" and "io-rerender" (a re-render from saved masks) are io workers.
      return item.queue_name?.startsWith("io") ? "작업 대기" : "GPU 대기";
    case "running": {
      const overall = item.progress?.overall;
      return typeof overall === "number" && Number.isFinite(overall)
        ? `마스크 생성 중 · ${Math.floor(Math.min(1, Math.max(0, overall)) * 100)}%`
        : "마스크 생성 중";
    }
    case "pending":
      return item.dispatch_error ? "대기열 등록 실패" : "등록 대기";
    default:
      return "상태 확인 필요";
  }
}

/** Colour family of a review row's status words (always shown with them). */
export type BatchItemTone = "ok" | "warn" | "danger" | "active" | "neutral";

/** The tone that matches batchItemStatus's words for the same item. */
export function batchItemTone(
  item: SegmentationBatchItem,
  dirty = false,
): BatchItemTone {
  if (dirty) return "warn";
  if (item.review_status === "approved") return "ok";
  switch (item.job_status) {
    case "succeeded":
      return item.result?.review_blocked || item.result?.selection_required
        ? "warn"
        : "neutral";
    case "failed":
    case "interrupted":
      return "danger";
    case "cancelled":
      return "neutral";
    case "queued":
      return batchItemNeedsDispatch(item) ? "warn" : "neutral";
    case "running":
      return "active";
    case "pending":
      return item.dispatch_error ? "danger" : "neutral";
    default:
      return "warn";
  }
}

/** Why an item failed or did not start, as a cause and what to do. */
export function batchItemError(item: SegmentationBatchItem): string | null {
  const code = item.error_code ?? null;
  switch (item.job_status) {
    case "failed":
    case "interrupted":
      if (code === "segmentation_guidance")
        return `객체 지정 보정 필요 · ${item.error_message || "열어서 객체 지정을 고치세요."}`;
      if (code === "finalization_outcome_uncertain")
        return "결과를 저장하던 중 작업자가 멈췄습니다. 다시 실행하면 새 미리보기를 만듭니다.";
      // With the state: a lost worker on a failed item is not being retried.
      return publicJobError(code, item.error_message, item.job_status);
    case "queued":
      if (code === "queue_unavailable")
        return "작업 대기열에 보내지 못했습니다. '대기열 등록 재시도'로 다시 보내세요.";
      return code
        ? publicJobError(code, item.error_message, item.job_status)
        : null;
    case "pending":
      // The batch's own (Korean) registration message.
      return item.dispatch_error ?? null;
    default:
      return null;
  }
}

export type BatchItemFilter =
  | "all"
  | "review"
  | "attention"
  | "approved"
  | "working"
  | "stopped";

export const BATCH_ITEM_FILTERS: ReadonlyArray<[BatchItemFilter, string]> = [
  ["all", "전체"],
  ["review", "검토 대기"],
  ["attention", "다시 작업할 항목"],
  ["approved", "승인됨"],
  ["working", "생성 중·대기"],
  ["stopped", "중지됨"],
];

export function batchItemMatches(
  item: SegmentationBatchItem,
  dirty: boolean,
  filter: BatchItemFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "attention":
      // An approval stands until the item is edited again.
      return (
        batchItemAttention(item, dirty) !== null &&
        (dirty || item.review_status !== "approved")
      );
    case "review":
      return batchItemAwaitingReview(item, dirty);
    case "approved":
      return !dirty && item.review_status === "approved";
    case "working":
      return ["pending", "queued", "running"].includes(item.job_status);
    case "stopped":
      return item.job_status === "cancelled";
  }
}

/**
 * Approved without opening it: a finished, unapproved preview with no quality
 * signal, warning, missing object or candidate choice. Needs the full result
 * (summary polls carry no signals, so those count as unknown, not as none).
 */
export function batchItemBulkApprovable(
  item: SegmentationBatchItem,
  dirty: boolean,
): boolean {
  const result = item.result;
  return (
    !dirty &&
    item.job_status === "succeeded" &&
    item.review_status !== "approved" &&
    !item.dispatch_error &&
    !!result?.recipe_hash &&
    Array.isArray(result.review_signals) &&
    result.review_signals.length === 0 &&
    !result.warnings?.length &&
    batchItemAttention(item) === null
  );
}

/** Short names of the automatic review signals, for the review list. */
export const REVIEW_SIGNAL_LABELS: Readonly<Record<string, string>> = {
  empty_mask: "남길 영역 없음",
  full_frame_mask: "화면 전체 선택",
  abrupt_area_change: "면적 급변",
  reentry: "재등장",
  auto_selected: "자동 선택",
  object_gap: "객체 누락 구간",
  candidate_fallback: "후보 재탐색",
  chosen_missing_at_prompt: "고른 후보 누락",
  object_not_found: "객체 못 찾음",
  anchor_mismatch: "확정 마스크 차이",
  robot_unsupported: "로봇 지지 부족",
  keep_low_confidence: "YOLO 신뢰도 낮음",
  keep_mask_jump: "YOLO 마스크 급변",
};

/**
 * What each signal name means, in one line: the list chips' titles, the
 * (i) beside 「자동 신호」 and the editor's 「직접 확인할 프레임」 box.
 */
export const REVIEW_SIGNAL_MEANINGS: Readonly<Record<string, string>> = {
  empty_mask:
    "남길 영역이 하나도 없는 프레임(제거할 객체만 지정했으면 제거할 영역이 없는 프레임)",
  full_frame_mask:
    "화면 전체가 남길 영역이 된 프레임(제거할 객체만 지정했으면 화면 전체가 제거할 영역)",
  abrupt_area_change: "앞 프레임보다 남길 영역이 절반 넘게 달라진 프레임",
  reentry: "사라졌다 다시 잡히거나 늦게 나타난 객체",
  auto_selected: "후보 중 자동으로 고른 객체",
  object_gap: "객체를 찾지 못한 프레임 구간",
  candidate_fallback:
    "고른 후보(또는 확정 마스크·고정 영역)를 이 영상에서 Instruction으로 다시 찾지 못해 그 모양·영역에서 추적만 한 객체. 화면에서 사라졌다 나타나도 Instruction으로 다시 찾지 않음",
  chosen_missing_at_prompt:
    "샘플에서 고른 후보 자리의 절반 이상이 지시 프레임 결과에 없는 객체. 고른 다른 후보가 그 자리를 덮고 있으면 생기지 않음",
  object_not_found: "어느 프레임에서도 찾지 못한 객체",
  anchor_mismatch:
    "확정 마스크를 둔 프레임에서 SAM 추적이 그 마스크와 크게 다른 곳(IoU 0.8 미만). 그 프레임은 확정 마스크로 바뀌고 앞뒤 프레임은 SAM 추적 그대로",
  robot_unsupported: "그려 넣은 반대쪽 팔을 영상에서 거의 확인하지 못한 구간",
  keep_low_confidence: "YOLO 신뢰도가 낮은(0.5 미만) 구간",
  keep_mask_jump: "앞 프레임과 남길 영역이 크게 달라진 구간(YOLO)",
};

/** The editor box's order of signal kinds; unknown reasons follow. */
export const REVIEW_SIGNAL_ORDER: readonly string[] = [
  "object_not_found",
  "candidate_fallback",
  "chosen_missing_at_prompt",
  "anchor_mismatch",
  "reentry",
  "auto_selected",
  "object_gap",
  "robot_unsupported",
  "keep_low_confidence",
  "keep_mask_jump",
  "empty_mask",
  "full_frame_mask",
  "abrupt_area_change",
];

type ReviewSignal = NonNullable<
  SegmentationPreviewResult["review_signals"]
>[number];

export type ReviewSignalGroup = {
  reason: string;
  /** The list chip's name, or the reason itself when it has none. */
  label: string;
  meaning: string | null;
  entries: Array<{ key: string; signal: ReviewSignal }>;
};

/** A signal's object: its own, or the one its candidate ("2-9") belongs to. */
function signalObject(signal: ReviewSignal): number {
  if (typeof signal.object_id === "number") return signal.object_id;
  const parts = /^(\d+)-/.exec(signal.candidate_id ?? "");
  return parts ? Number(parts[1]) : 0;
}

/**
 * The editor's signals by kind (REVIEW_SIGNAL_ORDER, then unknown reasons by
 * name), each kind by frame, then by object. Keys are unique.
 */
export function reviewSignalGroups(
  signals: readonly ReviewSignal[],
): ReviewSignalGroup[] {
  const byReason = new Map<
    string,
    Array<{ index: number; signal: ReviewSignal }>
  >();
  signals.forEach((signal, index) => {
    const list = byReason.get(signal.reason) ?? [];
    list.push({ index, signal });
    byReason.set(signal.reason, list);
  });
  const rank = (reason: string) => {
    const at = REVIEW_SIGNAL_ORDER.indexOf(reason);
    return at === -1 ? REVIEW_SIGNAL_ORDER.length : at;
  };
  return [...byReason.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((reason) => ({
      reason,
      label: REVIEW_SIGNAL_LABELS[reason] ?? reason,
      meaning: REVIEW_SIGNAL_MEANINGS[reason] ?? null,
      entries: (byReason.get(reason) ?? [])
        .sort(
          (a, b) =>
            a.signal.frame_index - b.signal.frame_index ||
            signalObject(a.signal) - signalObject(b.signal) ||
            a.index - b.index,
        )
        .map(({ index, signal }) => ({ key: `${reason}:${index}`, signal })),
    }));
}

/**
 * The item's review signals per reason: from the full result, or from a
 * summary poll's counts. Null while unknown (no finished preview, or a result
 * loaded before the server sent counts).
 */
export function batchItemSignals(
  item: SegmentationBatchItem,
): Record<string, number> | null {
  const result = item.result;
  if (item.job_status !== "succeeded" || !result) return null;
  if (Array.isArray(result.review_signals)) {
    const counts: Record<string, number> = {};
    for (const signal of result.review_signals)
      counts[signal.reason] = (counts[signal.reason] ?? 0) + 1;
    return counts;
  }
  return result.review_signal_counts
    ? { ...result.review_signal_counts }
    : null;
}

/** "자동 선택 2", "면적 급변 5": most frequent first. */
export function batchItemSignalBadges(
  item: SegmentationBatchItem,
): Array<{ key: string; label: string; count: number }> {
  const counts = batchItemSignals(item);
  if (!counts) return [];
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => ({
      key: reason,
      label: REVIEW_SIGNAL_LABELS[reason] ?? "자동 신호",
      count,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export type BatchSignalFilter = "all" | "signals" | "clean";

export const BATCH_SIGNAL_FILTERS: ReadonlyArray<[BatchSignalFilter, string]> =
  [
    ["all", "전체"],
    ["signals", "신호 있음"],
    ["clean", "신호 없음"],
  ];

/** Rows of an edited item or without a known result match only "전체". */
export function batchItemSignalMatches(
  item: SegmentationBatchItem,
  dirty: boolean,
  filter: BatchSignalFilter,
): boolean {
  if (filter === "all") return true;
  const counts = dirty ? null : batchItemSignals(item);
  if (!counts) return false;
  const any = Object.values(counts).some((count) => count > 0);
  return filter === "signals" ? any : !any;
}

export type BatchItemOrder = "batch" | "suspicious";

/**
 * "의심 항목 먼저": rows that need work, then rows with signals (more
 * first); approved rows last. Ties keep the batch order.
 */
export function orderBatchItems<T extends SegmentationBatchItem>(
  items: readonly T[],
  order: BatchItemOrder,
  isDirty: (item: T) => boolean,
): T[] {
  if (order === "batch") return [...items];
  const rank = (item: T): [number, number] => {
    const dirty = isDirty(item);
    if (!dirty && item.review_status === "approved") return [0, 0];
    if (batchItemAttention(item, dirty) !== null) return [3, 0];
    const counts = batchItemSignals(item);
    if (!counts) return [1, 0];
    const count = Object.values(counts).reduce((a, b) => a + b, 0);
    return [count > 0 ? 1.5 : 1, count];
  };
  return items
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort(
      (a, b) =>
        b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || a.index - b.index,
    )
    .map((entry) => entry.item);
}

/** The next (step 1) or previous (step -1) item after `currentId` that `accept`s. */
export function adjacentItem<T extends { id: string }>(
  items: readonly T[],
  currentId: string | undefined,
  step: 1 | -1,
  accept: (item: T) => boolean = () => true,
): T | null {
  const at = items.findIndex((item) => item.id === currentId);
  const start = at === -1 ? (step === 1 ? 0 : items.length - 1) : at + step;
  for (let index = start; index >= 0 && index < items.length; index += step)
    if (accept(items[index])) return items[index];
  return null;
}

/**
 * adjacentItem along `order` (every row of the batch) among the rows `shown`
 * now: an open row that left the shown rows (approved under "검토 대기")
 * keeps its place in `order`, so the next row is the one after it there.
 */
export function adjacentShownItem<T extends { id: string }>(
  order: readonly T[],
  shown: readonly T[],
  currentId: string | undefined,
  step: 1 | -1,
  accept: (item: T) => boolean = () => true,
): T | null {
  const visible = new Set(shown.map((item) => item.id));
  return adjacentItem(
    order,
    currentId,
    step,
    (item) => visible.has(item.id) && accept(item),
  );
}

type ShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "repeat"
> & { target: EventTarget | null };

const NON_TEXT_INPUTS = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "file",
  "color",
]);

/** Keys typed into a field or a list belong to it, not to a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as {
    tagName?: string;
    type?: string;
    isContentEditable?: boolean;
  } | null;
  if (!element?.tagName) return false;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA" || element.tagName === "SELECT")
    return true;
  return (
    element.tagName === "INPUT" &&
    !NON_TEXT_INPUTS.has((element.type ?? "text").toLowerCase())
  );
}

/**
 * Batch review keys: `[` / `]` open the previous / next row, `A` approves the
 * open preview. Physical keys are checked first so they also work while a
 * Korean IME is active.
 */
export function reviewShortcut(
  event: ShortcutEvent,
): "previous" | "next" | "approve" | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat)
    return null;
  if (isTypingTarget(event.target)) return null;
  if (event.code === "BracketLeft" || event.key === "[") return "previous";
  if (event.code === "BracketRight" || event.key === "]") return "next";
  if (event.code === "KeyA" || event.key === "a" || event.key === "A")
    return "approve";
  return null;
}

/**
 * Whether the review editor is on screen: a review key acts only on what the
 * person can see. A sliver at the window's edge does not count; at least a
 * quarter of the window's height (or the whole element, when it is shorter)
 * must be inside the window.
 */
export function rectOnScreen(
  rect: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  },
  viewport: { width: number; height: number },
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (rect.right <= 0 || rect.left >= viewport.width) return false;
  const visible =
    Math.min(rect.bottom, viewport.height) - Math.max(rect.top, 0);
  return visible > 0 && visible >= Math.min(rect.height, viewport.height / 4);
}

/** "0-84, 120" → sorted episodes, or the first problem in words. */
export function parseEpisodeRanges(
  text: string,
  available: readonly number[],
): { episodes: number[]; error: string | null } {
  const known = new Set(available);
  const last = available.length ? Math.max(...available) : -1;
  const picked = new Set<number>();
  const tokens = text
    .replace(/\s*[-~]\s*/g, "-")
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (!tokens.length)
    return { episodes: [], error: "에피소드 번호나 범위를 입력하세요." };
  const missing: number[] = [];
  for (const token of tokens) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!range)
      return {
        episodes: [],
        error: `'${token}'은(는) 번호나 범위(예: 0-84)가 아닙니다.`,
      };
    const start = Number(range[1]);
    const end = range[2] === undefined ? start : Number(range[2]);
    if (end < start)
      return {
        episodes: [],
        error: `범위 ${token}의 끝이 시작보다 작습니다.`,
      };
    if (start > last) {
      missing.push(start);
      continue;
    }
    for (let episode = start; episode <= Math.min(end, last); episode += 1)
      if (known.has(episode)) picked.add(episode);
      else missing.push(episode);
    // Past the last episode: name the first one missing, never walk the rest.
    if (end > last) missing.push(last + 1);
  }
  if (missing.length)
    return {
      episodes: [],
      error: `데이터셋에 없는 에피소드입니다: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` 외 ${missing.length - 5}개` : ""}`,
    };
  return { episodes: [...picked].sort((a, b) => a - b), error: null };
}

/**
 * Episodes already in one of the profile's batches for every given camera
 * ("all") or for only some of them ("some"). Without cameras, any camera.
 */
export function episodeCoverage(
  coverage: Readonly<Record<string, readonly number[]>>,
  cameras: readonly string[],
): Map<number, "all" | "some"> {
  const keys = cameras.length ? cameras : Object.keys(coverage);
  const counts = new Map<number, number>();
  for (const key of keys)
    for (const episode of new Set(coverage[key] ?? []))
      counts.set(episode, (counts.get(episode) ?? 0) + 1);
  const marks = new Map<number, "all" | "some">();
  for (const [episode, count] of counts)
    marks.set(
      episode,
      count >= keys.length || !cameras.length ? "all" : "some",
    );
  return marks;
}

/** The first `count` episodes in order that no batch holds for every camera yet. */
export function nextUncoveredEpisodes(
  all: readonly number[],
  marks: ReadonlyMap<number, "all" | "some">,
  count: number,
): number[] {
  return all.filter((episode) => marks.get(episode) !== "all").slice(0, count);
}

/** `count` episodes drawn at random, in order. */
export function randomEpisodes(
  all: readonly number[],
  count: number,
  random: () => number = Math.random,
): number[] {
  const pool = [...all];
  const size = Math.max(0, Math.min(Math.floor(count), pool.length));
  for (let index = 0; index < size; index += 1) {
    const other = index + Math.floor(random() * (pool.length - index));
    [pool[index], pool[other]] = [pool[other], pool[index]];
  }
  return pool.slice(0, size).sort((a, b) => a - b);
}

/** "Ep 0–84" for an episode range. */
export function episodeRangeText(
  min: number | null | undefined,
  max: number | null | undefined,
): string | null {
  if (min === null || min === undefined || max === null || max === undefined)
    return null;
  return min === max ? `Ep ${min}` : `Ep ${min}–${max}`;
}

/** The batch list label after its creation time: template, range, counts, group. */
export function batchRowSummary(row: SegmentationBatchRow): string {
  const episodes = row.items?.map((item) => item.episode_index) ?? [];
  const min =
    row.episode_min ?? (episodes.length ? Math.min(...episodes) : null);
  const max =
    row.episode_max ?? (episodes.length ? Math.max(...episodes) : null);
  const approved = batchRowApproved(row);
  const count = batchItemCount(row);
  const parts = [
    row.template_name,
    episodeRangeText(min, max),
    approved === undefined ? `영상 ${count}개` : `승인 ${approved}/${count}`,
    // The batch's place in its group, not a group number.
    row.group_id && (row.group_size ?? 0) > 1
      ? `그룹 내 묶음 ${(row.group_index ?? 0) + 1}/${row.group_size}`
      : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

/**
 * The batch list row of a batch loaded whole (opened from a link, just made):
 * the fields of the server's compact rows, so it reads like the others.
 */
export function batchListRow(batch: SegmentationBatch): SegmentationBatchRow {
  let min: number | null = null;
  let max: number | null = null;
  const episodes = new Set<number>();
  const statusCounts: Record<string, number> = {};
  for (const item of batch.items) {
    min = min === null ? item.episode_index : Math.min(min, item.episode_index);
    max = max === null ? item.episode_index : Math.max(max, item.episode_index);
    episodes.add(item.episode_index);
    statusCounts[item.job_status] = (statusCounts[item.job_status] ?? 0) + 1;
  }
  return {
    id: batch.id,
    dataset_id: batch.dataset_id,
    fingerprint: batch.fingerprint,
    template_id: batch.template_id,
    created_at: batch.created_at,
    stopped_at: batch.stopped_at ?? null,
    item_count: batch.items.length,
    approved_count: batch.items.filter(
      (item) => item.review_status === "approved",
    ).length,
    status_counts: statusCounts,
    group_id: batch.group_id ?? null,
    group_index: batch.group_index ?? null,
    group_size: batch.group_id ? (batch.group?.batches.length ?? null) : null,
    template_name: batch.template_snapshot?.name ?? null,
    video_keys: batch.video_keys ?? [
      ...new Set(batch.items.map((item) => item.video_key)),
    ],
    episode_min: min,
    episode_max: max,
    episode_count: episodes.size,
  };
}

function batchRowApproved(row: SegmentationBatchRow): number | undefined {
  return (
    row.approved_count ??
    row.items?.filter((item) => item.review_status === "approved").length
  );
}

/**
 * A server time (UTC) in the viewer's time zone: "26. 11. 12. 오후 2:31".
 * `timeZone` is for tests; the screen uses the browser's.
 */
export function localTimeText(
  iso: string | null | undefined,
  timeZone?: string,
): string | null {
  if (!iso) return null;
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return null;
  return time.toLocaleString("ko-KR", {
    dateStyle: "short",
    timeStyle: "short",
    ...(timeZone ? { timeZone } : {}),
  });
}

/** A batch list option: local creation time, then the row summary. */
export function batchOptionLabel(
  row: SegmentationBatchRow,
  timeZone?: string,
): string {
  return `${localTimeText(row.created_at, timeZone) ?? row.id.slice(0, 8)} · ${batchRowSummary(row)}`;
}

/**
 * The batch to open when the screen opens without one: the newest batch with
 * unapproved videos (rows come newest first), or the first unfinished batch
 * of its group. Null when every batch is approved.
 */
export function newestUnfinishedBatch<T extends SegmentationBatchRow>(
  rows: readonly T[],
): T | null {
  const unfinished = rows.filter((row) => {
    const approved = batchRowApproved(row);
    return approved === undefined || approved < batchItemCount(row);
  });
  const newest = unfinished[0];
  if (!newest?.group_id) return newest ?? null;
  return unfinished
    .filter((row) => row.group_id === newest.group_id)
    .reduce((first, row) =>
      (row.group_index ?? 0) < (first.group_index ?? 0) ? row : first,
    );
}

/**
 * Why "생성" is off, for the reasons the screen does not already explain
 * (cameras missing from the template and an oversized selection have their
 * own warnings). Null when nothing else blocks it.
 */
export function batchStartBlocker(state: {
  busy: boolean;
  preparing: boolean;
  modelConfigured: boolean;
  manualOnly: boolean;
  modelMessage?: string;
  templateId: string;
  episodes: number;
  cameras: number;
  legacySetupUnconfirmed: boolean;
}): string | null {
  if (!state.templateId)
    return "1단계에서 템플릿을 저장하거나 목록에서 고르세요.";
  if (!state.episodes) return "에피소드를 하나 이상 고르세요.";
  if (!state.cameras) return "카메라를 하나 이상 고르세요.";
  if (state.legacySetupUnconfirmed)
    return "이전 방식으로 저장된 템플릿이라 고정 카메라의 점·박스 좌표를 모든 에피소드에 그대로 씁니다. '같은 설치·화각' 확인을 체크하거나, 1단계에서 템플릿을 다시 저장하세요(다시 저장하면 체크하지 않을 때 텍스트로 재탐지합니다).";
  if (!state.modelConfigured && !state.manualOnly)
    return `${state.modelMessage || "SAM 가중치나 GPU 작업자가 준비되지 않았습니다."} 지금은 수동 보호 영역만 있는 고정 카메라 템플릿만 처리할 수 있습니다.`;
  if (state.preparing) return "작업 묶음을 준비하는 중입니다.";
  if (state.busy)
    return "다른 요청을 처리하는 중입니다. 끝나면 누를 수 있습니다.";
  return null;
}

/** What the batch's previews came to: counts by outcome, then what still needs work. */
export function batchOutcomeText(
  items: readonly SegmentationBatchItem[],
  isDirty: (item: SegmentationBatchItem) => boolean,
): string {
  const count = (accept: (item: SegmentationBatchItem) => boolean) =>
    items.filter(accept).length;
  const succeeded = items.filter((item) => item.job_status === "succeeded");
  const outcome: Array<[string, number]> = [
    ["성공", succeeded.length],
    [
      "실패",
      count(
        (item) =>
          item.job_status === "failed" || item.job_status === "interrupted",
      ),
    ],
    ["중지", count((item) => item.job_status === "cancelled")],
    [
      "진행·대기",
      count((item) =>
        ["pending", "queued", "running"].includes(item.job_status),
      ),
    ],
  ];
  const finished = succeeded.filter((item) => !isDirty(item));
  const work: Array<[string, number]> = [
    [
      "후보 선택 필요",
      finished.filter((item) => item.result?.selection_required).length,
    ],
    [
      "보존 영역 없음",
      finished.filter((item) => item.result?.review_blocked).length,
    ],
    [
      // An approved video was looked at already, as the 상태 filter says.
      "객체 누락",
      finished.filter(
        (item) =>
          item.review_status !== "approved" &&
          (item.result?.object_coverage ?? []).some(
            (entry) => entry.missing_ranges.length > 0,
          ),
      ).length,
    ],
    ["수정됨", succeeded.length - finished.length],
  ];
  const text = (parts: Array<[string, number]>) =>
    parts
      .filter(([, value]) => value > 0)
      .map(([label, value]) => `${label} ${value}`)
      .join(" · ");
  const needs = text(work);
  return [text(outcome) || "영상 없음", needs && `확인 필요: ${needs}`]
    .filter(Boolean)
    .join(" — ");
}

/** Episodes of a batch whose every camera item is approved. */
export function approvedEpisodeCount(
  items: readonly SegmentationBatchItem[],
): number {
  const episodes = new Map<number, boolean>();
  for (const item of items)
    episodes.set(
      item.episode_index,
      (episodes.get(item.episode_index) ?? true) &&
        item.review_status === "approved",
    );
  return [...episodes.values()].filter(Boolean).length;
}

/** "작업 묶음 2개의 영상 승인 3건, 미리보기 승인 1건" — what a save revokes. */
export function workspaceImpactText(
  impact: SegmentationWorkspaceImpact,
): string | null {
  const parts: string[] = [];
  if (impact.approved_items)
    parts.push(
      `작업 묶음 ${impact.batches}개의 영상 승인 ${impact.approved_items}건`,
    );
  if (impact.approved_previews)
    parts.push(`미리보기 승인 ${impact.approved_previews}건`);
  return parts.length ? parts.join(", ") : null;
}

/**
 * "실패한 영상 9개와 중단된 영상 3개" — the videos a rerun sends again, by
 * how they ended (failed, interrupted by a lost worker, stopped by a person).
 */
export function rerunItemsText(
  items: readonly Pick<SegmentationBatchItem, "job_status">[],
): string {
  const count = (status: string) =>
    items.filter((item) => item.job_status === status).length;
  const parts = [
    ["실패한", count("failed")],
    ["중단된", count("interrupted")],
    ["중지된", count("cancelled")],
  ]
    .filter(([, value]) => value)
    .map(([word, value]) => `${word} 영상 ${value}개`);
  const other =
    items.length - count("failed") - count("interrupted") - count("cancelled");
  if (other) parts.push(`영상 ${other}개`);
  if (parts.length < 2) return parts[0] ?? "영상 0개";
  return `${parts.slice(0, -1).join(", ")}와 ${parts[parts.length - 1]}`;
}

/**
 * Step 2's 개수 field: what it shows, the count the pick buttons use (null
 * while the field holds no usable count) and why not. `text` is what the
 * person typed, null before they typed; then the field shows `fallback`,
 * at most `total` (the dataset's episodes; 0 while they are unknown).
 */
export function pickCountInput(
  text: string | null,
  fallback: number,
  total: number,
): { text: string; count: number | null; error: string | null } {
  if (text === null) {
    const count = Math.max(1, total > 0 ? Math.min(fallback, total) : fallback);
    return { text: String(count), count, error: null };
  }
  const range = total > 0 ? `1–${total} 사이의` : "1 이상의";
  if (!text.trim())
    return { text, count: null, error: `개수를 넣으세요 (${range} 정수).` };
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || (total > 0 && value > total))
    return {
      text,
      count: null,
      error: `개수는 ${range} 정수로 넣으세요.`,
    };
  return { text, count: value, error: null };
}

/** A dataset name made only of the characters an output name allows. */
export function defaultSegmentationOutputName(
  datasetName: string,
  min?: number | null,
  max?: number | null,
): string {
  const range =
    min === null || min === undefined || max === null || max === undefined
      ? ""
      : min === max
        ? `-ep${min}`
        : `-ep${min}-${max}`;
  const suffix = `-segmented${range}`;
  const base = datasetName
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 96 - suffix.length)
    .replace(/[^A-Za-z0-9]+$/, "");
  return `${base || "dataset"}${suffix}`;
}

/**
 * Whether the batch's source no longer holds what it was made on: the
 * registry says so (export is locked; a missing or unready source comes
 * back by itself) or a job hashed other files (`source_change`). Its
 * approvals belong to the old content either way.
 */
export function batchSourceChanged(batch: SegmentationBatch): boolean {
  return (
    (!!batch.source_stale &&
      batch.source_stale_reason !== "unavailable" &&
      batch.source_stale_reason !== "not_ready") ||
    !!batch.source_change
  );
}

/** A `source_change`'s listed paths, changed first, at most `limit`. */
export function sourceChangeFiles(
  change: SegmentationSourceChange,
  limit = 20,
): Array<{ path: string; kind: string }> {
  const kinds: Array<[string[] | undefined, string]> = [
    [change.changed, "바뀜"],
    [change.removed, "삭제"],
    [change.added, "추가"],
  ];
  return kinds
    .flatMap(([paths, kind]) => (paths ?? []).map((path) => ({ path, kind })))
    .slice(0, limit);
}

/**
 * What a job found about the batch's source, in words: when, which of the
 * batch's videos read a changed or removed file, and the file counts.
 * `timeZone` is for tests; the screen uses the browser's.
 */
export function sourceChangeLines(
  change: SegmentationSourceChange,
  items: readonly SegmentationBatchItem[],
  timeZone?: string,
): string[] {
  const found = localTimeText(change.detected_at, timeZone);
  const lines = [
    `원본 데이터셋의 파일이 이 작업 묶음을 만들 때와 다릅니다${found ? `(${found} 작업에서 확인)` : ""}.`,
  ];
  if (!change.files_recorded) {
    lines.push(
      "이 묶음을 만든 원본의 파일 목록이 기록되지 않아 어떤 파일이 바뀌었는지는 알 수 없습니다.",
    );
    return lines;
  }
  const affected = new Set(change.affected_item_ids ?? []);
  const reading = items.filter((item) => affected.has(item.id));
  if (!change.affected_item_ids)
    lines.push("바뀐 파일이 어느 영상의 원본인지는 확인하지 못했습니다.");
  else if (reading.length === 0)
    lines.push(
      "이 묶음 영상이 읽는 원본(영상·parquet)은 그대로이고, 그 밖의 파일이 바뀌었습니다.",
    );
  else {
    const shown = reading
      .slice(0, 6)
      .map(
        (item) =>
          `Episode ${item.episode_index} · ${cameraLabel(item.video_key)}`,
      );
    const more = reading.length - shown.length;
    lines.push(
      `원본이 바뀐 영상 ${reading.length}개: ${shown.join(", ")}${more > 0 ? ` 외 ${more}개` : ""}`,
    );
  }
  const counts = (
    [
      ["바뀜", change.changed_count],
      ["삭제", change.removed_count],
      ["추가", change.added_count],
    ] as Array<[string, number | undefined]>
  )
    .filter(([, value]) => (value ?? 0) > 0)
    .map(([label, value]) => `${label} ${value}`);
  if (counts.length > 0) lines.push(`파일: ${counts.join(" · ")}`);
  return lines;
}

/**
 * Where bulk approval ended early: after `done` approvals, at the video
 * `at` (its request failed, ran out of time or was cut by 멈추기), with
 * `failure` the reason or null for 멈추기.
 */
export function bulkStoppedText(
  done: number,
  left: number,
  at: string | null,
  failure: string | null,
): string {
  if (failure !== null)
    return at
      ? `${done}개를 승인한 뒤 ${at}에서 멈췄습니다: ${failure}`
      : `${done}개를 승인한 뒤 멈췄습니다: ${failure}`;
  return (
    `${done}개를 승인하고 멈췄습니다 (남은 ${left}개).` +
    (at
      ? ` 멈춘 순간 보내던 ${at}의 승인은 서버에서 처리됐을 수 있으니 목록에서 확인하세요.`
      : "")
  );
}
