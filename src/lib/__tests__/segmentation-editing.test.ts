import { describe, expect, test } from "bun:test";
import {
  emptySegmentationDraft,
  sampleInputSignature,
  withSavedConfirmedMasks,
} from "../segmentation-draft";
import { bulkStoppedText } from "../segmentation-review";
import {
  isRepeatedSavePress,
  SAVE_REPEAT_MS,
} from "../segmentation-save-guard";
import {
  KEPT_CLEAR,
  LINE_GAP,
  lineBottom,
} from "../../components/workbench/segmentation/use-notice-placement";

const draft = (prompts: unknown[], extra: Record<string, unknown> = {}) =>
  ({
    ...emptySegmentationDraft(),
    prompts,
    ...extra,
  }) as ReturnType<typeof emptySegmentationDraft>;

describe("a second press of 저장 on the object the save opened", () => {
  const press = (over: Partial<Parameters<typeof isRepeatedSavePress>[0]>) =>
    isRepeatedSavePress({
      isNew: true,
      dirty: false,
      openedBySaveAt: 1000,
      now: 1300,
      ...over,
    });
  test("is ignored right after the save", () => {
    expect(press({})).toBe(true);
  });
  test("counts again after the repeat window", () => {
    expect(press({ now: 1000 + SAVE_REPEAT_MS })).toBe(false);
  });
  test("counts on an edited, saved or self-opened object", () => {
    expect(press({ dirty: true })).toBe(false);
    expect(press({ isNew: false })).toBe(false);
    expect(press({ openedBySaveAt: null })).toBe(false);
  });
});

describe("the sample stays when only the form of the input changes", () => {
  const text = {
    object_id: 2,
    frame_index: 0,
    target: "protect",
    text: "tray",
    confidence_threshold: 0.5,
    points: [],
    box: null,
  };
  const point = {
    object_id: 1,
    frame_index: 0,
    target: "protect",
    text: "",
    points: [{ x: 0.5, y: 0.5, label: 1 }],
    box: null,
  };
  test("order, empty fields and chosen candidates do not count", () => {
    const a = draft([text, point], { selected_candidate_ids: ["1-1"] });
    const b = draft(
      [
        { ...point, member_candidate_id: null },
        { ...text, points: undefined },
      ],
      { selected_candidate_ids: [] },
    );
    expect(sampleInputSignature(a)).toBe(sampleInputSignature(b));
  });
  test("a changed hint counts", () => {
    const a = draft([text, point]);
    const b = draft([{ ...text, text: "foam" }, point]);
    expect(sampleInputSignature(a)).not.toBe(sampleInputSignature(b));
  });
});

describe("a stored edit keeps masks confirmed meanwhile", () => {
  const digest = "d".repeat(64);
  test("a saved anchor missing from the edit is put in", () => {
    const edit = draft([
      {
        object_id: 3,
        frame_index: 10,
        target: "protect",
        text: "",
        points: [{ x: 0.2, y: 0.2, label: 1 }],
        box: null,
      },
    ]);
    const saved = {
      target: "protect" as const,
      prompts: [{ frame_index: 40, anchor_sha256: digest, target: "protect" }],
    } as unknown as Parameters<typeof withSavedConfirmedMasks>[1];
    const { draft: next, frames } = withSavedConfirmedMasks(edit, saved, 3);
    expect(frames).toEqual([40]);
    expect(
      next.prompts.some((p) => p.object_id === 3 && p.anchor_sha256 === digest),
    ).toBe(true);
  });
  test("an anchor the edit already holds is left alone", () => {
    const edit = draft([
      {
        object_id: 3,
        frame_index: 40,
        target: "protect",
        text: "",
        anchor_sha256: digest,
        points: [],
        box: null,
      },
    ]);
    const saved = {
      prompts: [{ frame_index: 40, anchor_sha256: digest }],
    } as unknown as Parameters<typeof withSavedConfirmedMasks>[1];
    const result = withSavedConfirmedMasks(edit, saved, 3);
    expect(result.frames).toEqual([]);
    expect(result.draft).toBe(edit);
  });
});

describe("the stop notice of a bulk approval names the video", () => {
  test("stopped by 멈추기 while a video was being sent", () => {
    expect(bulkStoppedText(3, 4, "Episode 7 · front", null)).toBe(
      "3개를 승인하고 멈췄습니다 (남은 4개). 멈춘 순간 보내던 Episode 7 · front의 승인은 서버에서 처리됐을 수 있으니 목록에서 확인하세요.",
    );
  });
  test("stopped by a failure", () => {
    expect(bulkStoppedText(2, 5, "Episode 1 · left", "시간 초과")).toBe(
      "2개를 승인한 뒤 Episode 1 · left에서 멈췄습니다: 시간 초과",
    );
    expect(bulkStoppedText(0, 5, null, "x")).toBe(
      "0개를 승인한 뒤 멈췄습니다: x",
    );
  });
});

describe("a refusal in step 2 keeps 「마스크 N개 생성」 free (390 px)", () => {
  test("the step 2 row is one of the rows the lines keep clear of", () => {
    expect(KEPT_CLEAR.split(",").map((part) => part.trim())).toContain(
      ".segmentation-save-row",
    );
  });
  test("a six-line refusal stands above the row it would cover", () => {
    // Measured at 390×844: the row 683–727, the refusal 142 tall.
    const row = { top: 683, bottom: 727 };
    const bottom = lineBottom(844, 142, [row]);
    expect(844 - bottom).toBeLessThanOrEqual(row.top - LINE_GAP);
    expect(844 - bottom - 142).toBeGreaterThan(0);
  });
});
