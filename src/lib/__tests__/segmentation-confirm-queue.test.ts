import { describe, expect, test } from "bun:test";
import {
  candidateIndexForKey,
  confirmQueueCounts,
  confirmQueueShortcut,
  confirmQueueLive,
  confirmQueueProgress,
  describeVisibility,
  EMPTY_CONFIRM_QUEUE_STATE,
  flattenConfirmQueue,
  mergeConfirmQueue,
  mergeSelection,
  planBack,
  planConfirm,
  planSkip,
  readConfirmQueueState,
  revisitSkipped,
  toggleCandidate,
  writeConfirmQueueState,
  type ConfirmQueueState,
} from "../segmentation-confirm-queue";
import type { SegmentationConfirmQueue } from "../segmentation-api";

const queue: SegmentationConfirmQueue = {
  batch_id: "b",
  total_objects: 3,
  items: [
    {
      item_id: "i1",
      episode_index: 0,
      video_key: "left",
      preview_id: "p1",
      frame_count: 100,
      objects: [
        {
          object_id: 2,
          text: "bundle of cables",
          target: "protect",
          candidates: [],
        },
        { object_id: 3, text: "", target: "protect", candidates: [] },
      ],
    },
    {
      item_id: "i2",
      episode_index: 5,
      video_key: "right",
      preview_id: "p2",
      frame_count: 80,
      objects: [
        {
          object_id: 1,
          text: "green board",
          target: "protect",
          candidates: [],
        },
      ],
    },
  ],
};

describe("confirm queue helpers", () => {
  test("flattens episode objects in order and handles an empty queue", () => {
    const entries = flattenConfirmQueue(queue);
    expect(
      entries.map((e) => `${e.item.item_id}:${e.object.object_id}`),
    ).toEqual(["i1:2", "i1:3", "i2:1"]);
    expect(flattenConfirmQueue(null)).toEqual([]);
  });

  test("toggles candidates and maps digit keys to card indices", () => {
    expect(toggleCandidate([], "1-7")).toEqual(["1-7"]);
    expect(toggleCandidate(["1-7", "1-3"], "1-7")).toEqual(["1-3"]);
    expect(candidateIndexForKey("1")).toBe(0);
    expect(candidateIndexForKey("9")).toBe(8);
    expect(candidateIndexForKey("0")).toBeNull();
    expect(candidateIndexForKey("Enter")).toBeNull();
  });

  test("merges the episode's existing selection with new choices without duplicates", () => {
    expect(mergeSelection(["2-1"], ["1-7", "2-1"])).toEqual(["2-1", "1-7"]);
    expect(mergeSelection(undefined, [])).toEqual([]);
  });

  test("describes progress and visibility in plain words", () => {
    const none = { confirmed: 0, skipped: 0, remaining: 0, elsewhere: 0 };
    expect(confirmQueueProgress(none)).toBe("확인할 객체가 없습니다");
    expect(
      confirmQueueProgress({ ...none, confirmed: 2, skipped: 1, remaining: 2 }),
    ).toBe("확정 2 · 건너뜀 1 · 남음 2");
    expect(confirmQueueProgress({ ...none, remaining: 1, elsewhere: 2 })).toBe(
      "확정 0 · 건너뜀 0 · 남음 1 · 편집기 등에서 처리 2",
    );
    expect(describeVisibility([], 100)).toBe("보이는 프레임 없음");
    expect(
      describeVisibility(
        [
          [0, 9],
          [20, 20],
        ],
        100,
      ),
    ).toBe("11프레임 · 11% (0–9, 20)");
    expect(
      describeVisibility(
        [
          [0, 1],
          [3, 4],
          [6, 7],
          [9, 9],
        ],
        null,
      ),
    ).toBe("7프레임 (0–1, 3–4, 6–7 외 1구간)");
  });
});

/** The queue after episode `itemId` got another preview and lost `objects`. */
function without(
  source: SegmentationConfirmQueue,
  itemId: string,
  previewId: string | null,
  keep: number[] = [],
): SegmentationConfirmQueue {
  const items = source.items.flatMap((item) => {
    if (item.item_id !== itemId) return [item];
    const objects = item.objects.filter((object) =>
      keep.includes(object.object_id),
    );
    return previewId && objects.length
      ? [{ ...item, preview_id: previewId, objects }]
      : [];
  });
  return {
    ...source,
    items,
    total_objects: items.reduce((sum, item) => sum + item.objects.length, 0),
  };
}

const liveOf = (source: SegmentationConfirmQueue) =>
  confirmQueueLive(flattenConfirmQueue(source));

