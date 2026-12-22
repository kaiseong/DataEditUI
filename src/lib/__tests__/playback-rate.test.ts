import { describe, expect, test } from "bun:test";
import {
  PLAYBACK_RATES,
  formatPlaybackRate,
  normalizePlaybackRate,
} from "../playback-rate";

describe("playback rate", () => {
  test("offers 0.25× to 3× in 0.25 steps", () => {
    expect(PLAYBACK_RATES).toEqual([
      0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3,
    ]);
  });

  test("snaps to the nearest allowed rate and clamps the range", () => {
    expect(normalizePlaybackRate(1.3)).toBe(1.25);
    expect(normalizePlaybackRate(1.4)).toBe(1.5);
    expect(normalizePlaybackRate(0)).toBe(0.25);
    expect(normalizePlaybackRate(10)).toBe(3);
    expect(normalizePlaybackRate("1.5")).toBe(1.5);
  });

  test("falls back to 1× for unusable input", () => {
    expect(normalizePlaybackRate(Number.NaN)).toBe(1);
    expect(normalizePlaybackRate("fast")).toBe(1);
    expect(normalizePlaybackRate(null)).toBe(1);
    expect(normalizePlaybackRate(undefined)).toBe(1);
  });

  test("formats without trailing zeros", () => {
    expect(formatPlaybackRate(1)).toBe("1×");
    expect(formatPlaybackRate(0.25)).toBe("0.25×");
    expect(formatPlaybackRate(1.5)).toBe("1.5×");
  });
});
