import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  SegmentationBatch,
  SegmentationPreviewResult,
} from "@/lib/segmentation-api";
import {
  NAMES_47_RIGHT,
  reviewBatchItems,
  SIGNALS_47_RIGHT,
  SIGNALS_12_RIGHT,
} from "@/lib/__tests__/review-batch-fixture";
import {
  batchItemCleanWaiting,
  batchItemSignalBadges,
  batchItemSignals,
} from "@/lib/segmentation-review";
import { PreviewReview, signalsShownClosed } from "../preview-review";
import { WorkflowReviewFilters } from "../workflow-review-filters";
import { WorkflowReviewList } from "../workflow-review-list";
import { WorkflowReviewSummary } from "../workflow-review-summary";

// The review signals of a finished preview and of a batch's rows.

const noop = () => {};
const later = async () => {};
/** The markup's text, without React's separators between text parts. */
const text = (html: string) => html.replace(/<!-- -->/g, "");

const preview = (
  signals: NonNullable<SegmentationPreviewResult["review_signals"]>,
  id = "p",
): SegmentationPreviewResult => ({
  preview_id: id,
  recipe_hash: "h",
  fingerprint: "f",
  frame_count: 1035,
  model: "SAM 3.1",
  review_signals: signals,
});

const box = (
  signals: NonNullable<SegmentationPreviewResult["review_signals"]>,
  names: Record<number, string> = {},
) =>
  text(
    renderToStaticMarkup(
      createElement(PreviewReview, {
        preview: preview(signals),
        maxFrame: 1034,
        setFrameIndex: noop,
        approvalToken: null,
        approvePreview: later,
        approveKey: true,
        objectNames: names,
      }),
    ),
  );

