import type {
  SegmentationConfirmQueue,
  SegmentationConfirmQueueItem,
  SegmentationConfirmQueueObject,
} from "./segmentation-api";

/** One thing to decide: an object of one episode·camera still waiting for a candidate choice. */
export type ConfirmQueueEntry = {
  item: SegmentationConfirmQueueItem;
  object: SegmentationConfirmQueueObject;
};

export function flattenConfirmQueue(
  queue: SegmentationConfirmQueue | null,
): ConfirmQueueEntry[] {
  if (!queue) return [];
  return queue.items.flatMap((item) =>
    item.objects.map((object) => ({ item, object })),
  );
}

/** Toggle one candidate in the current choice. */
export function toggleCandidate(
  chosen: string[],
  candidateId: string,
): string[] {
  return chosen.includes(candidateId)
    ? chosen.filter((id) => id !== candidateId)
    : [...chosen, candidateId];
}

/** Digit keys 1–9 pick the n-th candidate card; anything else is ignored. */
export function candidateIndexForKey(key: string): number | null {
  if (!/^[1-9]$/.test(key)) return null;
  return Number(key) - 1;
}

export type ConfirmQueueKey =
  | { kind: "candidate"; index: number }
  | { kind: "confirm" }
  | { kind: "skip" }
  | { kind: "back" };

/**
 * What a key does in the confirm queue, or null to leave it alone.
 * Typing fields keep every key and a focused button or link keeps its own
 * Enter. A held key does not repeat (holding Enter would pass object after
 * object), and S/B also match the key's place for a Korean layout.
 */
export function confirmQueueShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "repeat"
  >,
  focused: { tagName: string; isContentEditable?: boolean } | null,
): ConfirmQueueKey | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat)
    return null;
  const tag = focused?.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    focused?.isContentEditable
  )
    return null;
  const index = candidateIndexForKey(event.key);
  if (index !== null) return { kind: "candidate", index };
  if (event.key === "Enter")
    return tag === "BUTTON" || tag === "A" ? null : { kind: "confirm" };
  if (event.code === "KeyS" || event.key === "s" || event.key === "S")
    return { kind: "skip" };
  if (event.code === "KeyB" || event.key === "b" || event.key === "B")
    return { kind: "back" };
  return null;
}

/** The episode's existing selection plus the choices just made (deduplicated, order kept). */
export function mergeSelection(
  existing: string[] | undefined,
  chosen: string[],
): string[] {
  const merged: string[] = [];
  for (const id of [...(existing ?? []), ...chosen]) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged;
}

/** An object of one episode·camera: the same decision across reloads and re-renders. */
export function confirmEntryKey(entry: ConfirmQueueEntry): string {
  return `${entry.item.item_id}:${entry.object.object_id}`;
}

function itemOfKey(key: string): string {
  return key.slice(0, key.lastIndexOf(":"));
}

/** Candidates confirmed for an object: held until the episode's other objects are decided, then sent. */
export type ConfirmDecision = {
  previewId: string;
  ids: string[];
  sent: boolean;
};

/**
 * What the reviewer did in this batch's queue (screen state only). `order`
 * lists every object seen, a skipped one moved to the end; `history` is the
 * way back for "이전".
 */
export type ConfirmQueueState = {
  order: string[];
  skipped: string[];
  decisions: Record<string, ConfirmDecision>;
  history: string[];
  cursor: string | null;
};

export const EMPTY_CONFIRM_QUEUE_STATE: ConfirmQueueState = {
  order: [],
  skipped: [],
  decisions: {},
  history: [],
  cursor: null,
};

/** Objects the last loaded queue lists, by key. */
export type ConfirmQueueLive = ReadonlyMap<string, ConfirmQueueEntry>;

export function confirmQueueLive(
  entries: ConfirmQueueEntry[],
): ConfirmQueueLive {
  return new Map(entries.map((entry) => [confirmEntryKey(entry), entry]));
}

function pending(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  key: string,
): boolean {
  return live.has(key) && !state.decisions[key] && !state.skipped.includes(key);
}

/** The first undecided, unskipped object after `after` in the order, wrapping around. */
export function nextPendingKey(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  after: string | null,
): string | null {
  const { order } = state;
  const start = after === null ? 0 : order.indexOf(after) + 1;
  for (let step = 0; step < order.length; step += 1) {
    const key = order[(start + step) % order.length];
    if (pending(state, live, key)) return key;
  }
  return null;
}

/**
 * Fold a freshly loaded queue into the state without losing the place: new
 * objects join the order, a held choice whose episode got another preview is
 * dropped, and the cursor stays unless its object was decided elsewhere.
 */
