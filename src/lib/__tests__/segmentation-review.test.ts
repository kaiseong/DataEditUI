import { describe, expect, test } from "bun:test";
import type {
  SegmentationBatch,
  SegmentationBatchItem,
  SegmentationPreviewResult,
  SegmentationSourceChange,
} from "../segmentation-api";
import {
  adjacentItem,
  adjacentShownItem,
  approvedEpisodeCount,
  batchItemAwaitingReview,
  batchItemBulkApprovable,
  batchItemCleanWaiting,
  batchItemError,
  batchItemMatches,
  batchItemNeedsDispatch,
  batchItemRerunnable,
  batchItemSignalBadges,
  batchItemSignalMatches,
  batchItemSignals,
  batchItemStatus,
  batchItemTone,
  batchListRow,
  batchOptionLabel,
  batchOutcomeText,
  batchPlan,
  batchRowSummary,
  batchSourceChanged,
  batchStartBlocker,
  defaultSegmentationOutputName,
  episodeCoverage,
  episodesPerBatch,
  isTypingTarget,
  localTimeText,
  newestUnfinishedBatch,
  nextUncoveredEpisodes,
  orderBatchItems,
  parseEpisodeRanges,
  randomEpisodes,
  REVIEW_SIGNAL_LABELS,
  REVIEW_SIGNAL_MEANINGS,
  REVIEW_SIGNAL_ORDER,
  reviewShortcut,
  reviewSignalGroups,
  sourceChangeFiles,
  sourceChangeLines,
  workspaceImpactText,
} from "../segmentation-review";
import { reviewBatchItems, SIGNALS_47_RIGHT } from "./review-batch-fixture";

const result: SegmentationPreviewResult = {
  preview_id: "p",
  recipe_hash: "h",
  fingerprint: "f",
  frame_count: 10,
  model: "SAM 3.1",
  review_signals: [],
};

const item = (
  overrides: Partial<SegmentationBatchItem> = {},
): SegmentationBatchItem => ({
  id: "i",
  episode_index: 0,
  video_key: "observation.images.front",
  preview_id: "p",
  job_status: "succeeded",
  review_status: "pending",
  result,
  ...overrides,
});

describe("batch plan", () => {
  test("a selection past 256 videos splits into whole-episode batches", () => {
    expect(episodesPerBatch(3)).toBe(85);
    expect(batchPlan(85, 3)).toEqual({
      items: 255,
      batches: 1,
      perBatch: 85,
      tooLarge: false,
    });
    // 2,000 episodes x 3 cameras: 24 batches of 85 episodes (the last 45).
    expect(batchPlan(2000, 3)).toEqual({
      items: 6000,
      batches: 24,
      perBatch: 85,
      tooLarge: false,
    });
    expect(batchPlan(64 * 85 + 1, 3).tooLarge).toBe(true);
    expect(batchPlan(0, 3).batches).toBe(0);
  });
});