describe("직접 확인할 프레임 hides nothing", () => {
  test("Episode 47 · right: 22 entries under four kinds, nothing folded", () => {
    const html = box(SIGNALS_47_RIGHT, NAMES_47_RIGHT);
    expect(html).toContain(
      "직접 확인할 프레임 22개 · 자동 품질 신호 (모델 신뢰도 아님)",
    );
    expect(html).toContain(
      "프레임을 누르면 위의 프레임 그림과 결과 영상이 그 프레임으로 이동합니다.",
    );
    for (const heading of [
      "후보 재탐색 6",
      "확정 마스크 차이 2",
      "재등장 6",
      "객체 누락 구간 8",
    ])
      expect(html).toContain(`<b>${heading}</b>`);
    // The groups in the box's order.
    const at = (word: string) => html.indexOf(`<b>${word}`);
    expect(at("후보 재탐색")).toBeLessThan(at("확정 마스크 차이"));
    expect(at("확정 마스크 차이")).toBeLessThan(at("재등장"));
    expect(at("재등장")).toBeLessThan(at("객체 누락 구간"));
    // Every entry is a button; no scroll box, no 「나머지」.
    const buttons = html.match(/<button[^>]*title="프레임 /g) ?? [];
    expect(buttons.length).toBe(22);
    expect(html).not.toContain("나머지");
    // Short text, the whole sentence in the title.
    expect(html).toContain(">프레임 192 · tray(4) · IoU 0.006</button>");
    expect(html).toContain(
      'title="프레임 192 · tray(4) · 확정 마스크와 SAM 추적이 다름 (IoU 0.006)"',
    );
    expect(html).toContain(">프레임 61 · cable(3) · 899프레임</button>");
    expect(html).toContain(
      'title="프레임 61 · cable(3) 누락 시작 · 899프레임 미감지"',
    );
    expect(html).toContain(">프레임 360 · board(2) · 후보 9</button>");
    expect(html).toContain(
      'title="프레임 360 · 재등장 추정 · board(2) · 후보 9 확인"',
    );
    expect(html).toContain(">프레임 0 · cable(3)</button>");
    // Each kind with its meaning, and the approve button.
    expect(html).toContain("확정 마스크를 둔 프레임에서 SAM 추적이");
    expect(html).toContain("이 미리보기 승인 (A)");
  });

  test("Episode 12 · right (61): eight per kind, then how many more", () => {
    const html = box(SIGNALS_12_RIGHT);
    expect(html).toContain("직접 확인할 프레임 61개");
    expect(html).toContain("나머지 20개 보기"); // 재등장 28
    expect(html).toContain("나머지 13개 보기"); // 객체 누락 구간 21
    expect(html).not.toContain("접기");
    const buttons = html.match(/<button[^>]*title="프레임 /g) ?? [];
    // 후보 재탐색 5 + 확정 차이 1 + 재등장 8 + 누락 8 + 면적 급변 6
    expect(buttons.length).toBe(28);
    expect(html).toContain(">프레임 344</button>");
  });

  test("up to nine show all; ten show eight and say two more", () => {
    const gaps = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        frame_index: index,
        reason: "empty_mask" as const,
      }));
    const entries = (html: string) =>
      (html.match(/<button[^>]*title="프레임 /g) ?? []).length;
    expect(box(gaps(8))).not.toContain("나머지");
    // A fold that hides one entry would take that entry's room.
    expect(box(gaps(9))).not.toContain("나머지");
    expect(entries(box(gaps(9)))).toBe(9);
    expect(box(gaps(10))).toContain("나머지 2개 보기");
    expect(entries(box(gaps(10)))).toBe(8);
    expect(signalsShownClosed(1)).toBe(1);
    expect(signalsShownClosed(9)).toBe(9);
    expect(signalsShownClosed(10)).toBe(8);
    expect(signalsShownClosed(61)).toBe(8);
    // The fold is a quiet button, not one more frame entry.
    expect(box(gaps(10))).toMatch(
      /<button[^>]*class="workbench-button workbench-button--quiet segmentation-review-signals__more"[^>]*>나머지 2개 보기<\/button>/,
    );
  });

  test("an unknown reason shows its own name, not 면적 급변", () => {
    const html = box([{ frame_index: 7, reason: "later_kind" as never }]);
    expect(html).toContain("<b>later_kind 1</b>");
    expect(html).toContain('title="프레임 7 · later_kind"');
    expect(html).not.toContain("면적 급변");
  });
});

describe("the review list and its filters", () => {
  const items = reviewBatchItems();
  const batch = { id: "batch-1", items } as unknown as SegmentationBatch;

  test("the 상태 options count what the rows say", () => {
    const html = text(
      renderToStaticMarkup(
        createElement(WorkflowReviewFilters, {
          itemFilter: "all",
          setItemFilter: noop,
          filterCounts: {
            all: 9,
            review: 5,
            attention: 5,
            approved: 4,
            working: 0,
            stopped: 0,
          },
          cameraFilter: "",
          setCameraFilter: noop,
          batchCameras: [],
          signalFilter: "all",
          setSignalFilter: noop,
          signalCounts: { all: 9, signals: 9, clean: 0 },
          itemOrder: "batch",
          setItemOrder: noop,
          visibleItems: items,
          batch,
        }),
      ),
    );
    expect(html).toContain("검토 대기 (5개)");
    // The (i): two opening sentences, seven lines in order (each name in
    // bold, so the lines can be scanned), one closing line.
    const lines = [
      "<b>자동 선택</b>: 후보 중 자동으로 고른 객체",
      "<b>재등장</b>: 사라졌다 다시 잡히거나 늦게 나타난 객체",
      "<b>후보 재탐색</b>: 고른 후보(또는 확정 마스크·고정 영역)를",
      "<b>확정 마스크 차이</b>: 확정 마스크를 둔 프레임에서",
      "<b>면적 급변</b>: 앞 프레임보다 남길 영역이 절반 넘게 달라진 프레임",
      "<b>로봇 지지 부족</b>: 그려 넣은 반대쪽 팔을 영상에서 거의 확인하지 못한 구간",
      "<b>객체 누락 구간</b>: 객체를 찾지 못한 프레임 구간",
      "그 밖의 표시는 표시에 마우스를 올리면 뜻이 나옵니다.",
    ];
    expect(html).toContain(
      "미리보기가 끝난 영상에서 자동으로 표시한 곳입니다(모델 신뢰도 아님). 숫자는 해당 프레임·구간 수입니다.",
    );
    let from = 0;
    for (const line of lines) {
      const at = html.indexOf(line, from);
      expect(at).toBeGreaterThan(from);
      from = at;
    }
  });

  test("a row's chips carry their meaning", () => {
    const html = text(
      renderToStaticMarkup(
        createElement(WorkflowReviewList, {
          reviewList: { current: null },
          visibleItems: items.filter((item) => item.id === "47-right"),
          isDirty: () => false,
          review: null,
          busy: false,
          rerunItems: later,
          loadItem: later,
        } as never),
      ),
    );
    expect(html).toContain("검토 대기");
    expect(html).toContain(
      'title="후보 재탐색: 고른 후보(또는 확정 마스크·고정 영역)를 이 영상에서 Instruction으로 다시 찾지 못해',
    );
    expect(html).toContain(
      'title="확정 마스크 차이: 확정 마스크를 둔 프레임에서 SAM 추적이 그 마스크와 크게 다른 곳(IoU 0.8 미만)',
    );
    expect(html).toContain(
      'title="재등장: 사라졌다 다시 잡히거나 늦게 나타난 객체"',
    );
  });

  test("bulk approval stays off with five waiting rows that all miss objects", () => {
    const summary = (cleanWaiting: number) =>
      text(
        renderToStaticMarkup(
          createElement(WorkflowReviewSummary, {
            approved: 4,
            batch,
            isDirty: () => false,
            needsDispatch: false,
            busy: false,
            currentProfile: null,
            run: later,
            applyBatch: noop,
            stopBatch: later,
            stoppedItems: 0,
            rerunStopped: later,
            failedRerunnable: [],
            rerunItems: later,
            cleanWaiting,
            approveClean: later,
            bulk: null,
            step: 3,
            bulkStop: { current: false },
            bulkAbort: { current: null },
            guidanceFailures: 0,
          }),
        ),
      );
    // No waiting row of the batch is free of missing objects.
    const cleanRows = batch.items.filter((item) =>
      batchItemCleanWaiting(item),
    ).length;
    expect(cleanRows).toBe(0);
    const html = summary(cleanRows);
    expect(html).toContain("성공 9 — 확인 필요: 객체 누락 5");
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*>신호 없는 검토 대기 일괄 승인<\/button>/,
    );
    // One clean waiting row turns it on.
    expect(summary(1)).toMatch(
      /<button(?![^>]*disabled)[^>]*>신호 없는 검토 대기 일괄 승인<\/button>/,
    );
  });
});