export function mergeConfirmQueue(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
): ConfirmQueueState {
  const order = [...state.order];
  for (const key of live.keys()) if (!order.includes(key)) order.push(key);
  const decisions: Record<string, ConfirmDecision> = {};
  for (const [key, decision] of Object.entries(state.decisions)) {
    const previewId = live.get(key)?.item.preview_id;
    // A sent choice stays while its episode re-renders; a held one only while
    // the episode keeps the preview it was made on.
    if (
      decision.sent
        ? previewId === undefined || previewId === decision.previewId
        : previewId === decision.previewId
    )
      decisions[key] = decision;
  }
  const merged = { ...state, order, decisions };
  const cursor =
    state.cursor !== null && pending(merged, live, state.cursor)
      ? state.cursor
      : nextPendingKey(merged, live, state.cursor);
  return { ...merged, cursor };
}

function advance(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  from: string,
): ConfirmQueueState {
  return {
    ...state,
    history: [...state.history.filter((key) => key !== from), from],
    cursor: nextPendingKey(state, live, from),
  };
}

/** The candidates to send now for an episode, or null while its other objects wait. */
export type ConfirmSend = { itemId: string; previewId: string; ids: string[] };

function heldChoices(
  state: ConfirmQueueState,
  itemId: string,
  except: string,
): string[] {
  return Object.entries(state.decisions)
    .filter(
      ([key, decision]) =>
        key !== except && !decision.sent && itemOfKey(key) === itemId,
    )
    .flatMap(([, decision]) => decision.ids);
}

function lastOfEpisode(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  key: string,
): boolean {
  const itemId = itemOfKey(key);
  return ![...live.keys()].some(
    (other) =>
      other !== key &&
      itemOfKey(other) === itemId &&
      pending(state, live, other),
  );
}

function markSent(state: ConfirmQueueState, itemId: string): ConfirmQueueState {
  const decisions = { ...state.decisions };
  for (const [key, decision] of Object.entries(decisions))
    if (itemOfKey(key) === itemId) decisions[key] = { ...decision, sent: true };
  return { ...state, decisions };
}

/**
 * Confirm `ids` for the cursor's object. When no other object of the episode
 * is waiting, `send` holds every choice made for it; apply `state` only after
 * the send succeeded.
 */
export function planConfirm(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  ids: string[],
): { state: ConfirmQueueState; send: ConfirmSend | null } | null {
  const key = state.cursor;
  const entry = key === null ? undefined : live.get(key);
  if (key === null || !entry || !ids.length) return null;
  const itemId = entry.item.item_id;
  const decided: ConfirmQueueState = {
    ...state,
    skipped: state.skipped.filter((other) => other !== key),
    decisions: {
      ...state.decisions,
      [key]: { previewId: entry.item.preview_id, ids, sent: false },
    },
  };
  if (!lastOfEpisode(decided, live, key))
    return { state: advance(decided, live, key), send: null };
  const send = {
    itemId,
    previewId: entry.item.preview_id,
    ids: [...heldChoices(state, itemId, key), ...ids],
  };
  return { state: advance(markSent(decided, itemId), live, key), send };
}

/**
 * Skip the cursor's object (it moves to the end). Choices held for the
 * episode's other objects go out when nothing else of it is waiting.
 */
export function planSkip(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
): { state: ConfirmQueueState; send: ConfirmSend | null } | null {
  const key = state.cursor;
  const entry = key === null ? undefined : live.get(key);
  if (key === null || !entry) return null;
  const itemId = entry.item.item_id;
  const skipped: ConfirmQueueState = {
    ...state,
    skipped: [...state.skipped.filter((other) => other !== key), key],
  };
  // The next object counts from where the skipped one was.
  const moved = advance(skipped, live, key);
  const next: ConfirmQueueState = {
    ...moved,
    order: [...state.order.filter((other) => other !== key), key],
  };
  const held = heldChoices(state, itemId, key);
  if (!held.length || !lastOfEpisode(skipped, live, key))
    return { state: next, send: null };
  return {
    state: markSent(next, itemId),
    send: { itemId, previewId: entry.item.preview_id, ids: held },
  };
}

/**
 * Where "이전" goes: the object seen last, with its held choice to edit.
 * Null when there is none; `blocked` when that episode was already sent.
 */
export function planBack(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
): { state: ConfirmQueueState; chosen: string[] } | { blocked: string } | null {
  const key = state.history.at(-1);
  if (key === undefined) return null;
  const decision = state.decisions[key];
  if (decision?.sent || !live.has(key))
    return {
      blocked:
        "앞 객체의 에피소드는 이미 다시 렌더링을 보냈습니다. 편집기에서 여세요.",
    };
  const decisions = { ...state.decisions };
  delete decisions[key];
  return {
    state: {
      ...state,
      history: state.history.slice(0, -1),
      skipped: state.skipped.filter((other) => other !== key),
      decisions,
      cursor: key,
    },
    chosen: decision?.ids ?? [],
  };
}