describe("review row status", () => {
  test("queues, registration and errors read as words", () => {
    expect(batchItemStatus(item({ job_status: "queued" }))).toBe("GPU 대기");
    expect(
      batchItemStatus(item({ job_status: "queued", queue_name: "io" })),
    ).toBe("작업 대기");
    // A re-render from saved masks waits for its own io worker, not the GPU.
    expect(
      batchItemStatus(
        item({ job_status: "queued", queue_name: "io-rerender" }),
      ),
    ).toBe("작업 대기");
    expect(
      batchItemStatus(
        item({ job_status: "queued", error_code: "queue_unavailable" }),
      ),
    ).toBe("대기열 미등록");
    expect(batchItemStatus(item({ job_status: "cancelled" }))).toBe("중지됨");
    expect(batchItemStatus(item({ job_status: "interrupted" }))).toContain(
      "중단됨",
    );
    expect(batchItemStatus(item(), true)).toContain("수정됨");
    expect(batchItemStatus(item({ review_status: "approved" }))).toBe("승인됨");
    expect(batchItemStatus(item({ job_status: "mystery" }))).toBe(
      "상태 확인 필요",
    );
  });

  test("the status tone follows the status words", () => {
    expect(batchItemTone(item({ review_status: "approved" }))).toBe("ok");
    expect(batchItemTone(item())).toBe("neutral");
    expect(batchItemTone(item(), true)).toBe("warn");
    // An edited approved row needs a new preview first.
    expect(batchItemTone(item({ review_status: "approved" }), true)).toBe(
      "warn",
    );
    expect(
      batchItemTone(item({ result: { ...result, review_blocked: true } })),
    ).toBe("warn");
    expect(
      batchItemTone(item({ result: { ...result, selection_required: true } })),
    ).toBe("warn");
    expect(batchItemTone(item({ job_status: "failed" }))).toBe("danger");
    expect(batchItemTone(item({ job_status: "interrupted" }))).toBe("danger");
    expect(batchItemTone(item({ job_status: "cancelled" }))).toBe("neutral");
    expect(batchItemTone(item({ job_status: "running" }))).toBe("active");
    expect(batchItemTone(item({ job_status: "queued" }))).toBe("neutral");
    expect(
      batchItemTone(
        item({ job_status: "queued", error_code: "queue_unavailable" }),
      ),
    ).toBe("warn");
    expect(batchItemTone(item({ job_status: "pending" }))).toBe("neutral");
    expect(
      batchItemTone(
        item({ job_status: "pending", dispatch_error: "등록하지 못했습니다." }),
      ),
    ).toBe("danger");
    expect(batchItemTone(item({ job_status: "mystery" }))).toBe("warn");
  });

  test("error codes become a cause and an action", () => {
    expect(
      batchItemError(
        item({ job_status: "failed", error_code: "gpu_out_of_memory" }),
      ),
    ).toContain("GPU 메모리");
    expect(
      batchItemError(
        item({
          job_status: "failed",
          error_code: "segmentation_guidance",
          error_message: "객체 1: 후보가 없습니다.",
        }),
      ),
    ).toBe("객체 지정 보정 필요 · 객체 1: 후보가 없습니다.");
    expect(
      batchItemError(
        item({
          job_status: "interrupted",
          error_code: "finalization_outcome_uncertain",
        }),
      ),
    ).toContain("다시 실행");
    expect(
      batchItemError(
        item({ job_status: "queued", error_code: "queue_unavailable" }),
      ),
    ).toContain("대기열 등록 재시도");
    expect(
      batchItemError(
        item({ job_status: "pending", dispatch_error: "등록하지 못했습니다." }),
      ),
    ).toBe("등록하지 못했습니다.");
    expect(batchItemError(item())).toBeNull();
    // A lost worker: retried by the server only while the item still waits.
    expect(
      batchItemError(item({ job_status: "failed", error_code: "worker_lost" })),
    ).toContain("자동으로 다시 시도하지 않으니 다시 실행하세요");
    expect(
      batchItemError(item({ job_status: "queued", error_code: "worker_lost" })),
    ).toContain("자동으로 다시 시도하고");
  });

  test("rerun, dispatch and filters", () => {
    expect(batchItemRerunnable(item({ job_status: "failed" }))).toBe(true);
    expect(batchItemRerunnable(item({ job_status: "interrupted" }))).toBe(true);
    expect(
      batchItemRerunnable(
        item({ job_status: "failed", error_code: "segmentation_guidance" }),
      ),
    ).toBe(false);
    expect(batchItemRerunnable(item())).toBe(false);
    expect(batchItemNeedsDispatch(item({ job_status: "pending" }))).toBe(true);
    expect(batchItemNeedsDispatch(item({ job_status: "queued" }))).toBe(false);

    const waiting = item();
    const approved = item({ review_status: "approved" });
    const failed = item({ job_status: "failed" });
    expect(batchItemMatches(waiting, false, "review")).toBe(true);
    expect(batchItemMatches(waiting, true, "review")).toBe(false);
    expect(batchItemMatches(waiting, true, "attention")).toBe(true);
    expect(batchItemMatches(approved, false, "approved")).toBe(true);
    expect(batchItemMatches(failed, false, "attention")).toBe(true);
    expect(
      batchItemMatches(item({ job_status: "queued" }), false, "working"),
    ).toBe(true);
    expect(
      batchItemMatches(item({ job_status: "cancelled" }), false, "stopped"),
    ).toBe(true);
  });

  test("only signal-free finished previews are approved in bulk", () => {
    expect(batchItemBulkApprovable(item(), false)).toBe(true);
    expect(batchItemBulkApprovable(item(), true)).toBe(false);
    // A summary result carries no signals: unknown is not "none".
    expect(
      batchItemBulkApprovable(
        item({ result: { ...result, review_signals: undefined } }),
        false,
      ),
    ).toBe(false);
    expect(
      batchItemBulkApprovable(
        item({
          result: {
            ...result,
            review_signals: [{ frame_index: 3, reason: "area_jump" }],
          } as SegmentationPreviewResult,
        }),
        false,
      ),
    ).toBe(false);
    expect(
      batchItemBulkApprovable(
        item({ result: { ...result, warnings: ["확인"] } }),
        false,
      ),
    ).toBe(false);
    expect(
      batchItemBulkApprovable(item({ review_status: "approved" }), false),
    ).toBe(false);
  });
});

