// A batch of nine items (three episodes, three cameras) as the server sends
// it, cut to the fields the review list reads: approval, signal counts per
// reason and the number of objects with missing-object ranges. Every row
// finished; none is edited.
import type {
  SegmentationBatchItem,
  SegmentationPreviewResult,
} from "../segmentation-api";

type Signal = NonNullable<SegmentationPreviewResult["review_signals"]>[number];

/** Episode 47 · right: its 22 signals as the server sends them. */
export const SIGNALS_47_RIGHT: Signal[] = [
  { frame_index: 0, object_id: 3, reason: "candidate_fallback" },
  { frame_index: 192, object_id: 4, reason: "candidate_fallback" },
  { frame_index: 192, object_id: 6, reason: "candidate_fallback" },
  { frame_index: 248, object_id: 8, reason: "candidate_fallback" },
  { frame_index: 162, object_id: 9, reason: "candidate_fallback" },
  { frame_index: 162, object_id: 10, reason: "candidate_fallback" },
  { frame_index: 192, iou: 0.006, object_id: 4, reason: "anchor_mismatch" },
  { frame_index: 162, iou: 0.123, object_id: 10, reason: "anchor_mismatch" },
  { candidate_id: "2-9", frame_index: 360, reason: "reentry" },
  { candidate_id: "2-10", frame_index: 401, reason: "reentry" },
  { candidate_id: "2-8", frame_index: 0, reason: "reentry" },
  { candidate_id: "5-11", frame_index: 0, reason: "reentry" },
  { candidate_id: "7-19", frame_index: 110, reason: "reentry" },
  { candidate_id: "7-30", frame_index: 155, reason: "reentry" },
  { frame_index: 99, missing_frames: 601, object_id: 2, reason: "object_gap" },
  { frame_index: 61, missing_frames: 899, object_id: 3, reason: "object_gap" },
  { frame_index: 0, missing_frames: 831, object_id: 4, reason: "object_gap" },
  { frame_index: 230, missing_frames: 343, object_id: 5, reason: "object_gap" },
  { frame_index: 259, missing_frames: 676, object_id: 6, reason: "object_gap" },
  { frame_index: 0, missing_frames: 839, object_id: 7, reason: "object_gap" },
  { frame_index: 0, missing_frames: 869, object_id: 8, reason: "object_gap" },
  { frame_index: 0, missing_frames: 432, object_id: 10, reason: "object_gap" },
];

/** Episode 47 · right's object names (its workspace). */
export const NAMES_47_RIGHT: Record<number, string> = {
  1: "로봇 몸체",
  2: "board",
  3: "cable",
  4: "tray",
  5: "cable3",
  6: "cable2",
  7: "mat",
  8: "tray2",
  9: "cable4",
  10: "tray3",
};

/** Episode 12 · right's 61 signals: [reason, frame, object or candidate, extra]. */
const COMPACT_12_RIGHT: Array<
  [string, number, number | string | null, number?]
> = [
  ["candidate_fallback", 234, 2],
  ["candidate_fallback", 0, 3],
  ["candidate_fallback", 599, 11],
  ["candidate_fallback", 916, 18],
  ["candidate_fallback", 122, 22],
  ["anchor_mismatch", 137, 19, 0.618],
  ["reentry", 957, "4-15"],
  ["reentry", 420, "5-7"],
  ["reentry", 471, "5-8"],
  ["reentry", 483, "5-9"],
  ["reentry", 0, "6-11"],
  ["reentry", 140, "6-12"],
  ["reentry", 321, "6-14"],
  ["reentry", 24, "6-16"],
  ["reentry", 0, "6-20"],
  ["reentry", 285, "6-22"],
  ["reentry", 0, "7-13"],
  ["reentry", 0, "7-15"],
  ["reentry", 511, "8-5"],
  ["reentry", 0, "10-14"],
  ["reentry", 0, "10-15"],
  ["reentry", 310, "13-3"],
  ["reentry", 244, "13-1"],
  ["reentry", 323, "15-9"],
  ["reentry", 0, "16-2"],
  ["reentry", 736, "16-4"],
  ["reentry", 722, "16-5"],
  ["reentry", 0, "17-16"],
  ["reentry", 427, "17-28"],
  ["reentry", 342, "17-15"],
  ["reentry", 0, "19-13"],
  ["reentry", 0, "19-14"],
  ["reentry", 0, "19-15"],
  ["reentry", 0, "21-10"],
  ["object_gap", 0, 2, 468],
  ["object_gap", 333, 3, 702],
  ["object_gap", 0, 4, 676],
  ["object_gap", 312, 5, 699],
  ["object_gap", 769, 6, 222],
  ["object_gap", 332, 7, 356],
  ["object_gap", 0, 8, 673],
  ["object_gap", 0, 9, 775],
  ["object_gap", 333, 10, 584],
  ["object_gap", 658, 11, 377],
  ["object_gap", 0, 12, 703],
  ["object_gap", 0, 13, 632],
  ["object_gap", 0, 14, 752],
  ["object_gap", 0, 15, 630],
  ["object_gap", 324, 16, 546],
  ["object_gap", 333, 17, 293],
  ["object_gap", 0, 18, 768],
  ["object_gap", 333, 19, 569],
  ["object_gap", 0, 20, 849],
  ["object_gap", 9, 21, 706],
  ["object_gap", 25, 22, 889],
  ["abrupt_area_change", 344, null],
  ["abrupt_area_change", 345, null],
  ["abrupt_area_change", 351, null],
  ["abrupt_area_change", 962, null],
  ["abrupt_area_change", 964, null],
  ["abrupt_area_change", 987, null],
];

