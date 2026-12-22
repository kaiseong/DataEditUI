/**
 * Pieces of the viewer charts that follow the playback time or the mouse, kept
 * apart from the plotted lines so those are not drawn again on every tick.
 */

/** The point whose values a chart reads out at `time`: the first at or after it. */
export function closestPointIndex(
  points: readonly { timestamp?: number }[],
  time: number,
): number {
  if (!points.length) return 0;
  const index = points.findIndex(
    (point) => (point.timestamp ?? Number.NaN) >= time,
  );
  return index === -1 ? points.length - 1 : index;
}

/**
 * How far across the plot `time` lies (0 = first point, 1 = last), or null
 * when the plot does not show it.
 */
export function cursorFraction(
  time: number,
  first: number,
  last: number,
): number | null {
  if (![time, first, last].every(Number.isFinite)) return null;
  if (last <= first) return time === first ? 0.5 : null;
  if (time < first || time > last) return null;
  return (time - first) / (last - first);
}

/** The time under the mouse, shared by every chart of an episode. */
export type HoverStore = {
  get: () => number | null;
  set: (time: number | null) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createHoverStore(): HoverStore {
  let hovered: number | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => hovered,
    set: (time) => {
      if (time === hovered) return;
      hovered = time;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