describe("review navigation", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];

  test("previous and next skip rows that are not accepted", () => {
    expect(adjacentItem(rows, "a", 1)?.id).toBe("b");
    expect(adjacentItem(rows, "a", 1, (row) => row.id !== "b")?.id).toBe("c");
    expect(adjacentItem(rows, "a", -1)).toBeNull();
    expect(adjacentItem(rows, "c", 1)).toBeNull();
    // A row filtered out of view starts from the edge.
    expect(adjacentItem(rows, "z", 1)?.id).toBe("a");
    expect(adjacentItem(rows, "z", -1)?.id).toBe("c");
  });

  test("a row that left the view keeps its place in the whole list", () => {
    const order = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    // "b" was approved under "검토 대기" and is not shown.
    const shown = [order[0], order[2], order[3]];
    expect(adjacentShownItem(order, shown, "b", 1)?.id).toBe("c");
    expect(adjacentShownItem(order, shown, "b", -1)?.id).toBe("a");
    expect(
      adjacentShownItem(order, shown, "b", 1, (row) => row.id !== "c")?.id,
    ).toBe("d");
    // A shown row moves to its neighbour; an unknown row starts from the edge.
    expect(adjacentShownItem(order, shown, "c", 1)?.id).toBe("d");
    expect(adjacentShownItem(order, shown, "z", 1)?.id).toBe("a");
  });

  test("shortcuts use the physical key and leave fields alone", () => {
    const key = (code: string, key: string, target: unknown = null) => ({
      code,
      key,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      target: target as EventTarget | null,
    });
    expect(reviewShortcut(key("BracketRight", "]"))).toBe("next");
    expect(reviewShortcut(key("BracketLeft", "["))).toBe("previous");
    // Korean IME: key is the jamo, the code is still KeyA.
    expect(reviewShortcut(key("KeyA", "ㅁ"))).toBe("approve");
    expect(
      reviewShortcut(key("KeyA", "a", { tagName: "INPUT", type: "text" })),
    ).toBeNull();
    expect(
      reviewShortcut(key("KeyA", "a", { tagName: "INPUT", type: "checkbox" })),
    ).toBe("approve");
    expect(reviewShortcut({ ...key("KeyA", "a"), ctrlKey: true })).toBeNull();
    expect(reviewShortcut(key("KeyS", "s"))).toBeNull();
    expect(
      isTypingTarget({ tagName: "SELECT" } as unknown as EventTarget),
    ).toBe(true);
  });
});

describe("episode selection", () => {
  const all = Array.from({ length: 10 }, (_, index) => index);

  test("ranges and numbers, sorted and checked", () => {
    expect(parseEpisodeRanges("5-7, 1 ,3~4", all)).toEqual({
      episodes: [1, 3, 4, 5, 6, 7],
      error: null,
    });
    expect(parseEpisodeRanges("8 - 9", all).episodes).toEqual([8, 9]);
    expect(parseEpisodeRanges("7-5", all).error).toContain("끝이 시작보다");
    expect(parseEpisodeRanges("abc", all).error).toContain("'abc'");
    expect(parseEpisodeRanges("9-12", all).error).toContain("10");
    expect(parseEpisodeRanges("", all).error).toContain("입력");
    // A huge range is refused without walking it.
    expect(parseEpisodeRanges("0-99999999999", all).error).toContain(
      "없는 에피소드",
    );
  });

  test("coverage marks, next uncovered and random picks", () => {
    const coverage = { front: [0, 1, 2], left: [0, 1] };
    const marks = episodeCoverage(coverage, ["front", "left"]);
    expect(marks.get(0)).toBe("all");
    expect(marks.get(2)).toBe("some");
    expect(marks.has(3)).toBe(false);
    expect(episodeCoverage(coverage, ["front"]).get(2)).toBe("all");
    expect(episodeCoverage(coverage, []).get(2)).toBe("all");
    expect(nextUncoveredEpisodes(all, marks, 3)).toEqual([2, 3, 4]);
    let seed = 0;
    const picked = randomEpisodes(all, 4, () => (seed = (seed + 0.37) % 1));
    expect(picked).toHaveLength(4);
    expect(new Set(picked).size).toBe(4);
    expect([...picked].sort((a, b) => a - b)).toEqual(picked);
    expect(randomEpisodes(all, 50)).toEqual(all);
  });
});