/** "건너뛴 항목 다시 보기": skipped objects come back, in the order they were skipped. */
export function revisitSkipped(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
): ConfirmQueueState {
  const next = { ...state, skipped: [] };
  return { ...next, cursor: nextPendingKey(next, live, null) };
}

/**
 * Counts for the header. An object whose episode is (re-)rendering still
 * counts as skipped or remaining; one no longer listed counts as done elsewhere.
 */
export function confirmQueueCounts(
  state: ConfirmQueueState,
  live: ConfirmQueueLive,
  rendering: ReadonlySet<string>,
): {
  confirmed: number;
  skipped: number;
  remaining: number;
  elsewhere: number;
} {
  let confirmed = 0;
  let skipped = 0;
  let remaining = 0;
  for (const key of state.order) {
    const waiting = live.has(key) || rendering.has(itemOfKey(key));
    if (state.decisions[key]) confirmed += 1;
    else if (!waiting) continue;
    else if (state.skipped.includes(key)) skipped += 1;
    else remaining += 1;
  }
  return {
    confirmed,
    skipped,
    remaining,
    elsewhere: state.order.length - confirmed - skipped - remaining,
  };
}

/** Progress text for the queue header: "확정 n · 건너뜀 m · 남음 k". */
export function confirmQueueProgress(counts: {
  confirmed: number;
  skipped: number;
  remaining: number;
  elsewhere: number;
}): string {
  const { confirmed, skipped, remaining, elsewhere } = counts;
  if (confirmed + skipped + remaining + elsewhere === 0)
    return "확인할 객체가 없습니다";
  return [
    `확정 ${confirmed}`,
    `건너뜀 ${skipped}`,
    `남음 ${remaining}`,
    elsewhere ? `편집기 등에서 처리 ${elsewhere}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

type SessionStore = Pick<Storage, "getItem" | "setItem">;

function confirmStorageKey(batchId: string): string {
  return `datasetui.segmentation.confirm-queue.v1:${batchId}`;
}

function sessionStore(): SessionStore | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** The batch's queue state from this tab's session (empty when absent or unreadable). */
export function readConfirmQueueState(
  batchId: string,
  store: SessionStore | null = sessionStore(),
): ConfirmQueueState {
  try {
    const value: unknown = JSON.parse(
      store?.getItem(confirmStorageKey(batchId)) ?? "null",
    );
    if (!value || typeof value !== "object") return EMPTY_CONFIRM_QUEUE_STATE;
    const stored = value as Record<string, unknown>;
    const decisions: Record<string, ConfirmDecision> = {};
    for (const [key, decision] of Object.entries(
      (stored.decisions as Record<string, unknown>) ?? {},
    )) {
      const entry = decision as Partial<ConfirmDecision> | null;
      if (
        entry &&
        typeof entry.previewId === "string" &&
        isStrings(entry.ids) &&
        typeof entry.sent === "boolean"
      )
        decisions[key] = {
          previewId: entry.previewId,
          ids: entry.ids,
          sent: entry.sent,
        };
    }
    return {
      order: isStrings(stored.order) ? stored.order : [],
      skipped: isStrings(stored.skipped) ? stored.skipped : [],
      history: isStrings(stored.history) ? stored.history : [],
      cursor: typeof stored.cursor === "string" ? stored.cursor : null,
      decisions,
    };
  } catch {
    return EMPTY_CONFIRM_QUEUE_STATE;
  }
}

/** Keep the batch's queue state for this tab (lost with the tab; never sent anywhere). */
export function writeConfirmQueueState(
  batchId: string,
  state: ConfirmQueueState,
  store: SessionStore | null = sessionStore(),
): void {
  try {
    store?.setItem(confirmStorageKey(batchId), JSON.stringify(state));
  } catch {
    /* Storage can be full or disabled; the queue works without it. */
  }
}

/** Frames a candidate is visible, as "N프레임 (a–b, c–d)". */
export function describeVisibility(
  ranges: Array<[number, number]>,
  frameCount: number | null | undefined,
): string {
  if (!ranges.length) return "보이는 프레임 없음";
  const frames = ranges.reduce((sum, [a, b]) => sum + (b - a + 1), 0);
  const spans = ranges
    .slice(0, 3)
    .map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`))
    .join(", ");
  const more = ranges.length > 3 ? ` 외 ${ranges.length - 3}구간` : "";
  const share =
    frameCount && frameCount > 0
      ? ` · ${Math.round((frames / frameCount) * 100)}%`
      : "";
  return `${frames}프레임${share} (${spans}${more})`;
}