describe("고른 후보 누락", () => {
  // On frame 0, object 2 (board) has two of its three chosen members empty
  // and object 1 one of two.
  const missing: NonNullable<SegmentationPreviewResult["review_signals"]> = [
    { frame_index: 0, reason: "candidate_fallback", object_id: 3 },
    {
      frame_index: 0,
      reason: "chosen_missing_at_prompt",
      object_id: 2,
      candidate_ids: ["2-2", "2-3"],
    },
    {
      frame_index: 0,
      reason: "chosen_missing_at_prompt",
      object_id: 1,
      candidate_ids: ["1-9"],
    },
    { frame_index: 40, reason: "reentry", candidate_id: "2-7", object_id: 2 },
  ];
  const names = { 1: "connector", 2: "board", 3: "cable" };

  test("the box groups it right after 후보 재탐색, short text, whole sentence as title", () => {
    const html = box(missing, names);
    const at = (word: string) => html.indexOf(`<b>${word}`);
    expect(html).toContain("<b>고른 후보 누락 2</b>");
    expect(at("후보 재탐색")).toBeLessThan(at("고른 후보 누락"));
    expect(at("고른 후보 누락")).toBeLessThan(at("재등장"));
    expect(html).toContain(
      "샘플에서 고른 후보 자리의 절반 이상이 지시 프레임 결과에 없는 객체. 고른 다른 후보가 그 자리를 덮고 있으면 생기지 않음",
    );
    expect(html).toContain(
      'title="프레임 0 · board(2) · 고른 후보 자리가 지시 프레임 결과에 절반도 없음 (후보 2, 후보 3)"',
    );
    expect(html).toMatch(
      /title="프레임 0 · board\(2\)[^"]*"[^>]*>프레임 0 · board\(2\)</,
    );
    expect(html).toMatch(
      /title="프레임 0 · connector\(1\)[^"]*"[^>]*>프레임 0 · connector\(1\)</,
    );
    // within the group: by frame, then by object
    expect(html.indexOf(">프레임 0 · connector(1)<")).toBeLessThan(
      html.indexOf(">프레임 0 · board(2)<"),
    );
    expect(html).toContain("직접 확인할 프레임 4개");
  });

  test("the list chip and the counts know it", () => {
    const item = {
      ...reviewBatchItems()[0],
      job_status: "succeeded",
      result: { ...preview(missing), recipe_hash: "h" },
    } as SegmentationBatch["items"][number];
    const badges = batchItemSignalBadges(item);
    expect(badges).toContainEqual({
      key: "chosen_missing_at_prompt",
      label: "고른 후보 누락",
      count: 2,
    });
    // A summary poll carries only the counts.
    const compact = {
      ...item,
      result: {
        ...preview([]),
        review_signals: undefined,
        review_signal_counts: { chosen_missing_at_prompt: 1 },
      },
    } as SegmentationBatch["items"][number];
    expect(batchItemSignals(compact)).toEqual({ chosen_missing_at_prompt: 1 });
    const html = text(
      renderToStaticMarkup(
        createElement(WorkflowReviewList, {
          reviewList: { current: null },
          visibleItems: [item],
          isDirty: () => false,
          review: null,
          busy: false,
          rerunItems: later,
          loadItem: later,
        } as never),
      ),
    );
    expect(html).toContain(
      'title="고른 후보 누락: 샘플에서 고른 후보 자리의 절반 이상이 지시 프레임 결과에 없는 객체. 고른 다른 후보가 그 자리를 덮고 있으면 생기지 않음"',
    );
    expect(html).toContain("고른 후보 누락 <b>2</b>");
  });
});