describe("batch list and output", () => {
  test("rows read template, range, counts and group", () => {
    expect(
      batchRowSummary({
        id: "b",
        dataset_id: "d",
        fingerprint: "f",
        template_id: "t",
        ready_to_export: false,
        item_count: 255,
        approved_count: 10,
        template_name: "작업 영역",
        episode_min: 0,
        episode_max: 84,
        group_id: "g",
        group_index: 0,
        group_size: 25,
      }),
    ).toBe("작업 영역 · Ep 0–84 · 승인 10/255 · 그룹 내 묶음 1/25");
    // A whole batch (with its items) counts them.
    expect(
      batchRowSummary({
        id: "b",
        dataset_id: "d",
        fingerprint: "f",
        template_id: "t",
        ready_to_export: false,
        items: [item({ episode_index: 4 }), item({ episode_index: 2 })],
      }),
    ).toBe("Ep 2–4 · 승인 0/2");
    // A row without approval counts still says its size.
    expect(
      batchRowSummary({
        id: "b",
        dataset_id: "d",
        fingerprint: "f",
        template_id: "t",
        ready_to_export: false,
        item_count: 6,
      }),
    ).toBe("영상 6개");
  });

  test("a batch opened whole joins the list with the compact row's fields", () => {
    const groupBatches = [0, 1, 2].map((index) => ({
      id: `b${index}`,
      group_index: index,
      item_count: 3,
      approved_count: 0,
      episode_min: null,
      episode_max: null,
      episode_count: 2,
    }));
    const batch = {
      id: "b",
      dataset_id: "d",
      fingerprint: "f",
      template_id: "t",
      ready_to_export: false,
      created_at: "2026-11-12T05:31:00+00:00",
      template_snapshot: { name: "작업 영역" },
      video_keys: ["observation.images.front"],
      group_id: "g",
      group_index: 1,
      group: {
        id: "g",
        batches: groupBatches,
        item_count: 9,
        approved_count: 1,
        episode_count: 6,
        approved_episode_count: 0,
      },
      items: [
        item({ id: "1", episode_index: 7, review_status: "approved" }),
        item({ id: "2", episode_index: 3, job_status: "queued" }),
        item({ id: "3", episode_index: 7, job_status: "queued" }),
      ],
    };
    const row = batchListRow(batch);
    expect(row).toMatchObject({
      template_name: "작업 영역",
      item_count: 3,
      approved_count: 1,
      group_size: 3,
      episode_min: 3,
      episode_max: 7,
      episode_count: 2,
      status_counts: { succeeded: 1, queued: 2 },
    });
    // No `items`: the list keeps counts, not the whole batch.
    expect("items" in row).toBe(false);
    expect(batchRowSummary(row)).toBe(
      "작업 영역 · Ep 3–7 · 승인 1/3 · 그룹 내 묶음 2/3",
    );
    // A batch outside any group says no group.
    expect(
      batchRowSummary(
        batchListRow({ ...batch, group_id: null, group: undefined }),
      ),
    ).toBe("작업 영역 · Ep 3–7 · 승인 1/3");
  });

  test("options show the local creation time; the newest unfinished batch opens", () => {
    const row = (
      id: string,
      approved: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      dataset_id: "d",
      fingerprint: "f",
      template_id: "t",
      ready_to_export: false,
      item_count: 4,
      approved_count: approved,
      created_at: "2026-11-12T05:31:00+00:00",
      ...extra,
    });
    expect(localTimeText("2026-11-12T05:31:00+00:00", "Asia/Seoul")).toBe(
      "26. 11. 12. 오후 2:31",
    );
    expect(localTimeText(null)).toBeNull();
    expect(localTimeText("not a time")).toBeNull();
    expect(batchOptionLabel(row("b", 1), "Asia/Seoul")).toBe(
      "26. 11. 12. 오후 2:31 · 승인 1/4",
    );
    expect(
      batchOptionLabel({ ...row("0123456789", 1), created_at: undefined }),
    ).toBe("01234567 · 승인 1/4");
    // Rows come newest first: the first one with unapproved videos opens.
    expect(
      newestUnfinishedBatch([row("a", 4), row("b", 2), row("c", 0)])?.id,
    ).toBe("b");
    expect(newestUnfinishedBatch([row("a", 4)])).toBeNull();
    // In a group, its first unfinished batch opens.
    expect(
      newestUnfinishedBatch([
        row("g3", 0, { group_id: "g", group_index: 2 }),
        row("g2", 1, { group_id: "g", group_index: 1 }),
        row("g1", 4, { group_id: "g", group_index: 0 }),
      ])?.id,
    ).toBe("g2");
  });

  test("approved episodes need every camera approved", () => {
    expect(
      approvedEpisodeCount([
        item({ episode_index: 0, review_status: "approved" }),
        item({ episode_index: 0 }),
        item({ episode_index: 1, review_status: "approved" }),
      ]),
    ).toBe(1);
  });

  test("impact text and default names", () => {
    expect(
      workspaceImpactText({
        approved_items: 3,
        batches: 2,
        approved_previews: 1,
        preview_matches: false,
      }),
    ).toBe("작업 묶음 2개의 영상 승인 3건, 미리보기 승인 1건");
    expect(
      workspaceImpactText({
        approved_items: 0,
        batches: 0,
        approved_previews: 0,
        preview_matches: true,
      }),
    ).toBeNull();
    expect(defaultSegmentationOutputName("Pick_Place_demo", 0, 84)).toBe(
      "Pick_Place_demo-segmented-ep0-84",
    );
    expect(defaultSegmentationOutputName("Pick_Place_demo", 5, 5)).toBe(
      "Pick_Place_demo-segmented-ep5",
    );
    // Only allowed characters, starting and ending with a letter or digit.
    expect(defaultSegmentationOutputName("  로봇 데이터..v2 ", 1, 2)).toBe(
      "v2-segmented-ep1-2",
    );
    expect(defaultSegmentationOutputName("한글")).toBe("dataset-segmented");
    expect(
      defaultSegmentationOutputName("a".repeat(200), 1000, 1999).length,
    ).toBeLessThanOrEqual(96);
  });
});