describe("confirm queue session", () => {
  const start = (): ConfirmQueueState =>
    mergeConfirmQueue(EMPTY_CONFIRM_QUEUE_STATE, liveOf(queue));

  test("a reload keeps the place, the held choices and the fixed total", () => {
    const live = liveOf(queue);
    let state = start();
    expect(state.order).toEqual(["i1:2", "i1:3", "i2:1"]);
    expect(state.cursor).toBe("i1:2");
    // The episode's first object is held until its other object is decided.
    const first = planConfirm(state, live, ["2-1"]);
    expect(first?.send).toBeNull();
    state = first!.state;
    expect(state.cursor).toBe("i1:3");
    // Another episode changing elsewhere reloads the queue: nothing resets.
    state = mergeConfirmQueue(state, live);
    expect(state.cursor).toBe("i1:3");
    expect(state.decisions["i1:2"]).toEqual({
      previewId: "p1",
      ids: ["2-1"],
      sent: false,
    });
    // The last object sends both choices for the episode.
    const last = planConfirm(state, live, ["3-4"]);
    expect(last?.send).toEqual({
      itemId: "i1",
      previewId: "p1",
      ids: ["2-1", "3-4"],
    });
    state = last!.state;
    expect(state.cursor).toBe("i2:1");
    // The re-rendering episode leaves the queue; its objects stay confirmed.
    const rendering = without(queue, "i1", null);
    state = mergeConfirmQueue(state, liveOf(rendering));
    expect(state.cursor).toBe("i2:1");
    expect(
      confirmQueueCounts(state, liveOf(rendering), new Set(["i1"])),
    ).toEqual({ confirmed: 2, skipped: 0, remaining: 1, elsewhere: 0 });
  });

  test("a skipped object waits at the end and the episode's held choice still goes out", () => {
    const live = liveOf(queue);
    let state = start();
    state = planConfirm(state, live, ["2-1"])!.state;
    // Skipping the episode's last waiting object sends what was chosen for it.
    const skip = planSkip(state, live);
    expect(skip?.send).toEqual({ itemId: "i1", previewId: "p1", ids: ["2-1"] });
    state = skip!.state;
    expect(state.order).toEqual(["i1:2", "i2:1", "i1:3"]);
    expect(state.cursor).toBe("i2:1");
    // After the re-render, the skipped object is listed on the new preview.
    const rerendered = without(queue, "i1", "p1b", [3]);
    state = mergeConfirmQueue(state, liveOf(rerendered));
    expect(state.cursor).toBe("i2:1");
    state = planSkip(state, liveOf(rerendered))!.state;
    expect(state.cursor).toBeNull();
    expect(confirmQueueCounts(state, liveOf(rerendered), new Set())).toEqual({
      confirmed: 1,
      skipped: 2,
      remaining: 0,
      elsewhere: 0,
    });
    // Skipped objects come back in the order they were skipped.
    state = revisitSkipped(state, liveOf(rerendered));
    expect(state.cursor).toBe("i1:3");
    expect(state.skipped).toEqual([]);
  });

  test("going back restores a held choice but not an episode already sent", () => {
    const live = liveOf(queue);
    let state = start();
    expect(planBack(state, live)).toBeNull();
    state = planConfirm(state, live, ["2-1"])!.state;
    const back = planBack(state, live);
    expect(back && "state" in back ? back.chosen : null).toEqual(["2-1"]);
    if (!back || !("state" in back)) throw new Error("expected a way back");
    expect(back.state.cursor).toBe("i1:2");
    expect(back.state.decisions["i1:2"]).toBeUndefined();
    // Changing the choice and confirming again keeps one decision.
    state = planConfirm(back.state, live, ["2-1", "2-2"])!.state;
    state = planConfirm(state, live, ["3-4"])!.state;
    expect(state.decisions["i1:2"]).toEqual({
      previewId: "p1",
      ids: ["2-1", "2-2"],
      sent: true,
    });
    const blocked = planBack(state, live);
    expect(blocked && "blocked" in blocked).toBe(true);
    // A skipped object can be taken back too.
    state = planSkip(state, live)!.state;
    const unskip = planBack(state, live);
    if (!unskip || !("state" in unskip)) throw new Error("expected a way back");
    expect(unskip.state.cursor).toBe("i2:1");
    expect(unskip.state.skipped).toEqual([]);
  });

  test("a held choice is dropped when its episode gets another preview elsewhere", () => {
    const live = liveOf(queue);
    let state = planConfirm(start(), live, ["2-1"])!.state;
    const regenerated = without(queue, "i1", "p1x", [2, 3]);
    state = mergeConfirmQueue(state, liveOf(regenerated));
    expect(state.decisions["i1:2"]).toBeUndefined();
    expect(state.cursor).toBe("i1:3");
    // An object fixed in the editor is counted as done elsewhere.
    const fixed = without(queue, "i1", "p1y", [3]);
    state = mergeConfirmQueue(state, liveOf(fixed));
    expect(confirmQueueCounts(state, liveOf(fixed), new Set())).toEqual({
      confirmed: 0,
      skipped: 0,
      remaining: 2,
      elsewhere: 1,
    });
  });

  test("the last confirmation, kept before the queue leaves the screen, counts when it comes back", () => {
    const stored = new Map<string, string>();
    const store = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    // One episode waits: its first object is skipped and the second is
    // confirmed, which sends the episode and takes the queue off the screen.
    const single = without(queue, "i2", null);
    const live = liveOf(single);
    const before = planSkip(
      mergeConfirmQueue(EMPTY_CONFIRM_QUEUE_STATE, live),
      live,
    )!.state;
    const last = planConfirm(before, live, ["3-4"]);
    expect(last?.send).toEqual({ itemId: "i1", previewId: "p1", ids: ["3-4"] });
    writeConfirmQueueState("b", last!.state, store);
    // The re-render lists the skipped object again and the queue mounts anew.
    const rerendered = without(single, "i1", "p1b", [2]);
    const back = mergeConfirmQueue(
      readConfirmQueueState("b", store),
      liveOf(rerendered),
    );
    expect(confirmQueueCounts(back, liveOf(rerendered), new Set())).toEqual({
      confirmed: 1,
      skipped: 1,
      remaining: 0,
      elsewhere: 0,
    });
    // Without it, the confirmed object would count as done elsewhere.
    const lost = mergeConfirmQueue(before, liveOf(rerendered));
    expect(confirmQueueCounts(lost, liveOf(rerendered), new Set())).toEqual({
      confirmed: 0,
      skipped: 1,
      remaining: 0,
      elsewhere: 1,
    });
  });

  test("the state survives in the tab session and ignores damaged values", () => {
    const stored = new Map<string, string>();
    const store = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    const state = planSkip(start(), liveOf(queue))!.state;
    writeConfirmQueueState("b", state, store);
    expect(readConfirmQueueState("b", store)).toEqual(state);
    expect(readConfirmQueueState("other", store)).toEqual(
      EMPTY_CONFIRM_QUEUE_STATE,
    );
    stored.set(
      "datasetui.segmentation.confirm-queue.v1:b",
      JSON.stringify({ order: [1], decisions: { x: { ids: "bad" } } }),
    );
    expect(readConfirmQueueState("b", store)).toEqual(
      EMPTY_CONFIRM_QUEUE_STATE,
    );
    stored.set("datasetui.segmentation.confirm-queue.v1:b", "{");
    expect(readConfirmQueueState("b", store)).toEqual(
      EMPTY_CONFIRM_QUEUE_STATE,
    );
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readConfirmQueueState("b", failing)).toEqual(
      EMPTY_CONFIRM_QUEUE_STATE,
    );
    expect(() => writeConfirmQueueState("b", state, failing)).not.toThrow();
  });
});

