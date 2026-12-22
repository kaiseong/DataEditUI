import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  pageVisible,
  POLL_ERROR_RETRY_MS,
  startPolling,
  throttle,
  type PollingPage,
} from "../use-polling";

/** A tab whose visibility the test sets. */
function fakePage(hidden = false) {
  const target = new EventTarget();
  const page = {
    hidden,
    addEventListener: (type: string, listener: () => void) =>
      target.addEventListener(type, listener),
    removeEventListener: (type: string, listener: () => void) =>
      target.removeEventListener(type, listener),
  };
  const show = (shown: boolean) => {
    page.hidden = !shown;
    target.dispatchEvent(new Event("visibilitychange"));
  };
  return { page: page as PollingPage, show };
}

/** Let awaited loads finish (microtasks only: timers are fake). */
async function settle() {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

async function advance(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

describe("startPolling", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("loads now and again after the delay the load returns", async () => {
    const { page } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        return 1000;
      },
      {},
      page,
    );
    await settle();
    expect(calls).toBe(1);
    await advance(999);
    expect(calls).toBe(1);
    await advance(1);
    expect(calls).toBe(2);
    stop();
    await advance(5000);
    expect(calls).toBe(2);
  });

  test("a hidden tab asks nothing; showing it again loads at once", async () => {
    const { page, show } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        return 1000;
      },
      {},
      page,
    );
    await settle();
    show(false);
    await advance(60_000);
    expect(calls).toBe(1);
    show(true);
    await settle();
    expect(calls).toBe(2);
    await advance(1000);
    expect(calls).toBe(3);
    stop();
  });

  test("hiddenMs slows a hidden tab instead of pausing it", async () => {
    const { page, show } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        return 5000;
      },
      { hiddenMs: 60_000 },
      page,
    );
    await settle();
    show(false);
    // The wait already set runs out; the next one is a minute.
    await advance(5000);
    expect(calls).toBe(2);
    await advance(59_999);
    expect(calls).toBe(2);
    await advance(1);
    expect(calls).toBe(3);
    show(true);
    await settle();
    expect(calls).toBe(4);
    stop();
  });

  test("null stops for good: showing the tab again does not restart it", async () => {
    const { page, show } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        return null;
      },
      {},
      page,
    );
    await settle();
    show(false);
    show(true);
    await advance(60_000);
    expect(calls).toBe(1);
    stop();
  });

  test("firstDelayMs waits before the first load", async () => {
    const { page } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        return 2500;
      },
      { firstDelayMs: 2500 },
      page,
    );
    await settle();
    expect(calls).toBe(0);
    await advance(2500);
    expect(calls).toBe(1);
    stop();
  });

  test("a load that throws is tried again later", async () => {
    const { page } = fakePage();
    let calls = 0;
    const stop = startPolling(
      async () => {
        calls += 1;
        throw new Error("offline");
      },
      {},
      page,
    );
    await settle();
    await advance(POLL_ERROR_RETRY_MS - 1);
    expect(calls).toBe(1);
    await advance(1);
    expect(calls).toBe(2);
    stop();
  });

  test("one request at a time; stopping aborts the one in flight", async () => {
    const { page, show } = fakePage();
    const signals: AbortSignal[] = [];
    let answer: (delay: number | null) => void = () => {};
    const stop = startPolling(
      (signal) => {
        signals.push(signal);
        return new Promise<number | null>((resolve) => (answer = resolve));
      },
      {},
      page,
    );
    await settle();
    // Showing the tab while a load runs starts no second one.
    show(false);
    show(true);
    await settle();
    expect(signals).toHaveLength(1);
    stop();
    expect(signals[0].aborted).toBe(true);
    answer(1000);
    await advance(5000);
    expect(signals).toHaveLength(1);
  });
});

describe("throttle", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("a burst runs at once and then once more at the end of the spacing", async () => {
    let runs = 0;
    const look = throttle(() => (runs += 1), 1000);
    look.call();
    await advance(0);
    expect(runs).toBe(1);
    // An object shared to many episodes: one call per queued preview.
    for (let call = 0; call < 50; call += 1) {
      look.call();
      await advance(10);
    }
    expect(runs).toBe(1);
    await advance(500);
    expect(runs).toBe(2);
    await advance(5000);
    expect(runs).toBe(2);
  });

  test("a call long after the last run runs at once", async () => {
    let runs = 0;
    const look = throttle(() => (runs += 1), 1000);
    look.call();
    await advance(0);
    await advance(3000);
    look.call();
    await advance(0);
    expect(runs).toBe(2);
  });

  test("cancel drops the waiting run", async () => {
    let runs = 0;
    const look = throttle(() => (runs += 1), 1000);
    look.call();
    await advance(0);
    look.call();
    look.cancel();
    await advance(2000);
    expect(runs).toBe(1);
  });
});

describe("pageVisible", () => {
  test("resolves at once in a shown tab or without a page", async () => {
    await pageVisible(fakePage().page);
    await pageVisible(undefined);
  });

  test("in a hidden tab, resolves when it shows again", async () => {
    const { page, show } = fakePage(true);
    let resolved = false;
    const waiting = pageVisible(page).then(() => (resolved = true));
    await settle();
    expect(resolved).toBe(false);
    show(false);
    await settle();
    expect(resolved).toBe(false);
    show(true);
    await waiting;
    expect(resolved).toBe(true);
  });
});