describe("signals, order and outcome", () => {
  const signalled = item({
    id: "s",
    result: {
      ...result,
      review_signals: [
        { frame_index: 1, reason: "auto_selected" },
        { frame_index: 4, reason: "abrupt_area_change" },
        { frame_index: 9, reason: "abrupt_area_change" },
      ],
    },
  });
  // A summary poll carries counts only.
  const counted = item({
    id: "c",
    result: {
      selection_required: false,
      review_signal_counts: { reentry: 1 },
    } as unknown as SegmentationPreviewResult,
  });
  const clean = item({ id: "k" });

  test("signals read from full results or from summary counts", () => {
    expect(batchItemSignals(signalled)).toEqual({
      auto_selected: 1,
      abrupt_area_change: 2,
    });
    expect(batchItemSignals(counted)).toEqual({ reentry: 1 });
    expect(batchItemSignals(item({ job_status: "running" }))).toBeNull();
    // A result without signals or counts is unknown, not clean.
    expect(
      batchItemSignals(
        item({ result: { recipe_hash: "h" } as SegmentationPreviewResult }),
      ),
    ).toBeNull();
    expect(batchItemSignalBadges(signalled)).toEqual([
      { key: "abrupt_area_change", label: "면적 급변", count: 2 },
      { key: "auto_selected", label: "자동 선택", count: 1 },
    ]);
    expect(batchItemSignalBadges(clean)).toEqual([]);
  });

  test("the signal filter and the suspicious-first order", () => {
    expect(batchItemSignalMatches(signalled, false, "signals")).toBe(true);
    expect(batchItemSignalMatches(clean, false, "clean")).toBe(true);
    expect(batchItemSignalMatches(clean, false, "signals")).toBe(false);
    // An edited row has no current result: only "전체" shows it.
    expect(batchItemSignalMatches(signalled, true, "signals")).toBe(false);
    expect(batchItemSignalMatches(signalled, true, "all")).toBe(true);
    const approvedRow = item({ id: "a", review_status: "approved" });
    const failed = item({ id: "f", job_status: "failed" });
    const rows = [approvedRow, clean, counted, signalled, failed];
    expect(orderBatchItems(rows, "batch", () => false)).toEqual(rows);
    expect(
      orderBatchItems(rows, "suspicious", () => false).map((row) => row.id),
    ).toEqual(["f", "s", "c", "k", "a"]);
  });

  test("a running row shows its percent; the outcome counts what came of the batch", () => {
    expect(
      batchItemStatus(
        item({ job_status: "running", progress: { overall: 0.426 } }),
      ),
    ).toBe("마스크 생성 중 · 42%");
    expect(batchItemStatus(item({ job_status: "running" }))).toBe(
      "마스크 생성 중",
    );
    expect(
      batchOutcomeText(
        [
          clean,
          item({ id: "x", job_status: "failed" }),
          item({ id: "q", job_status: "queued" }),
          item({
            id: "m",
            result: {
              ...result,
              object_coverage: [
                {
                  object_id: 1,
                  visible_frames: 3,
                  missing_ranges: [[4, 6]],
                },
              ],
            } as SegmentationPreviewResult,
          }),
        ],
        () => false,
      ),
    ).toBe("성공 2 · 실패 1 · 진행·대기 1 — 확인 필요: 객체 누락 1");
    expect(batchOutcomeText([], () => false)).toBe("영상 없음");
  });

  test("the start button says why it is off", () => {
    const ready = {
      busy: false,
      preparing: false,
      modelConfigured: true,
      manualOnly: false,
      templateId: "t",
      episodes: 3,
      cameras: 1,
      legacySetupUnconfirmed: false,
    };
    expect(batchStartBlocker(ready)).toBeNull();
    expect(batchStartBlocker({ ...ready, templateId: "" })).toContain("템플릿");
    expect(batchStartBlocker({ ...ready, episodes: 0 })).toContain("에피소드");
    expect(batchStartBlocker({ ...ready, cameras: 0 })).toContain("카메라");
    expect(
      batchStartBlocker({ ...ready, legacySetupUnconfirmed: true }),
    ).toContain("같은 설치·화각");
    expect(
      batchStartBlocker({
        ...ready,
        modelConfigured: false,
        modelMessage: "SAM 가중치가 없습니다.",
      }),
    ).toContain("SAM 가중치가 없습니다.");
    expect(
      batchStartBlocker({ ...ready, modelConfigured: false, manualOnly: true }),
    ).toBeNull();
    expect(batchStartBlocker({ ...ready, preparing: true })).toContain("준비");
  });
});

