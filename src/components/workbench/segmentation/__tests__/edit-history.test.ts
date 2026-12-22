import { describe, expect, test } from "bun:test";
import {
  EDIT_HISTORY_LIMIT,
  emptyEditHistory,
  historyShortcut,
  recordEdit,
  redoEdit,
  undoEdit,
} from "../edit-history";

describe("edit history", () => {
  test("undo and redo walk the recorded steps", () => {
    let history = emptyEditHistory<string>();
    history = recordEdit(history, "a");
    history = recordEdit(history, "b");
    const back = undoEdit(history, "c")!;
    expect(back.value).toBe("b");
    const again = undoEdit(back.history, back.value)!;
    expect(again.value).toBe("a");
    expect(undoEdit(again.history, again.value)).toBeNull();
    const forward = redoEdit(again.history, again.value)!;
    expect(forward.value).toBe("b");
    expect(redoEdit(forward.history, forward.value)!.value).toBe("c");
  });

  test("one brush stroke or drag is one step", () => {
    let history = emptyEditHistory<string>();
    history = recordEdit(history, "before", "stroke:1");
    history = recordEdit(history, "mid-1", "stroke:1");
    history = recordEdit(history, "mid-2", "stroke:1");
    expect(history.past).toEqual(["before"]);
    history = recordEdit(history, "after", "stroke:2");
    expect(history.past).toEqual(["before", "after"]);
  });

  test("a new edit drops the redo steps", () => {
    let history = recordEdit(emptyEditHistory<string>(), "a");
    const back = undoEdit(history, "b")!;
    history = recordEdit(back.history, "a");
    expect(history.future).toEqual([]);
    expect(redoEdit(history, "x")).toBeNull();
  });

  test("the same starting state is recorded once (updater called twice)", () => {
    const state = { prompts: [] };
    let history = recordEdit(emptyEditHistory<object>(), state);
    history = recordEdit(history, state);
    expect(history.past).toHaveLength(1);
  });

  test("keeps at most the limit of steps", () => {
    let history = emptyEditHistory<number>();
    for (let index = 0; index < EDIT_HISTORY_LIMIT + 5; index += 1)
      history = recordEdit(history, index);
    expect(history.past).toHaveLength(EDIT_HISTORY_LIMIT);
    expect(history.past[0]).toBe(5);
  });

  test("shortcuts: Ctrl/Cmd+Z, Ctrl+Shift+Z and Ctrl+Y", () => {
    const key = (
      value: string,
      extra: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }>,
    ) => ({
      key: value,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      ...extra,
    });
    expect(historyShortcut(key("z", { ctrlKey: true }))).toBe("undo");
    expect(historyShortcut(key("z", { metaKey: true }))).toBe("undo");
    expect(historyShortcut(key("Z", { ctrlKey: true, shiftKey: true }))).toBe(
      "redo",
    );
    expect(historyShortcut(key("y", { ctrlKey: true }))).toBe("redo");
    expect(historyShortcut(key("z", {}))).toBeNull();
    // Korean IME: the physical key still counts.
    expect(
      historyShortcut({ ...key("ㅋ", { ctrlKey: true }), code: "KeyZ" }),
    ).toBe("undo");
  });
});
