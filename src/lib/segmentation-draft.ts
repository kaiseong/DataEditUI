import { isTerminalJob } from "./job-status";
import type {
  SegmentationCorrection,
  SegmentationPrompt,
  SegmentationSpec,
  SegmentationTarget,
} from "./segmentation-api";

export type SegmentationDraft = Omit<
  SegmentationSpec,
  | "dataset_id"
  | "fingerprint"
  | "episode_index"
  | "video_key"
  | "source_preview_id"
>;

export type RetainedRequestKey = {
  signature: string;
  key: string;
};

export function retainRequestKey(
  current: RetainedRequestKey | null,
  signature: string,
  createKey: () => string,
): RetainedRequestKey {
  return current?.signature === signature
    ? current
    : { signature, key: createKey() };
}

export function emptySegmentationDraft(): SegmentationDraft {
  return {
    mode: "object_selection",
    render_mode: "black",
    camera_mode: "fixed",
    background_base64: "",
    manual_regions: [],
    selected_candidate_ids: [],
    prompts: [],
    corrections: [],
  };
}

export const MAX_EDGE_MARGIN_PX = 64;
/** The least SAM score of an Instruction that stores none: 0.1 for a new
 *  Instruction (at 0.5 the search misses most parts); words saved without a
 *  score keep 0.5, the value they were searched with. */
export const NEW_INSTRUCTION_THRESHOLD = 0.1;
export const STORED_INSTRUCTION_THRESHOLD = 0.5;
export function instructionThreshold(prompt: { text: string }) {
  return prompt.text.trim()
    ? STORED_INSTRUCTION_THRESHOLD
    : NEW_INSTRUCTION_THRESHOLD;
}

export function clampEdgeMargin(value: number): number {
  return Number.isFinite(value)
    ? Math.min(MAX_EDGE_MARGIN_PX, Math.max(0, Math.round(value)))
    : 0;
}