describe("a changed source", () => {
  const batch = (
    overrides: Partial<SegmentationBatch> = {},
  ): SegmentationBatch => ({
    id: "b",
    dataset_id: "d",
    fingerprint: "f",
    template_id: "t",
    items: [],
    ready_to_export: false,
    ...overrides,
  });
  const change = (
    overrides: Partial<SegmentationSourceChange> = {},
  ): SegmentationSourceChange => ({
    detected_at: "2026-11-15T05:02:00Z",
    files_recorded: true,
    changed_count: 1,
    added_count: 0,
    removed_count: 0,
    changed: ["videos/chunk-000/observation.images.front/episode_000003.mp4"],
    added: [],
    removed: [],
    affected_item_ids: ["front-3"],
    ...overrides,
  });
  const items = [
    item({ id: "front-3", episode_index: 3 }),
    item({
      id: "left-3",
      episode_index: 3,
      video_key: "observation.images.left",
    }),
  ];

  test("a registry change or a change a job found offers a new batch", () => {
    expect(batchSourceChanged(batch())).toBe(false);
    // A missing or unready source comes back by itself.
    for (const reason of ["unavailable", "not_ready"] as const)
      expect(
        batchSourceChanged(
          batch({ source_stale: true, source_stale_reason: reason }),
        ),
      ).toBe(false);
    expect(
      batchSourceChanged(
        batch({ source_stale: true, source_stale_reason: "changed" }),
      ),
    ).toBe(true);
    // The registry still holds the record; a job hashed other files.
    expect(
      batchSourceChanged(
        batch({ source_stale: false, source_change: change() }),
      ),
    ).toBe(true);
    expect(batchSourceChanged(batch({ source_change: null }))).toBe(false);
  });

  test("the notice says when, which videos and how many files", () => {
    expect(sourceChangeLines(change(), items, "Asia/Seoul")).toEqual([
      "원본 데이터셋의 파일이 이 작업 묶음을 만들 때와 다릅니다(26. 11. 15. 오후 2:02 작업에서 확인).",
      "원본이 바뀐 영상 1개: Episode 3 · front",
      "파일: 바뀜 1",
    ]);
    // Only files beside the episodes (meta, notes) changed.
    const beside = change({
      changed: ["meta/stats.json"],
      added: ["notes.txt"],
      added_count: 1,
      affected_item_ids: [],
    });
    expect(sourceChangeLines(beside, items, "Asia/Seoul").slice(1)).toEqual([
      "이 묶음 영상이 읽는 원본(영상·parquet)은 그대로이고, 그 밖의 파일이 바뀌었습니다.",
      "파일: 바뀜 1 · 추가 1",
    ]);
    // Files that could not be matched to episodes.
    expect(
      sourceChangeLines(change({ affected_item_ids: null }), items)[1],
    ).toBe("바뀐 파일이 어느 영상의 원본인지는 확인하지 못했습니다.");
    // A version checked before its files were kept: no list.
    expect(
      sourceChangeLines(
        { detected_at: "2026-11-15T05:02:00Z", files_recorded: false },
        items,
        "Asia/Seoul",
      ),
    ).toEqual([
      "원본 데이터셋의 파일이 이 작업 묶음을 만들 때와 다릅니다(26. 11. 15. 오후 2:02 작업에서 확인).",
      "이 묶음을 만든 원본의 파일 목록이 기록되지 않아 어떤 파일이 바뀌었는지는 알 수 없습니다.",
    ]);
    // Many affected videos: six named, the rest counted.
    const many = Array.from({ length: 8 }, (_, index) =>
      item({ id: `e${index}`, episode_index: index }),
    );
    expect(
      sourceChangeLines(
        change({ affected_item_ids: many.map((entry) => entry.id) }),
        many,
      )[1],
    ).toBe(
      "원본이 바뀐 영상 8개: Episode 0 · front, Episode 1 · front, Episode 2 · front, Episode 3 · front, Episode 4 · front, Episode 5 · front 외 2개",
    );
  });

  test("the file list puts changed files first and stops at the limit", () => {
    const files = sourceChangeFiles(
      change({
        changed: ["a.mp4"],
        removed: ["b.parquet"],
        added: ["c.txt", "d.txt"],
      }),
      3,
    );
    expect(files).toEqual([
      { path: "a.mp4", kind: "바뀜" },
      { path: "b.parquet", kind: "삭제" },
      { path: "c.txt", kind: "추가" },
    ]);
    expect(
      sourceChangeFiles({ detected_at: "x", files_recorded: false }),
    ).toEqual([]);
  });
});

