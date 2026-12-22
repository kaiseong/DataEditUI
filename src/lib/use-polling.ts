import { useEffect, useRef } from "react";

/** Wait after a load that threw before trying again. */
export const POLL_ERROR_RETRY_MS = 5000;

/** Fast while work runs, slow otherwise. */
export function pollDelay(
  busy: boolean,
  busyMs: number,
  idleMs: number,
): number {
  return busy ? busyMs : idleMs;
}

/** The tab's visibility, as `document` tells it (a stand-in in tests). */
export type PollingPage = {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type PollingOptions = {
  /**
   * While the tab is hidden: null (the default) asks nothing until it shows
   * again; a number keeps asking, at least that far apart (the job dock,
   * whose tab title tells a background tab that a job ended).
   */
  hiddenMs?: number | null;
  /** Wait before the first load: the page holds a fresh answer already. */
  firstDelayMs?: number;
};

/**
 * Calls `load` now (or after `firstDelayMs`) and again after the delay it
 * returns; null stops the loop for good. One request at a time: the next one
 * is scheduled only after the previous answer, and a load that throws is
 * tried again after POLL_ERROR_RETRY_MS. A hidden tab pauses the loop, or
 * slows it to `hiddenMs`; showing the tab again loads at once. The returned
 * function stops the loop and aborts the request in flight.
 */
export function startPolling(
  load: (signal: AbortSignal) => Promise<number | null>,
  { hiddenMs = null, firstDelayMs = 0 }: PollingOptions = {},
  page: PollingPage = document,
): () => void {
  let active = true;
  let running = false;
  // The load answered null: nothing more until the loop is started again.
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const run = async () => {
    timer = undefined;
    if (!active || running || finished) return;
    // Paused: the visibility listener runs the loop again.
    if (page.hidden && hiddenMs === null) return;
    running = true;
    let delay: number | null;
    try {
      delay = await load(controller.signal);
    } catch {
      delay = POLL_ERROR_RETRY_MS;
    } finally {
      running = false;
    }
    if (!active) return;
    if (delay === null) {
      finished = true;
      return;
    }
    timer = setTimeout(
      run,
      page.hidden && hiddenMs !== null ? Math.max(delay, hiddenMs) : delay,
    );
  };
  const onVisibility = () => {
    if (page.hidden || !active || running || finished) return;
    if (timer !== undefined) clearTimeout(timer);
    void run();
  };
  page.addEventListener("visibilitychange", onVisibility);
  if (firstDelayMs > 0) timer = setTimeout(run, firstDelayMs);
  else void run();
  return () => {
    active = false;
    controller.abort();
    if (timer !== undefined) clearTimeout(timer);
    page.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * startPolling for a component: the newest `load` is called each time, and a
 * new `key` (or `enabled`, or option) restarts the loop and aborts the
 * request in flight.
 */
export function usePolling(
  load: (signal: AbortSignal) => Promise<number | null>,
  key: string,
  enabled = true,
  { hiddenMs = null, firstDelayMs = 0 }: PollingOptions = {},
): void {
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  useEffect(() => {
    if (!enabled) return;
    return startPolling((signal) => latest.current(signal), {
      hiddenMs,
      firstDelayMs,
    });
  }, [key, enabled, hiddenMs, firstDelayMs]);
}

/**
 * `run` for a burst of calls, at most once per `spacingMs`: at once when it
 * last ran that long ago, otherwise once when the spacing is over (the calls
 * meanwhile join that one). `cancel` drops a run still waiting.
 */
export function throttle(
  run: () => void,
  spacingMs: number,
): { call: () => void; cancel: () => void } {
  let last = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call() {
      if (timer !== undefined) return;
      timer = setTimeout(
        () => {
          timer = undefined;
          last = Date.now();
          run();
        },
        Math.max(0, last + spacingMs - Date.now()),
      );
    },
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Resolves at once in a shown tab (or without a page, as on the server); in a
 * hidden tab, when it shows again.
 */
export function pageVisible(
  page: PollingPage | undefined = globalThis.document,
): Promise<void> {
  if (!page?.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    const onVisibility = () => {
      if (page.hidden) return;
      page.removeEventListener("visibilitychange", onVisibility);
      resolve();
    };
    page.addEventListener("visibilitychange", onVisibility);
  });
}