describe("confirmQueueShortcut", () => {
  const key = (
    value: string,
    code = "",
    extra: Partial<KeyboardEvent> = {},
  ) => ({
    key: value,
    code,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    ...extra,
  });
  const queue = { tagName: "SECTION" };

  test("numbers pick, Enter confirms, S skips and B goes back", () => {
    expect(confirmQueueShortcut(key("2"), queue)).toEqual({
      kind: "candidate",
      index: 1,
    });
    expect(confirmQueueShortcut(key("Enter"), queue)).toEqual({
      kind: "confirm",
    });
    expect(confirmQueueShortcut(key("s", "KeyS"), queue)).toEqual({
      kind: "skip",
    });
    expect(confirmQueueShortcut(key("b", "KeyB"), null)).toEqual({
      kind: "back",
    });
  });

  test("S and B work by key position on a Korean keyboard", () => {
    expect(confirmQueueShortcut(key("ㄴ", "KeyS"), queue)).toEqual({
      kind: "skip",
    });
    expect(confirmQueueShortcut(key("ㅠ", "KeyB"), queue)).toEqual({
      kind: "back",
    });
  });

  test("a focused button or link keeps its own Enter", () => {
    expect(
      confirmQueueShortcut(key("Enter"), { tagName: "BUTTON" }),
    ).toBeNull();
    expect(confirmQueueShortcut(key("Enter"), { tagName: "A" })).toBeNull();
    // Other keys still work while a button has focus.
    expect(
      confirmQueueShortcut(key("s", "KeyS"), { tagName: "BUTTON" }),
    ).toEqual({
      kind: "skip",
    });
  });

  test("held keys, modifiers and text fields are left alone", () => {
    expect(
      confirmQueueShortcut(key("Enter", "", { repeat: true }), queue),
    ).toBeNull();
    expect(
      confirmQueueShortcut(key("s", "KeyS", { ctrlKey: true }), queue),
    ).toBeNull();
    expect(confirmQueueShortcut(key("1"), { tagName: "INPUT" })).toBeNull();
    expect(
      confirmQueueShortcut(key("s", "KeyS"), {
        tagName: "DIV",
        isContentEditable: true,
      }),
    ).toBeNull();
    expect(confirmQueueShortcut(key("x", "KeyX"), queue)).toBeNull();
  });
});