describe("the 상태 select says what the rows say", () => {
  const gap = {
    ...result,
    object_coverage: [
      {
        object_id: 2,
        frame_count: 10,
        visible_frames: 6,
        missing_ranges: [[3, 6]] as Array<[number, number]>,
      },
    ],
  } as SegmentationPreviewResult;

  test("「검토 대기」 rows and the 검토 대기 filter are the same rows", () => {
    const statuses = [
      "succeeded",
      "failed",
      "interrupted",
      "cancelled",
      "queued",
      "running",
      "pending",
    ] as const;
    const results = [
      result,
      gap,
      { ...result, review_blocked: true },
      { ...result, selection_required: true },
      undefined,
    ] as Array<SegmentationPreviewResult | undefined>;
    let compared = 0;
    for (const job_status of statuses)
      for (const review_status of ["pending", "approved"] as const)
        for (const res of results)
          for (const dispatch_error of [null, "등록 실패"])
            for (const dirty of [false, true]) {
              const row = item({
                job_status,
                review_status,
                result: res,
                dispatch_error,
              });
              expect(batchItemMatches(row, dirty, "review")).toBe(
                batchItemStatus(row, dirty) === "검토 대기",
              );
              expect(batchItemAwaitingReview(row, dirty)).toBe(
                batchItemStatus(row, dirty) === "검토 대기",
              );
              compared += 1;
            }
    expect(compared).toBe(7 * 2 * 5 * 2 * 2);
  });

  test("a missing object keeps a row waiting; an approval takes it out of rework", () => {
    const waitingGap = item({ result: gap });
    const approvedGap = item({ result: gap, review_status: "approved" });
    expect(batchItemStatus(waitingGap)).toBe("검토 대기");
    expect(batchItemMatches(waitingGap, false, "review")).toBe(true);
    expect(batchItemMatches(waitingGap, false, "attention")).toBe(true);
    expect(batchItemMatches(approvedGap, false, "attention")).toBe(false);
    expect(batchItemMatches(approvedGap, false, "approved")).toBe(true);
    // Edited after its approval: rework again, not approved.
    expect(batchItemMatches(approvedGap, true, "attention")).toBe(true);
    expect(batchItemMatches(approvedGap, true, "approved")).toBe(false);
    // Blocked and candidate rows are rework, not waiting.
    const blocked = item({ result: { ...result, review_blocked: true } });
    const choose = item({ result: { ...result, selection_required: true } });
    for (const row of [blocked, choose]) {
      expect(batchItemMatches(row, false, "review")).toBe(false);
      expect(batchItemMatches(row, false, "attention")).toBe(true);
    }
    // The bulk button's rows: waiting with nothing to rework.
    expect(batchItemCleanWaiting(item(), false)).toBe(true);
    expect(batchItemCleanWaiting(waitingGap, false)).toBe(false);
    expect(batchItemCleanWaiting(item(), true)).toBe(false);
    expect(
      batchItemCleanWaiting(item({ review_status: "approved" }), false),
    ).toBe(false);
  });

  test("a batch of nine: 9 · 5 · 5 · 4 · 0 · 0, the five waiting rows, bulk off", () => {
    const rows = reviewBatchItems();
    const count = (filter: Parameters<typeof batchItemMatches>[2]) =>
      rows.filter((row) => batchItemMatches(row, false, filter)).length;
    expect(
      (
        [
          "all",
          "review",
          "attention",
          "approved",
          "working",
          "stopped",
        ] as const
      ).map(count),
    ).toEqual([9, 5, 5, 4, 0, 0]);
    expect(
      rows
        .filter((row) => batchItemMatches(row, false, "review"))
        .map((row) => `${row.episode_index} ${row.video_key.split(".").pop()}`),
    ).toEqual(["47 right", "47 left", "82 front", "82 right", "82 left"]);
    expect(
      rows.filter((row) => batchItemStatus(row) === "검토 대기").length,
    ).toBe(5);
    expect(rows.filter((row) => batchItemCleanWaiting(row)).length).toBe(0);
    expect(rows.filter((row) => batchItemBulkApprovable(row, false))).toEqual(
      [],
    );
    // 「의심 항목 먼저」 keeps its order: the five waiting rows, then the approved.
    expect(
      orderBatchItems(rows, "suspicious", () => false).map((row) => row.id),
    ).toEqual([
      "47-right",
      "47-left",
      "82-front",
      "82-right",
      "82-left",
      "12-front",
      "12-right",
      "12-left",
      "47-front",
    ]);
    // The summary counts the missing objects of rows not approved.
    expect(batchOutcomeText(rows, () => false)).toBe(
      "성공 9 — 확인 필요: 객체 누락 5",
    );
    // Approving one: it leaves 검토 대기 and rework, the line says 4.
    const next = rows.map((row) =>
      row.id === "47-right"
        ? { ...row, review_status: "approved" as const }
        : row,
    );
    expect(
      next.filter((row) => batchItemMatches(row, false, "review")).length,
    ).toBe(4);
    expect(batchOutcomeText(next, () => false)).toBe(
      "성공 9 — 확인 필요: 객체 누락 4",
    );
  });
});