export function clampNormalized(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function normalizeSegmentationBox(
  box: [number, number, number, number],
): [number, number, number, number] {
  const x = Math.min(0.999, clampNormalized(box[0]));
  const y = Math.min(0.999, clampNormalized(box[1]));
  const width = Number(
    Math.max(0.001, Math.min(clampNormalized(box[2]), 1 - x)).toFixed(6),
  );
  const height = Number(
    Math.max(0.001, Math.min(clampNormalized(box[3]), 1 - y)).toFixed(6),
  );
  return [x, y, width, height];
}

export function promptFor(
  draft: SegmentationDraft,
  frameIndex: number,
  target: SegmentationTarget,
  objectId?: number,
  memberCandidateId?: string,
): SegmentationPrompt {
  return (
    draft.prompts.find(
      (item) =>
        item.frame_index === frameIndex &&
        item.target === target &&
        (item.object_id ?? 1) === (objectId ?? 1) &&
        (item.member_candidate_id ?? undefined) === memberCandidateId,
    ) ?? {
      frame_index: frameIndex,
      target,
      ...(objectId ? { object_id: objectId } : {}),
      text: "",
      member_candidate_id: memberCandidateId,
      points: [],
      box: null,
    }
  );
}

export function updatePrompt(
  draft: SegmentationDraft,
  frameIndex: number,
  target: SegmentationTarget,
  update: (prompt: SegmentationPrompt) => SegmentationPrompt,
  objectId?: number,
  memberCandidateId?: string,
): SegmentationDraft {
  const current = promptFor(
    draft,
    frameIndex,
    target,
    objectId,
    memberCandidateId,
  );
  const next = update(current);
  const prompts = draft.prompts.filter(
    (item) =>
      item.frame_index !== frameIndex ||
      item.target !== target ||
      (item.object_id ?? 1) !== (objectId ?? 1) ||
      (item.member_candidate_id ?? undefined) !== memberCandidateId,
  );
  const hasContent =
    next.text.trim() || next.points.length > 0 || next.box !== null;
  return { ...draft, prompts: hasContent ? [...prompts, next] : prompts };
}

/** The server's limits (backend `contract.py` and `workspace.py`). */
export const MAX_PROMPT_POINTS = 64;
export const MAX_CORRECTION_POINTS = 1000;
/** Per episode camera, all objects together. */
export const WORKSPACE_LIMITS = {
  prompts: 32,
  corrections: 100,
  bytes: 1024 * 1024,
} as const;

/**
 * Add a brush point. It joins the stroke group (correction) of the same frame,
 * object, operation, member and radius; another radius starts its own group,
 * so changing the brush size never resizes what was painted before. A group
 * that is full (the server takes 1000 points) starts a new one too.
 */
export function addCorrectionPoint(
  draft: SegmentationDraft,
  frameIndex: number,
  target: SegmentationTarget,
  radius: number,
  point: { x: number; y: number },
  operation: "add" | "erase" = "add",
  objectId?: number,
  memberCandidateId?: string,
): SegmentationDraft {
  const size = Math.min(0.25, Math.max(0.001, radius));
  const current = draft.corrections.find(
    (item) =>
      item.frame_index === frameIndex &&
      item.target === target &&
      (item.object_id ?? 1) === (objectId ?? 1) &&
      item.operation === operation &&
      (item.member_candidate_id ?? undefined) === memberCandidateId &&
      item.radius === size &&
      item.points.length < MAX_CORRECTION_POINTS,
  );
  const next: SegmentationCorrection = {
    frame_index: frameIndex,
    target,
    ...(objectId ? { object_id: objectId } : {}),
    operation,
    member_candidate_id: memberCandidateId,
    radius: size,
    points: [
      ...(current?.points ?? []),
      { x: clampNormalized(point.x), y: clampNormalized(point.y) },
    ],
  };
  // The group painted last is drawn last.
  return {
    ...draft,
    corrections: [
      ...draft.corrections.filter((item) => item !== current),
      next,
    ],
  };
}

export function clearFrameCorrections(
  draft: SegmentationDraft,
  frameIndex: number,
  target: SegmentationTarget,
  objectId?: number,
  memberCandidateId?: string,
): SegmentationDraft {
  return {
    ...draft,
    corrections: draft.corrections.filter(
      (item) =>
        item.frame_index !== frameIndex ||
        item.target !== target ||
        (item.object_id ?? 1) !== (objectId ?? 1) ||
        (item.member_candidate_id ?? undefined) !== memberCandidateId,
    ),
  };
}

export function hasSegmentationGuidance(
  draft: SegmentationDraft,
  target?: SegmentationTarget,
): boolean {
  return (
    draft.prompts.some((prompt) => !target || prompt.target === target) ||
    (draft.mode === "object_selection" &&
      draft.corrections.some(
        (item) =>
          item.operation === "add" && (!target || item.target === target),
      )) ||
    (draft.mode !== "object_selection" &&
      (target === "protect" || !target) &&
      (draft.manual_regions?.length ?? 0) > 0)
  );
}

/** Render choices never invalidate cached model inference; geometry edits do. */
export function segmentationMaskSignature(draft: SegmentationDraft): string {
  return JSON.stringify({
    mode: draft.mode,
    camera_mode: draft.camera_mode ?? "fixed",
    prompts: draft.prompts,
    corrections: draft.corrections,
    manual_regions: draft.manual_regions ?? [],
  });
}

export function invalidateChangedMaskSelection(
  current: SegmentationDraft,
  next: SegmentationDraft,
): SegmentationDraft {
  return segmentationMaskSignature(current) === segmentationMaskSignature(next)
    ? next
    : { ...next, selected_candidate_ids: [] };
}

export function draftFromSegmentationSpec(
  spec: SegmentationSpec,
): SegmentationDraft {
  return {
    mode: spec.mode,
    render_mode:
      spec.render_mode ?? (spec.background_base64 ? "image" : "black"),
    camera_mode: spec.camera_mode ?? "fixed",
    edge_margin_px: spec.edge_margin_px ?? 0,
    background_base64: spec.background_base64 ?? "",
    prompts: spec.prompts,
    corrections: spec.corrections,
    manual_regions: spec.manual_regions ?? [],
    selected_candidate_ids: spec.selected_candidate_ids ?? [],
  };
}

export function segmentationBatchCanExport(batch: {
  ready_to_export: boolean;
  items: Array<{
    job_status: string;
    review_status: string;
    dispatch_error?: string | null;
  }>;
}): boolean {
  return (
    batch.ready_to_export &&
    batch.items.length > 0 &&
    batch.items.every(
      (item) =>
        item.job_status === "succeeded" &&
        item.review_status === "approved" &&
        !item.dispatch_error,
    )
  );
}

export function setObjectTarget(
  draft: SegmentationDraft,
  objectId: number,
  target: SegmentationTarget,
): SegmentationDraft {
  return {
    ...draft,
    prompts: draft.prompts.map((item) =>
      (item.object_id ?? 1) === objectId ? { ...item, target } : item,
    ),
    corrections: draft.corrections.map((item) =>
      (item.object_id ?? 1) === objectId ? { ...item, target } : item,
    ),
    selected_candidate_ids: [],
  };
}

/** Switching drawing intent never relabels existing annotations. */
export function objectForInputTarget(
  draft: SegmentationDraft,
  objectId: number,
  currentTarget: SegmentationTarget,
  nextTarget: SegmentationTarget,
  reservedIds: number[],
): number | null {
  const annotations = [...draft.prompts, ...draft.corrections];
  if (
    currentTarget === nextTarget ||
    !annotations.some((item) => (item.object_id ?? 1) === objectId)
  ) {
    return objectId;
  }
  const used = new Set([
    objectId,
    ...reservedIds,
    ...annotations.map((item) => item.object_id ?? 1),
  ]);
  return (
    Array.from({ length: 32 }, (_, i) => i + 1).find((id) => !used.has(id)) ??
    null
  );
}

/** Merge only the object explicitly confirmed, never another object's draft. */
export function confirmedObjectDraft(
  draft: SegmentationDraft,
  objects: import("./segmentation-api").ConfirmedSegmentationObject[],
): SegmentationDraft {
  return {
    ...draft,
    prompts: objects.flatMap((o) => o.prompts),
    corrections: objects.flatMap((o) => o.corrections),
    selected_candidate_ids: [],
  };
}

/**
 * What a current-frame sample is made from in `draft` (everything it sends
 * but the chosen candidate ids), the same before and after a save of that
 * draft: each object's hints with their object id written out, the objects
 * in id order, an object's Instructions before its other hints (as a save
 * stores them), corrections in the order they were drawn.
 */
export function sampleInputSignature(draft: SegmentationDraft): string {
  const { selected_candidate_ids: _ids, prompts, corrections, ...rest } = draft;
  void _ids;
  const byObject = <T extends { object_id?: number }>(items: T[]) =>
    items
      .map((item, index) => ({ item, index, id: item.object_id ?? 1 }))
      .sort((a, b) => a.id - b.id || a.index - b.index)
      .map(({ item, id }) => ({ ...item, object_id: id }));
  // Keys in one order; a field left out, null or an empty list is the same
  // (a server answer writes out what an unsaved hint leaves out).
  const canonical = (_key: string, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(
              ([, v]) =>
                v !== null &&
                v !== undefined &&
                !(Array.isArray(v) && v.length === 0),
            )
            .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
        )
      : value;
  return JSON.stringify(
    {
      ...rest,
      prompts: byObject(
        [...prompts].sort(
          (a, b) =>
            (a.object_id ?? 1) - (b.object_id ?? 1) ||
            Number(!!b.text) - Number(!!a.text),
        ),
      ),
      corrections: byObject(corrections),
    },
    canonical,
  );
}

/** Candidate preview uses the same object/frame guidance as the saved sample. */
export function candidateGuidance(
  draft: SegmentationDraft,
  objectId: number,
  frameIndex: number,
) {
  return {
    prompts: draft.prompts
      .filter(
        (p) =>
          (p.object_id ?? 1) === objectId &&
          (p.frame_index === frameIndex || !!p.text),
      )
      .map((p) => ({
        ...p,
        confidence_threshold: p.text
          ? (p.confidence_threshold ?? STORED_INSTRUCTION_THRESHOLD)
          : p.confidence_threshold,
      })),
    corrections: draft.corrections.filter(
      (c) => c.object_id === objectId && c.frame_index === frameIndex,
    ),
  };
}

export function candidateGuidanceSignature(
  draft: SegmentationDraft,
  objectId: number,
  frameIndex: number,
) {
  const guidance = candidateGuidance(draft, objectId, frameIndex);
  return JSON.stringify([
    objectId,
    frameIndex,
    {
      ...guidance,
      prompts: guidance.prompts.map((p) => ({ ...p, selected_candidates: [] })),
    },
  ]);
}

function instructionPart(
  objectId: number,
  frameIndex: number,
  prompts: SegmentationPrompt[],
) {
  return JSON.stringify([
    objectId,
    frameIndex,
    prompts
      .filter((p) => !!p.text?.trim())
      .map((p) => [
        p.object_id ?? 1,
        p.frame_index,
        p.target,
        p.text,
        p.confidence_threshold ?? null,
      ]),
  ]);
}

/**
 * What the candidates of a search depend on, and nothing the Labeling tab
 * adds: the object, the frame and the Instruction's words, kind and score.
 * Points, a Box, brush strokes and the chosen candidates leave it as it is.
 */
export function candidateInstructionSignature(
  draft: SegmentationDraft,
  objectId: number,
  frameIndex: number,
) {
  return instructionPart(
    objectId,
    frameIndex,
    candidateGuidance(draft, objectId, frameIndex).prompts,
  );
}

/**
 * The same, read back from a search's candidateGuidanceSignature (the
 * candidates' selection_signature); null when it cannot be read.
 */
export function instructionSignatureOf(selectionSignature: string | undefined) {
  if (!selectionSignature) return null;
  try {
    const [objectId, frameIndex, guidance] = JSON.parse(selectionSignature) as [
      number,
      number,
      { prompts?: SegmentationPrompt[] },
    ];
    return instructionPart(objectId, frameIndex, guidance?.prompts ?? []);
  } catch {
    return null;
  }
}

/**
 * How many of an object's hints name no candidate. An object with one
 * candidate keeps its points, Box and brush strokes that way (they are that
 * candidate's: the server binds them to it); with two or more candidates
 * every hint names its candidate.
 */
export function unassignedHints(draft: SegmentationDraft, objectId: number) {
  const prompts = draft.prompts.filter(
    (item) => (item.object_id ?? 1) === objectId && !item.member_candidate_id,
  );
  return {
    points: prompts.reduce((count, item) => count + item.points.length, 0),
    boxes: prompts.filter((item) => item.box !== null).length,
    strokes: draft.corrections.filter(
      (item) => (item.object_id ?? 1) === objectId && !item.member_candidate_id,
    ).length,
  };
}

/**
 * The object's points, Box and brush strokes that name no candidate become
 * `memberId`'s: its only candidate so far, whose corrections they were. To
 * call before a second candidate joins, so they stay that candidate's (and
 * on screen when it is the correction target) instead of belonging to none.
 * The Instruction keeps its words, score and chosen candidates.
 */
export function bindHintsToMember(
  draft: SegmentationDraft,
  objectId: number,
  memberId: string,
): SegmentationDraft {
  const loose = (item: {
    object_id?: number;
    member_candidate_id?: string | null;
  }) => (item.object_id ?? 1) === objectId && !item.member_candidate_id;
  const prompts: SegmentationPrompt[] = [];
  for (const item of draft.prompts) {
    if (!loose(item) || (item.points.length === 0 && item.box === null)) {
      prompts.push(item);
    } else if (item.text.trim()) {
      // the Instruction stays; its hints move to a prompt of the candidate
      prompts.push({ ...item, points: [], box: null });
      prompts.push({
        frame_index: item.frame_index,
        target: item.target,
        ...(item.object_id ? { object_id: item.object_id } : {}),
        text: "",
        member_candidate_id: memberId,
        points: item.points,
        box: item.box,
      });
    } else {
      prompts.push({ ...item, member_candidate_id: memberId });
    }
  }
  return {
    ...draft,
    prompts,
    corrections: draft.corrections.map((item) =>
      loose(item) ? { ...item, member_candidate_id: memberId } : item,
    ),
  };
}

/** An object has one Instruction; it lives on its detection frame. */
export function semanticPromptFor(
  draft: SegmentationDraft,
  objectId: number,
  target: SegmentationTarget,
  frameIndex: number,
): SegmentationPrompt {
  return (
    draft.prompts.find(
      (item) =>
        (item.object_id ?? 1) === objectId &&
        !!item.text.trim() &&
        !item.member_candidate_id,
    ) ?? promptFor(draft, frameIndex, target, objectId)
  );
}

/** Edit the object's Instruction wherever it lives (never per viewed frame). */
export function updateSemanticPrompt(
  draft: SegmentationDraft,
  objectId: number,
  target: SegmentationTarget,
  frameIndex: number,
  update: (prompt: SegmentationPrompt) => SegmentationPrompt,
): SegmentationDraft {
  const semantic = semanticPromptFor(draft, objectId, target, frameIndex);
  return updatePrompt(draft, semantic.frame_index, target, update, objectId);
}

/**
 * Detect on a new frame: the Instruction (with fresh candidates) moves there;
 * geometry drawn on the old detection frame stays on that frame.
 */
export function moveSemanticPromptToFrame(
  draft: SegmentationDraft,
  objectId: number,
  target: SegmentationTarget,
  frameIndex: number,
): SegmentationDraft {
  const semantic = semanticPromptFor(draft, objectId, target, frameIndex);
  if (!semantic.text.trim() || semantic.frame_index === frameIndex) {
    return updatePrompt(
      draft,
      frameIndex,
      target,
      (current) => ({
        ...current,
        selected_candidates: [],
      }),
      objectId,
    );
  }
  const { text, confidence_threshold } = semantic;
  let next = updatePrompt(
    draft,
    semantic.frame_index,
    target,
    (current) => ({
      ...current,
      text: "",
      confidence_threshold: null,
      selected_candidates: [],
    }),
    objectId,
  );
  next = updatePrompt(
    next,
    frameIndex,
    target,
    (current) => ({
      ...current,
      text,
      confidence_threshold,
      selected_candidates: [],
    }),
    objectId,
  );
  return next;
}

/**
 * Objects in effect for this video, named from the saved workspace. An object
 * this episode has not saved yet keeps the name it had where it was carried
 * from (`carriedNames`, by object id) instead of a bare "객체 N".
 */
export function objectsFromDraft(
  draft: SegmentationDraft,
  saved: import("./segmentation-api").ConfirmedSegmentationObject[] = [],
  carriedNames: Readonly<Record<number, string>> = {},
): import("./segmentation-api").ConfirmedSegmentationObject[] {
  const ids = new Map<number, SegmentationTarget>();
  for (const item of [...draft.prompts, ...draft.corrections]) {
    if (!ids.has(item.object_id ?? 1))
      ids.set(item.object_id ?? 1, item.target);
  }
  return [...ids.entries()]
    .sort(([left], [right]) => left - right)
    .map(([objectId, target]) => ({
      object_id: objectId,
      name:
        saved.find((item) => item.object_id === objectId)?.name ??
        carriedNames[objectId] ??
        `객체 ${objectId}`,
      target,
      prompts: draft.prompts
        .filter((item) => (item.object_id ?? 1) === objectId)
        .map((item) => ({ ...item, object_id: objectId })),
      corrections: draft.corrections
        .filter((item) => (item.object_id ?? 1) === objectId)
        .map((item) => ({ ...item, object_id: objectId })),
    }));
}

/** Why a batch item needs more work, or null when it can simply be reviewed. */
export function batchItemAttention(
  item: import("./segmentation-api").SegmentationBatchItem,
  dirty = false,
): string | null {
  if (dirty) return "수정됨 · 미리보기 재생성 필요";
  if (item.job_status === "failed" || item.dispatch_error) {
    return item.error_code === "segmentation_guidance"
      ? "실패 · 열어서 객체 지정을 보정하세요"
      : "실패 · 다시 실행하거나 열어서 확인하세요";
  }
  if (item.job_status === "interrupted")
    return "중단됨 · 다시 실행하거나 열어서 확인하세요";
  if (item.job_status !== "succeeded" || !item.result) return null;
  if (item.result.review_blocked) return "보존 영역 없음 · 보정 필요";
  if (item.result.selection_required) return "후보 선택 필요";
  const gaps = (item.result.object_coverage ?? []).filter(
    (entry) => entry.missing_ranges.length > 0,
  );
  if (!gaps.length) return null;
  return gaps
    .map((entry) => {
      const [start, end] = entry.missing_ranges[0];
      const more =
        entry.missing_ranges.length > 1
          ? ` 외 ${entry.missing_ranges.length - 1}구간`
          : "";
      return `객체 ${entry.object_id} 누락 ${entry.frame_count - entry.visible_frames}/${entry.frame_count}프레임 (${start}–${end}${more})`;
    })
    .join(" · ");
}

/** Videos in a batch list row, compact or whole. */
export function batchItemCount(
  row: import("./segmentation-api").SegmentationBatchRow,
): number {
  return row.item_count ?? row.items?.length ?? 0;
}

/** Previews still waiting or running, or items the server will still dispatch. */
export function batchIsBusy(batch: {
  items: import("./segmentation-api").SegmentationBatchItem[];
  stopped_at?: string | null;
}): boolean {
  return batch.items.some(
    (item) =>
      item.job_status === "queued" ||
      item.job_status === "running" ||
      (item.job_status === "pending" &&
        !item.dispatch_error &&
        !batch.stopped_at),
  );
}

/**
 * Fold a summary poll into the loaded batch: statuses, progress and review
 * fields come from the poll. An item keeps its spec and loaded result only
 * while it is bound to the same preview; otherwise they load when it opens.
 */
export function mergeBatchSummary(
  previous: import("./segmentation-api").SegmentationBatch,
  summary: import("./segmentation-api").SegmentationBatch,
): import("./segmentation-api").SegmentationBatch {
  if (previous.id !== summary.id) return previous;
  const known = new Map(previous.items.map((item) => [item.id, item]));
  return {
    ...previous,
    ...summary,
    items: summary.items.map((item) => {
      const loaded = known.get(item.id);
      if (!loaded || loaded.preview_id !== item.preview_id) return item;
      return {
        ...item,
        spec: loaded.spec,
        result:
          item.result && loaded.result
            ? { ...loaded.result, ...item.result }
            : item.result,
      };
    }),
  };
}

/**
 * Whole-batch estimate for one GPU worker processing items in sequence:
 * average succeeded-item duration x remaining items (the running item counts
 * by its reported whole-job fraction). Failed or stopped items count as done
 * but not toward the duration: they often end early.
 */
export function batchEstimate(
  items: import("./segmentation-api").SegmentationBatchItem[],
  nowMs: number,
): {
  done: number;
  total: number;
  percent: number;
  remainingSeconds: number | null;
} {
  const durations: number[] = [];
  let done = 0;
  let running = 0;
  let runningElapsed: number | null = null;
  for (const item of items) {
    if (isTerminalJob(item.job_status)) {
      done += 1;
      const start = item.started_at ? Date.parse(item.started_at) : NaN;
      const end = item.finished_at ? Date.parse(item.finished_at) : NaN;
      if (
        item.job_status === "succeeded" &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end >= start
      ) {
        durations.push((end - start) / 1000);
      }
    } else if (item.job_status === "running") {
      running += Math.min(0.99, Math.max(0, item.progress?.overall ?? 0));
      const start = item.started_at ? Date.parse(item.started_at) : NaN;
      if (Number.isFinite(start)) runningElapsed = (nowMs - start) / 1000;
    }
  }
  const total = items.length;
  const progressed = done + running;
  let perItem: number | null = durations.length
    ? durations.reduce((sum, value) => sum + value, 0) / durations.length
    : null;
  if (perItem === null && running >= 0.05 && runningElapsed !== null) {
    perItem = runningElapsed / running;
  }
  return {
    done,
    total,
    percent: total ? Math.floor((progressed / total) * 100) : 0,
    remainingSeconds:
      perItem === null || done >= total ? null : perItem * (total - progressed),
  };
}

/**
 * The one name a camera is shown by: the last part of its video key,
 * observation.images.front → front. The full key stays in titles.
 */
export function cameraLabel(videoKey: string): string {
  return videoKey.split(".").pop() || videoKey;
}

const CAMERA_ORDER = ["front", "right", "left"];

/** Workflow cameras top to bottom: front, right, left, then any others as listed. */
export function orderWorkflowCameras(keys: string[]): string[] {
  const rank = (key: string) => {
    const name = key.toLowerCase().split(".").pop() ?? "";
    const index = CAMERA_ORDER.findIndex((side) => name.includes(side));
    return index < 0 ? CAMERA_ORDER.length : index;
  };
  return keys
    .map((key, position) => ({ key, position, rank: rank(key) }))
    .sort((a, b) => a.rank - b.rank || a.position - b.position)
    .map((item) => item.key);
}

/** The object's tracking mode (null: the server default). */
export function objectTracking(
  draft: SegmentationDraft,
  objectId: number,
): import("./segmentation-api").SegmentationTracking | null {
  return (
    draft.prompts.find((p) => (p.object_id ?? 1) === objectId && p.tracking)
      ?.tracking ?? null
  );
}

export function setObjectTracking(
  draft: SegmentationDraft,
  objectId: number,
  tracking: import("./segmentation-api").SegmentationTracking | null,
): SegmentationDraft {
  return {
    ...draft,
    prompts: draft.prompts.map((p) =>
      (p.object_id ?? 1) === objectId ? { ...p, tracking } : p,
    ),
  };
}

/** How the object's text proposals are chosen without a person (null: a choice is required). */
export function objectAutoSelect(
  draft: SegmentationDraft,
  objectId: number,
): import("./segmentation-api").SegmentationAutoSelect | null {
  return (
    draft.prompts.find((p) => (p.object_id ?? 1) === objectId && p.auto_select)
      ?.auto_select ?? null
  );
}

export function setObjectAutoSelect(
  draft: SegmentationDraft,
  objectId: number,
  autoSelect: import("./segmentation-api").SegmentationAutoSelect | null,
): SegmentationDraft {
  return {
    ...draft,
    prompts: draft.prompts.map((p) =>
      (p.object_id ?? 1) === objectId ? { ...p, auto_select: autoSelect } : p,
    ),
  };
}

/**
 * Confirm `digest` as the object's mask on `frameIndex`. It replaces chosen
 * candidates (and member-specific hints that pointed at them): episode runs
 * start from the confirmed mask instead of re-identifying a candidate.
 */
export function anchorObject(
  draft: SegmentationDraft,
  objectId: number,
  target: SegmentationTarget,
  frameIndex: number,
  digest: string,
): SegmentationDraft {
  const ofObject = (item: { object_id?: number }) =>
    (item.object_id ?? 1) === objectId;
  const tracking = objectTracking(draft, objectId);
  let prompts = draft.prompts
    .filter(
      (p) =>
        !(
          ofObject(p) &&
          p.anchor_sha256 &&
          !p.text.trim() &&
          p.frame_index === frameIndex
        ),
    )
    .map((p) =>
      ofObject(p)
        ? { ...p, selected_candidates: [], member_candidate_id: null }
        : p,
    );
  const semantic = prompts.find(
    (p) => ofObject(p) && !!p.text.trim() && p.frame_index === frameIndex,
  );
  if (semantic) {
    prompts = prompts.map((p) =>
      p === semantic ? { ...p, anchor_sha256: digest } : p,
    );
  } else {
    prompts = [
      ...prompts,
      {
        object_id: objectId,
        frame_index: frameIndex,
        target,
        text: "",
        points: [],
        box: null,
        anchor_sha256: digest,
        tracking,
      },
    ];
  }
  return {
    ...draft,
    prompts,
    corrections: draft.corrections.map((c) =>
      ofObject(c) ? { ...c, member_candidate_id: null } : c,
    ),
    selected_candidate_ids: [],
  };
}

/**
 * Merge an object saved on one episode into another episode's (or the
 * template's) prompts: its Instruction, threshold and tracking mode, plus the
 * Box of a fixed (camera-attached) object, which is its region on every
 * episode. Other screen coordinates and confirmed masks belong to their
 * episode frame and stay behind; the target keeps its own hints for this
 * object, unlinked from old candidates (a fixed object is redefined by its
 * Box instead). Null when the object has nothing that carries over.
 */
export function shareObjectDefinition(
  prompts: SegmentationPrompt[],
  object: import("./segmentation-api").ConfirmedSegmentationObject,
): SegmentationPrompt[] | null {
  const id = object.object_id;
  const ofObject = (p: SegmentationPrompt) => (p.object_id ?? 1) === id;
  // An engine object (robot body, keep model) is its one prompt; it applies to
  // every episode as is.
  const robot = object.prompts.find(isEnginePrompt);
  if (robot) {
    return [
      ...prompts.filter((p) => !ofObject(p)),
      { ...robot, object_id: id, frame_index: 0, target: object.target },
    ];
  }
  const semantic = object.prompts.find((p) => p.text.trim());
  const tracking = object.prompts.find((p) => p.tracking)?.tracking ?? null;
  const autoSelect = semantic?.auto_select ?? null;
  // The engine takes the Box of the object's text prompt, else the first Box.
  const fixedBox =
    tracking === "fixed"
      ? (semantic?.box ?? object.prompts.find((p) => p.box)?.box ?? null)
      : null;
  if (!semantic && !fixedBox) return null;
  const existingText = prompts.find((p) => ofObject(p) && p.text.trim());
  const shared: SegmentationPrompt[] = [
    {
      object_id: id,
      frame_index: fixedBox ? 0 : (existingText?.frame_index ?? 0),
      target: object.target,
      text: semantic?.text ?? "",
      confidence_threshold: semantic?.confidence_threshold ?? null,
      selected_candidates: [],
      member_candidate_id: null,
      points: [],
      box: fixedBox,
      anchor_sha256: null,
      tracking,
      auto_select: autoSelect,
    },
  ];
  const kept = fixedBox
    ? []
    : prompts
        .filter((p) => ofObject(p) && !p.text.trim() && !p.anchor_sha256)
        .map((p) => ({
          ...p,
          target: object.target,
          member_candidate_id: null,
          tracking,
        }));
  return [...prompts.filter((p) => !ofObject(p)), ...shared, ...kept];
}

/**
 * `base` with one object's prompts and corrections taken from `edit` (its
 * unsaved edit, an undo step or a resumed browser copy); the other objects
 * stay as they are in `base`.
 */
export function withObjectEdit(
  base: SegmentationDraft,
  edit: Pick<SegmentationDraft, "prompts" | "corrections">,
  objectId: number,
): SegmentationDraft {
  const mine = (item: { object_id?: number }) =>
    (item.object_id ?? 1) === objectId;
  return {
    ...base,
    prompts: [
      ...base.prompts.filter((item) => !mine(item)),
      ...edit.prompts.filter(mine),
    ],
    corrections: [
      ...base.corrections.filter((item) => !mine(item)),
      ...edit.corrections.filter(mine),
    ],
  };
}

/**
 * A left-behind edit of object `objectId` (in `draft`) taken up again, with
 * the confirmed masks its saved object got since (`saved`, from a sample's
 * 「이 마스크로 확정」) put into it as a confirm puts one into the edit that is
 * open (anchorObject: the mask replaces the chosen candidates on its frame;
 * points, Box, brush strokes and the name stay). Otherwise saving the edit
 * would remove the confirmed mask without a word. A mask
 * the edit already holds is left as it is. `frames` are the frames of the
 * masks put in.
 */
export function withSavedConfirmedMasks(
  draft: SegmentationDraft,
  saved:
    | Pick<
        import("./segmentation-api").ConfirmedSegmentationObject,
        "prompts" | "target"
      >
    | undefined,
  objectId: number,
): { draft: SegmentationDraft; frames: number[] } {
  const mine = (item: { object_id?: number }) =>
    (item.object_id ?? 1) === objectId;
  const held = new Set(
    draft.prompts
      .filter((p) => mine(p) && p.anchor_sha256)
      .map((p) => p.anchor_sha256),
  );
  let next = draft;
  const frames: number[] = [];
  for (const prompt of saved?.prompts ?? []) {
    const digest = prompt.anchor_sha256;
    if (!digest || held.has(digest)) continue;
    const target =
      next.prompts.find(mine)?.target ?? prompt.target ?? saved?.target;
    next = anchorObject(
      next,
      objectId,
      target ?? "protect",
      prompt.frame_index,
      digest,
    );
    frames.push(prompt.frame_index);
  }
  return { draft: next, frames };
}

/** Whether `draft` holds any prompt or correction of object `objectId`. */
export function draftHasObject(
  draft: Pick<SegmentationDraft, "prompts" | "corrections">,
  objectId: number,
): boolean {
  const mine = (item: { object_id?: number }) =>
    (item.object_id ?? 1) === objectId;
  return draft.prompts.some(mine) || draft.corrections.some(mine);
}

/**
 * The draft once stale objects are kept on the current source: `opened`,
 * what a load opens now. An edit of `objectId` with prompts or corrections of
 * its own (kept through a save conflict) stays on top of it; the empty edit a
 * stale load leaves open does not, and `keepsEdit` false says to close it.
 */
export function reboundDraft(
  opened: SegmentationDraft,
  current: SegmentationDraft,
  objectId: number,
  editing: boolean,
): { draft: SegmentationDraft; keepsEdit: boolean } {
  const keepsEdit = editing && draftHasObject(current, objectId);
  return {
    draft: keepsEdit ? withObjectEdit(opened, current, objectId) : opened,
    keepsEdit,
  };
}

/**
 * Frames where each object has hints of its own (points, Box, brush strokes,
 * its Instruction's detection frame, a confirmed mask), by object id, sorted.
 */
export function objectHintFrames(
  draft: Pick<SegmentationDraft, "prompts" | "corrections">,
): Map<number, number[]> {
  const frames = new Map<number, Set<number>>();
  const add = (objectId: number, frame: number) =>
    frames.set(objectId, (frames.get(objectId) ?? new Set()).add(frame));
  for (const prompt of draft.prompts)
    if (
      !isEnginePrompt(prompt) &&
      (prompt.points.length > 0 ||
        !!prompt.box ||
        !!prompt.text.trim() ||
        !!prompt.anchor_sha256)
    )
      add(prompt.object_id ?? 1, prompt.frame_index);
  for (const correction of draft.corrections)
    if (correction.points.length > 0)
      add(correction.object_id ?? 1, correction.frame_index);
  return new Map(
    [...frames].map(([id, set]) => [id, [...set].sort((a, b) => a - b)]),
  );
}

/** A saved object at a glance (its chip): hint frames and a confirmed mask. */
export function objectChipFacts(
  object: import("./segmentation-api").ConfirmedSegmentationObject,
): { hintFrames: number; confirmedMask: boolean } {
  return {
    hintFrames: objectHintFrames(object).get(object.object_id)?.length ?? 0,
    confirmedMask: object.prompts.some((p) => !!p.anchor_sha256),
  };
}

/**
 * A copy of a saved object as object `objectId`: its 남김/제거, Instruction,
 * settings and hints. What ties the hints to the original (chosen
 * candidates, hints for one candidate of a group, confirmed masks) is left
 * out: the copy picks its own. Null for a robot body object (one per camera).
 */
export function duplicateObject(
  object: import("./segmentation-api").ConfirmedSegmentationObject,
  objectId: number,
): import("./segmentation-api").ConfirmedSegmentationObject | null {
  if (object.prompts.some(isEnginePrompt)) return null;
  return {
    object_id: objectId,
    name: `${object.name.slice(0, 117)} 사본`,
    target: object.target,
    prompts: object.prompts
      .filter((p) => !p.member_candidate_id)
      .map((p) => ({
        ...p,
        object_id: objectId,
        selected_candidates: [],
        member_candidate_id: null,
        anchor_sha256: null,
      }))
      .filter((p) => !!p.text.trim() || p.points.length > 0 || p.box !== null),
    corrections: object.corrections
      .filter((c) => !c.member_candidate_id)
      .map((c) => ({ ...c, object_id: objectId, member_candidate_id: null })),
  };
}

export type WorkspaceUsage = {
  prompts: number;
  /**
   * Objects with brush strokes only. Applying them (a preview or a batch)
   * adds one prompt each, a seed point, against the same 32 (the server's
   * `seed_brush_objects`); saving does not count them.
   */
  brushOnly: number;
  corrections: number;
  /** Size of the objects as sent (UTF-8 JSON). */
  bytes: number;
};

/** What saving `objects` uses of the per-camera limits. */
export function workspaceUsage(
  objects: import("./segmentation-api").ConfirmedSegmentationObject[],
): WorkspaceUsage {
  return {
    prompts: objects.reduce((sum, item) => sum + item.prompts.length, 0),
    brushOnly: objects.filter(
      (item) =>
        !item.prompts.length &&
        item.corrections.some((c) => c.operation !== "erase"),
    ).length,
    corrections: objects.reduce(
      (sum, item) => sum + item.corrections.length,
      0,
    ),
    bytes: new TextEncoder().encode(JSON.stringify(objects)).length,
  };
}

/**
 * "over": a save is refused; "apply": it is saved, but applying is refused
 * (the brush-only objects' prompts take it past 32); "near": 90 % of a limit
 * or more, applying included.
 */
export function workspaceUsageLevel(
  usage: WorkspaceUsage,
): "ok" | "near" | "apply" | "over" {
  const shares = [
    usage.prompts / WORKSPACE_LIMITS.prompts,
    usage.corrections / WORKSPACE_LIMITS.corrections,
    usage.bytes / WORKSPACE_LIMITS.bytes,
  ];
  const applied = (usage.prompts + usage.brushOnly) / WORKSPACE_LIMITS.prompts;
  if (shares.some((share) => share > 1)) return "over";
  if (applied > 1) return "apply";
  return [...shares, applied].some((share) => share >= 0.9) ? "near" : "ok";
}

/**
 * MiB with two decimals, rounded away from the limit: "1.00" is never a size
 * just over it (refused) or just under it (taken).
 */
function mebibytes(bytes: number): string {
  // Exact: an integer over a power of two.
  const hundredths = (bytes * 100) / WORKSPACE_LIMITS.bytes;
  const rounded =
    bytes > WORKSPACE_LIMITS.bytes
      ? Math.ceil(hundredths)
      : Math.floor(hundredths);
  return (rounded / 100).toFixed(2);
}

/**
 * "지시 n/32 · 보정 n/100", with what applying counts when brush-only objects
 * add prompts, and the size once it is half the limit.
 */
export function workspaceUsageText(usage: WorkspaceUsage): string {
  return [
    `지시 ${usage.prompts}/${WORKSPACE_LIMITS.prompts}` +
      (usage.brushOnly ? ` (적용 때 ${usage.prompts + usage.brushOnly})` : ""),
    `보정 ${usage.corrections}/${WORKSPACE_LIMITS.corrections}`,
    ...(usage.bytes >= WORKSPACE_LIMITS.bytes / 2
      ? [`용량 ${mebibytes(usage.bytes)}/1 MiB`]
      : []),
  ].join(" · ");
}

/** Why the server would refuse to save `usage`, in words, or null. */
export function workspaceLimitProblem(usage: WorkspaceUsage): string | null {
  if (
    usage.prompts > WORKSPACE_LIMITS.prompts ||
    usage.corrections > WORKSPACE_LIMITS.corrections
  )
    return `지시 개수가 처리 한도를 넘어 저장할 수 없습니다: 지시 ${usage.prompts}/${WORKSPACE_LIMITS.prompts}개 · 보정 ${usage.corrections}/${WORKSPACE_LIMITS.corrections}개 (이 에피소드·카메라의 모든 객체 합계). 필요 없는 프레임의 점·Box나 브러시를 지운 뒤 저장하세요.`;
  if (usage.bytes > WORKSPACE_LIMITS.bytes)
    return `객체 설정이 1 MiB를 넘어 저장할 수 없습니다 (지금 ${mebibytes(usage.bytes)} MiB). 긴 브러시 획을 줄이세요.`;
  return null;
}

/** The closest of `frames` before (-1) or after (+1) `frame`, or null. */
export function adjacentHintFrame(
  frames: readonly number[],
  frame: number,
  direction: 1 | -1,
): number | null {
  let best: number | null = null;
  for (const value of frames)
    if (
      direction > 0
        ? value > frame && (best === null || value < best)
        : value < frame && (best === null || value > best)
    )
      best = value;
  return best;
}

/** Where a saved object still applies on the other episodes of a batch. */
export type ObjectCarry = "robot" | "text" | "fixed" | "episode";

/**
 * The batch rule for a camera that finds objects again by text (every wrist
 * camera, and a fixed camera unless step 2 confirms the same setup), as in
 * the server's `_instantiate_camera`: a robot body object carries as it is, an
 * Instruction is detected again, a fixed object keeps its Box (or text); an
 * object made only of points, Box, brush or a confirmed mask stays on the
 * episode it was drawn on.
 */
export function objectCarry(
  object: import("./segmentation-api").ConfirmedSegmentationObject,
): ObjectCarry {
  if (object.prompts.some(isEnginePrompt)) return "robot";
  const fixed = object.prompts.some((p) => p.tracking === "fixed");
  if (fixed && object.prompts.some((p) => !!p.box || !!p.text.trim()))
    return "fixed";
  return object.prompts.some((p) => p.text.trim()) ? "text" : "episode";
}

/**
 * Another camera's object as a new object here: its 남김/제거 and Instruction
 * (threshold, automatic choice, tracking unless fixed, whose Box is that
 * camera's region). Screen hints, picked candidates and confirmed masks stay
 * with their camera. Null when there is no Instruction to bring.
 */
export function importedObjectPrompt(
  object: import("./segmentation-api").ConfirmedSegmentationObject,
  objectId: number,
  frameIndex: number,
): SegmentationPrompt | null {
  if (object.prompts.some(isEnginePrompt)) return null;
  const semantic = object.prompts.find((p) => p.text.trim());
  if (!semantic) return null;
  const tracking = object.prompts.find((p) => p.tracking)?.tracking ?? null;
  return {
    object_id: objectId,
    frame_index: frameIndex,
    target: object.target,
    text: semantic.text,
    confidence_threshold:
      semantic.confidence_threshold ?? STORED_INSTRUCTION_THRESHOLD,
    selected_candidates: [],
    member_candidate_id: null,
    points: [],
    box: null,
    anchor_sha256: null,
    tracking: tracking === "fixed" ? null : tracking,
    auto_select: semantic.auto_select ?? null,
  };
}

/** Another episode's brush strokes for the shared object follow its new 남기기/제거하기. */
export function shareObjectCorrections(
  corrections: SegmentationCorrection[],
  object: import("./segmentation-api").ConfirmedSegmentationObject,
): SegmentationCorrection[] {
  return corrections.map((correction) =>
    (correction.object_id ?? 1) === object.object_id &&
    correction.target !== object.target
      ? { ...correction, target: object.target }
      : correction,
  );
}

// ---------------------------------------------------------------------------
// Robot body objects: one prompt per object, masks from the robot state.

export function isRobotPrompt(prompt: SegmentationPrompt): boolean {
  return prompt.source === "robot_body";
}

/**
 * An engine prompt: the object's masks come from the robot state or a trained
 * keep model, not from SAM hints. Such an object is that one prompt.
 */
export function isEnginePrompt(prompt: SegmentationPrompt): boolean {
  return prompt.source === "robot_body" || prompt.source === "keep_model";
}

export function isEngineObject(
  draft: SegmentationDraft,
  objectId: number,
): boolean {
  return draft.prompts.some(
    (p) => (p.object_id ?? 1) === objectId && isEnginePrompt(p),
  );
}

export function isKeepModelObject(
  draft: SegmentationDraft,
  objectId: number,
): boolean {
  return draft.prompts.some(
    (p) => (p.object_id ?? 1) === objectId && p.source === "keep_model",
  );
}

export function isRobotObject(
  draft: SegmentationDraft,
  objectId: number,
): boolean {
  return draft.prompts.some(
    (p) => (p.object_id ?? 1) === objectId && isRobotPrompt(p),
  );
}

export function robotRefOf(
  draft: SegmentationDraft,
  objectId: number,
): import("./segmentation-api").RobotBodyRef | null {
  return (
    draft.prompts.find(
      (p) => (p.object_id ?? 1) === objectId && isRobotPrompt(p),
    )?.robot ?? null
  );
}

export function robotBodyPrompt(
  objectId: number,
  robot: import("./segmentation-api").RobotBodyRef,
): SegmentationPrompt {
  return {
    object_id: objectId,
    frame_index: 0,
    target: "protect",
    text: "",
    points: [],
    box: null,
    source: "robot_body",
    robot,
  };
}

/**
 * Make `objectId` a robot body object (replacing any SAM hints and brushes of
 * that object), or remove its robot prompt when `robot` is null.
 */
export function setRobotObject(
  draft: SegmentationDraft,
  objectId: number,
  robot: import("./segmentation-api").RobotBodyRef | null,
): SegmentationDraft {
  const others = (item: { object_id?: number }) =>
    (item.object_id ?? 1) !== objectId;
  return {
    ...draft,
    prompts: [
      ...draft.prompts.filter(others),
      ...(robot ? [robotBodyPrompt(objectId, robot)] : []),
    ],
    corrections: draft.corrections.filter(others),
  };
}

/** What matching cameras to roles reads of a robot profile (the 3D view's profile has the same two). */
export type RobotRoleNames = Pick<
  import("./segmentation-api").RobotBodyProfile,
  "roles" | "role_name_patterns"
>;

/** The camera role a video key most likely plays, by the profile's name patterns. */
export function defaultRobotRole(
  videoKey: string,
  profile: RobotRoleNames | null,
): import("./segmentation-api").RobotBodyRole | null {
  if (!profile) return null;
  const name = videoKey.split(".").pop()?.toLowerCase() ?? "";
  for (const role of profile.roles) {
    const patterns = profile.role_name_patterns[role] ?? [];
    if (patterns.some((pattern) => name.includes(pattern))) return role;
  }
  return null;
}

/** Default role → video key assignment for a dataset's cameras. */
export function defaultRobotCameras(
  videoKeys: string[],
  profile: RobotRoleNames | null,
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  const taken = new Set<string>();
  for (const role of profile?.roles ?? []) {
    result[role] = null;
    for (const key of videoKeys) {
      if (!taken.has(key) && defaultRobotRole(key, profile) === role) {
        result[role] = key;
        taken.add(key);
        break;
      }
    }
  }
  return result;
}
