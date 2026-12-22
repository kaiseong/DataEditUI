/** Episode viewer playback speed: 0.25× to 3× in 0.25 steps, remembered per browser. */

export const PLAYBACK_RATE_STORAGE_KEY = "datasetui.v1.playback-rate";
export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 3;
export const PLAYBACK_RATE_STEP = 0.25;
export const DEFAULT_PLAYBACK_RATE = 1;

export const PLAYBACK_RATES: readonly number[] = Array.from(
  {
    length:
      Math.round((MAX_PLAYBACK_RATE - MIN_PLAYBACK_RATE) / PLAYBACK_RATE_STEP) +
      1,
  },
  (_, index) => MIN_PLAYBACK_RATE + index * PLAYBACK_RATE_STEP,
);

/** Snap any input to the nearest allowed rate; anything unusable becomes 1×. */
export function normalizePlaybackRate(value: unknown): number {
  const rate = typeof value === "string" ? Number(value) : value;
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return DEFAULT_PLAYBACK_RATE;
  }
  const clamped = Math.min(
    MAX_PLAYBACK_RATE,
    Math.max(MIN_PLAYBACK_RATE, rate),
  );
  const steps = Math.round((clamped - MIN_PLAYBACK_RATE) / PLAYBACK_RATE_STEP);
  return MIN_PLAYBACK_RATE + steps * PLAYBACK_RATE_STEP;
}

export function formatPlaybackRate(rate: number): string {
  return `${Number(rate.toFixed(2))}×`;
}

export function storedPlaybackRate(): number {
  try {
    const raw = localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY);
    return raw === null ? DEFAULT_PLAYBACK_RATE : normalizePlaybackRate(raw);
  } catch {
    return DEFAULT_PLAYBACK_RATE;
  }
}

export function storePlaybackRate(rate: number): void {
  try {
    localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(rate));
  } catch {
    // Private browsing may block storage; the rate still applies for this page.
  }
}