describe("every signal name has one meaning", () => {
  test("each label has a meaning; five of them word for word", () => {
    for (const reason of Object.keys(REVIEW_SIGNAL_LABELS))
      expect(REVIEW_SIGNAL_MEANINGS[reason]?.length).toBeGreaterThan(0);
    expect(Object.keys(REVIEW_SIGNAL_MEANINGS).sort()).toEqual(
      Object.keys(REVIEW_SIGNAL_LABELS).sort(),
    );
    expect(REVIEW_SIGNAL_MEANINGS.auto_selected).toBe(
      "후보 중 자동으로 고른 객체",
    );
    expect(REVIEW_SIGNAL_MEANINGS.reentry).toBe(
      "사라졌다 다시 잡히거나 늦게 나타난 객체",
    );
    expect(REVIEW_SIGNAL_MEANINGS.abrupt_area_change).toBe(
      "앞 프레임보다 남길 영역이 절반 넘게 달라진 프레임",
    );
    expect(REVIEW_SIGNAL_MEANINGS.robot_unsupported).toBe(
      "그려 넣은 반대쪽 팔을 영상에서 거의 확인하지 못한 구간",
    );
    expect(REVIEW_SIGNAL_MEANINGS.object_gap).toBe(
      "객체를 찾지 못한 프레임 구간",
    );
    // Every kind the editor groups has a place in the order.
    expect([...REVIEW_SIGNAL_ORDER].sort()).toEqual(
      Object.keys(REVIEW_SIGNAL_LABELS).sort(),
    );
  });
});

describe("the editor's signals by kind", () => {
  test("Episode 47 · right: four kinds in order, frames in order, unique keys", () => {
    const groups = reviewSignalGroups(SIGNALS_47_RIGHT);
    expect(groups.map((group) => [group.label, group.entries.length])).toEqual([
      ["후보 재탐색", 6],
      ["확정 마스크 차이", 2],
      ["재등장", 6],
      ["객체 누락 구간", 8],
    ]);
    expect(
      groups[0].entries.map(({ signal }) => [
        signal.frame_index,
        signal.object_id,
      ]),
    ).toEqual([
      [0, 3],
      [162, 9],
      [162, 10],
      [192, 4],
      [192, 6],
      [248, 8],
    ]);
    // Reentry entries sort by their candidate's object on the same frame.
    expect(groups[2].entries.map(({ signal }) => signal.candidate_id)).toEqual([
      "2-8",
      "5-11",
      "7-19",
      "7-30",
      "2-9",
      "2-10",
    ]);
    const keys = groups.flatMap((group) =>
      group.entries.map((entry) => entry.key),
    );
    expect(keys.length).toBe(22);
    expect(new Set(keys).size).toBe(22);
    // The same names and numbers as the row's chips in the list.
    const chips = batchItemSignalBadges(
      item({ result: { ...result, review_signals: SIGNALS_47_RIGHT } }),
    );
    for (const group of groups)
      expect(chips).toContainEqual({
        key: group.reason,
        label: group.label,
        count: group.entries.length,
      });
  });

  test("an unknown reason comes last under its own name, without a meaning", () => {
    const groups = reviewSignalGroups([
      { frame_index: 5, reason: "new_kind" as never },
      { frame_index: 3, reason: "empty_mask" },
      { frame_index: 1, reason: "object_not_found", object_id: 2 },
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      "객체 못 찾음",
      "남길 영역 없음",
      "new_kind",
    ]);
    expect(groups[2].meaning).toBeNull();
  });
});
