import { describe, expect, test } from "bun:test";
import { validFrameTimeline } from "../time-context";

describe("source frame timeline", () => {
  const timestamps = [0, 0.031, 0.072, 0.11];

  test("rejects invalid timelines without renumbering surviving rows", () => {
    for (const times of [
      [0, NaN, 0.1],
      [0, -0.1],
      [0.1, 0],
      [0, 0],
      [0, 0.2],
    ]) {
      expect(validFrameTimeline(times, 0.14)).toEqual([]);
    }
    expect(validFrameTimeline(timestamps, 0.14)).toBe(timestamps);
  });
});
