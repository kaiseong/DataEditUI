import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  closestPointIndex,
  createHoverStore,
  cursorFraction,
} from "../chart-cursor";
import { SeriesLegend } from "@/components/data-recharts";

test("the read-out uses the first point at or after the time, else the last", () => {
  const points = [{ timestamp: 0 }, { timestamp: 0.5 }, { timestamp: 1 }];
  expect(closestPointIndex(points, 0.2)).toBe(1);
  expect(closestPointIndex(points, 0.5)).toBe(1);
  expect(closestPointIndex(points, 7)).toBe(2);
  expect(closestPointIndex(points, -1)).toBe(0);
  expect(closestPointIndex([], 1)).toBe(0);
});

test("the time cursor sits across the plot and hides outside it", () => {
  expect(cursorFraction(2, 0, 8)).toBe(0.25);
  expect(cursorFraction(0, 0, 8)).toBe(0);
  expect(cursorFraction(8, 0, 8)).toBe(1);
  // A selected range shows only part of the episode.
  expect(cursorFraction(1, 2, 8)).toBeNull();
  expect(cursorFraction(9, 2, 8)).toBeNull();
  // One point: the line is in the middle when the time is that point.
  expect(cursorFraction(3, 3, 3)).toBe(0.5);
  expect(cursorFraction(4, 3, 3)).toBeNull();
  expect(cursorFraction(Number.NaN, 0, 1)).toBeNull();
});

test("hover listeners hear only real changes", () => {
  const hover = createHoverStore();
  let calls = 0;
  const stop = hover.subscribe(() => calls++);
  hover.set(1.5);
  hover.set(1.5);
  expect(hover.get()).toBe(1.5);
  hover.set(null);
  expect(calls).toBe(2);
  stop();
  hover.set(2);
  expect(calls).toBe(2);
});

test("the legend shows each series' value and a dash where there is none", () => {
  const html = renderToStaticMarkup(
    createElement(SeriesLegend, {
      groups: {
        "observation.state": ["observation.state | 0", "observation.state | 1"],
      },
      singles: ["gripper"],
      groupColorMap: { "observation.state": "#f97316", gripper: "#3b82f6" },
      visibleKeys: ["observation.state | 0", "gripper"],
      setHiddenKeys: () => {},
      values: {
        "observation.state | 0": 0.123,
        "observation.state | 1": 2,
        timestamp: 1,
      },
    }),
  );
  expect(html).toContain("0.12");
  // A hidden series still reads out, in the muted colour.
  expect(html).toContain('text-slate-600">2.00');
  expect(html).toContain("–");
});