export const SIGNALS_12_RIGHT: Signal[] = COMPACT_12_RIGHT.map(
  ([reason, frame, ref, extra]) =>
    ({
      frame_index: frame,
      reason,
      ...(typeof ref === "string" ? { candidate_id: ref } : {}),
      ...(typeof ref === "number" ? { object_id: ref } : {}),
      ...(reason === "object_gap" ? { missing_frames: extra } : {}),
      ...(reason === "anchor_mismatch" ? { iou: extra } : {}),
    }) as Signal,
);

type Row = {
  id: string;
  episode: number;
  camera: "front" | "right" | "left";
  approved: boolean;
  signals: Record<string, number>;
  gaps: number;
};

const ROWS: Row[] = [
  {
    id: "12-front",
    episode: 12,
    camera: "front",
    approved: true,
    gaps: 6,
    signals: { candidate_fallback: 1, reentry: 2, object_gap: 6 },
  },
  {
    id: "12-right",
    episode: 12,
    camera: "right",
    approved: true,
    gaps: 21,
    signals: {
      candidate_fallback: 5,
      anchor_mismatch: 1,
      reentry: 28,
      object_gap: 21,
      abrupt_area_change: 6,
    },
  },
  {
    id: "12-left",
    episode: 12,
    camera: "left",
    approved: true,
    gaps: 16,
    signals: { candidate_fallback: 1, reentry: 32, object_gap: 16 },
  },
  {
    id: "47-front",
    episode: 47,
    camera: "front",
    approved: true,
    gaps: 3,
    signals: { candidate_fallback: 1, object_gap: 3 },
  },
  {
    id: "47-right",
    episode: 47,
    camera: "right",
    approved: false,
    gaps: 8,
    signals: {
      candidate_fallback: 6,
      anchor_mismatch: 2,
      reentry: 6,
      object_gap: 8,
    },
  },
  {
    id: "47-left",
    episode: 47,
    camera: "left",
    approved: false,
    gaps: 9,
    signals: { object_gap: 9, abrupt_area_change: 6 },
  },
  {
    id: "82-front",
    episode: 82,
    camera: "front",
    approved: false,
    gaps: 6,
    signals: { object_gap: 6 },
  },
  {
    id: "82-right",
    episode: 82,
    camera: "right",
    approved: false,
    gaps: 8,
    signals: { object_gap: 8, abrupt_area_change: 4 },
  },
  {
    id: "82-left",
    episode: 82,
    camera: "left",
    approved: false,
    gaps: 10,
    signals: { object_gap: 10, abrupt_area_change: 1 },
  },
];

/** Signals with the given counts per reason (frames in order, for the list). */
function signalsOf(counts: Record<string, number>): Signal[] {
  return Object.entries(counts).flatMap(([reason, count]) =>
    Array.from(
      { length: count },
      (_, index) => ({ frame_index: index, reason }) as Signal,
    ),
  );
}

/** The nine rows in batch order, as the full batch read carries them. */
export function reviewBatchItems(): SegmentationBatchItem[] {
  return ROWS.map((row) => ({
    id: row.id,
    episode_index: row.episode,
    video_key: `observation.images.${row.camera}`,
    preview_id: `p-${row.id}`,
    job_status: "succeeded",
    review_status: row.approved ? "approved" : "pending",
    result: {
      preview_id: `p-${row.id}`,
      recipe_hash: "h",
      fingerprint: "f",
      frame_count: 1035,
      model: "SAM 3.1",
      review_blocked: false,
      selection_required: false,
      review_signals:
        row.id === "47-right" ? SIGNALS_47_RIGHT : signalsOf(row.signals),
      object_coverage: Array.from({ length: row.gaps }, (_, index) => ({
        object_id: index + 2,
        frame_count: 1035,
        visible_frames: 1000,
        missing_ranges: [[100, 134]] as Array<[number, number]>,
      })),
    } as SegmentationPreviewResult,
  }));
}
