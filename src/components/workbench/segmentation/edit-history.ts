/** Steps kept for 되돌리기 while one object is edited. */
export const EDIT_HISTORY_LIMIT = 100;

/**
 * Undo/redo of the object being edited, in the browser only. `group` names
 * the step still being made (one brush stroke, one point drag, typing in one
 * field): its later edits join that step instead of adding one each.
 */
export type EditHistory<T> = {
  past: T[];
  future: T[];
  group: string | null;
};

export function emptyEditHistory<T>(): EditHistory<T> {
  return { past: [], future: [], group: null };
}

/**
 * Remember `before` as the state an edit started from. An edit in the same
 * `group` as the previous one joins its step; any edit drops the redo steps.
 * Recording the same `before` twice (React may call an updater twice) adds
 * one step.
 */
export function recordEdit<T>(
  history: EditHistory<T>,
  before: T,
  group: string | null = null,
): EditHistory<T> {
  if (group !== null && group === history.group)
    return history.future.length ? { ...history, future: [] } : history;
  if (history.past[history.past.length - 1] === before)
    return { past: history.past, future: [], group };
  return {
    past: [...history.past, before].slice(-EDIT_HISTORY_LIMIT),
    future: [],
    group,
  };
}

/** Step back from `current`, or null when there is nothing to undo. */
export function undoEdit<T>(
  history: EditHistory<T>,
  current: T,
): { history: EditHistory<T>; value: T } | null {
  if (!history.past.length) return null;
  return {
    value: history.past[history.past.length - 1],
    history: {
      past: history.past.slice(0, -1),
      future: [current, ...history.future],
      group: null,
    },
  };
}

/** Step forward again, or null when nothing was undone. */
export function redoEdit<T>(
  history: EditHistory<T>,
  current: T,
): { history: EditHistory<T>; value: T } | null {
  if (!history.future.length) return null;
  return {
    value: history.future[0],
    history: {
      past: [...history.past, current].slice(-EDIT_HISTORY_LIMIT),
      future: history.future.slice(1),
      group: null,
    },
  };
}

/** What a key press asks of the history (focus in a text field keeps its own undo). */
export function historyShortcut(event: {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): "undo" | "redo" | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.code === "KeyZ" ? "z" : event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  if (
    (event.code === "KeyY" || event.key.toLowerCase() === "y") &&
    !event.shiftKey
  )
    return "redo";
  return null;
}
