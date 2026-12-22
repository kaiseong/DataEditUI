import { describe, expect, test } from "bun:test";
import {
  badgeAt,
  badgePickName,
  candidateAt,
  candidateNumber,
  candidateShape,
  chosenAt,
  contextWindow,
  coverField,
  placeBadges,
} from "../candidate-shapes";

/** A width x height mask with the rectangle [x0, x1) x [y0, y1) set. */
function rect(
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  const mask = new Uint8Array(width * height);
  for (let y = y0; y < y1; y += 1)
    for (let x = x0; x < x1; x += 1) mask[y * width + x] = 1;
  return mask;
}

describe("candidateShape", () => {
  test("box, area and paths of a mask", () => {
    const shape = candidateShape(rect(8, 6, 2, 1, 5, 4), 8, 6);
    expect(shape?.bounds).toEqual({ x0: 2, y0: 1, x1: 5, y1: 4 });
    expect(shape?.area).toBe(9);
    expect(shape?.edge).toContain("M2 1h3");
    expect(shape?.fill).toContain("M2 1h3v1h-3z");
  });

  test("an empty mask has no shape", () => {
    expect(candidateShape(new Uint8Array(12), 4, 3)).toBeNull();
  });
});

describe("chosenAt", () => {
  const big = candidateShape(rect(10, 10, 0, 0, 8, 8), 10, 10)!;
  const small = candidateShape(rect(10, 10, 2, 2, 4, 4), 10, 10)!;

  test("only chosen ones count; where two chosen hold it, the smaller", () => {
    const items = [
      { id: "big", shape: big, chosen: true },
      { id: "small", shape: small, chosen: false },
    ];
    expect(chosenAt(items, 0.25, 0.25)?.id).toBe("big");
    items[1].chosen = true;
    expect(chosenAt(items, 0.25, 0.25)?.id).toBe("small");
    expect(chosenAt(items, 0.95, 0.95)).toBeNull();
    expect(chosenAt([{ ...items[0], chosen: false }], 0.5, 0.5)).toBeNull();
  });
});

describe("badgePickName", () => {
  test("says what a press does", () => {
    expect(badgePickName("3", true, true)).toBe("후보 3 · 지금 보정 대상");
    expect(badgePickName("3", true, false)).toBe(
      "후보 3 · 보정 대상으로 고르기",
    );
    expect(badgePickName("12", false, false)).toBe(
      "후보 12 · 선택하고 보정 대상으로 고르기",
    );
  });
});

describe("candidateAt", () => {
  const big = candidateShape(rect(10, 10, 0, 0, 8, 8), 10, 10)!;
  const small = candidateShape(rect(10, 10, 2, 2, 4, 4), 10, 10)!;
  const items = [
    { id: "big", shape: big },
    { id: "small", shape: small },
  ];

  test("where two hold the point, the smaller one", () => {
    expect(candidateAt(items, 0.25, 0.25)?.id).toBe("small");
    expect(candidateAt([...items].reverse(), 0.25, 0.25)?.id).toBe("small");
  });

  test("a point only the larger holds, and a point none holds", () => {
    expect(candidateAt(items, 0.65, 0.65)?.id).toBe("big");
    expect(candidateAt(items, 0.95, 0.95)).toBeNull();
    expect(candidateAt(items, -0.1, 0.5)).toBeNull();
    expect(candidateAt(items, 1, 0.5)).toBeNull();
  });
});

describe("contextWindow", () => {
  test("a third of the frame in its shape, centred on the candidate", () => {
    expect(
      contextWindow({ x0: 300, y0: 230, x1: 340, y1: 250 }, 640, 480),
    ).toEqual({ x: 214, y: 160, w: 213, h: 160 });
  });

  test("every small candidate gets the same window size", () => {
    const a = contextWindow({ x0: 10, y0: 10, x1: 20, y1: 20 }, 640, 480);
    const b = contextWindow({ x0: 500, y0: 300, x1: 580, y1: 380 }, 640, 480);
    expect([a.w, a.h]).toEqual([b.w, b.h]);
  });

  test("kept inside the frame at its edges", () => {
    expect(contextWindow({ x0: 0, y0: 3, x1: 6, y1: 17 }, 640, 480)).toEqual({
      x: 0,
      y: 0,
      w: 213,
      h: 160,
    });
    expect(
      contextWindow({ x0: 600, y0: 440, x1: 640, y1: 480 }, 640, 480),
    ).toEqual({ x: 427, y: 320, w: 213, h: 160 });
  });

  test("grown in the frame's shape for a box that does not fit", () => {
    const cut = contextWindow({ x0: 100, y0: 0, x1: 500, y1: 100 }, 640, 480);
    expect(cut.w).toBeGreaterThanOrEqual(400);
    expect(cut.w / cut.h).toBeCloseTo(640 / 480, 1);
    expect(cut.x).toBeLessThanOrEqual(100);
    expect(cut.x + cut.w).toBeGreaterThanOrEqual(500);
  });

  test("a portrait frame gives a portrait window", () => {
    const cut = contextWindow({ x0: 200, y0: 300, x1: 230, y1: 340 }, 480, 640);
    expect([cut.w, cut.h]).toEqual([160, 213]);
  });
});

describe("placeBadges", () => {
  const badge = { w: 10, h: 6, gap: 2 };
  const shapeOf = (mask: Uint8Array) => candidateShape(mask, 100, 60)!;
  /** Pixels of `mask` under a badge centred at `place` (percent). */
  function covered(
    mask: Uint8Array,
    place: { left: number; top: number },
  ): number {
    const x0 = Math.round(place.left - badge.w / 2);
    const y0 = Math.round((place.top / 100) * 60 - badge.h / 2);
    let sum = 0;
    for (let y = y0; y < y0 + badge.h; y += 1)
      for (let x = x0; x < x0 + badge.w; x += 1) sum += mask[y * 100 + x];
    return sum;
  }

  test("a lone candidate's badge stands above its top row", () => {
    const [place] = placeBadges(
      [shapeOf(rect(100, 60, 40, 30, 50, 40))],
      badge,
    );
    // Over the middle of its top row (to the pixel).
    expect(Math.abs(place.left - 45)).toBeLessThanOrEqual(1);
    // Centre 2 px gap + 3 px half height above row 30.
    expect((place.top / 100) * 60).toBeCloseTo(25, 6);
  });

  test("a badge does not sit on a neighbour right above it", () => {
    // Candidate 0 lies right above candidate 4: above 4 is 0's body.
    const zero = rect(100, 60, 30, 10, 60, 24);
    const four = rect(100, 60, 30, 26, 60, 40);
    const places = placeBadges([shapeOf(zero), shapeOf(four)], badge);
    expect(covered(zero, places[1])).toBe(0);
    expect(covered(four, places[0])).toBe(0);
  });

  test("badges do not overlap each other", () => {
    // Two candidates whose topmost pixels are side by side.
    const shapes = [
      shapeOf(rect(100, 60, 40, 20, 43, 40)),
      shapeOf(rect(100, 60, 44, 20, 47, 40)),
    ];
    const [a, b] = placeBadges(shapes, badge);
    const apart =
      Math.abs(a.left - b.left) >= badge.w ||
      Math.abs(((a.top - b.top) / 100) * 60) >= badge.h;
    expect(apart).toBe(true);
  });

  test("a candidate at the frame's top edge gets its badge off itself", () => {
    const top = rect(100, 60, 20, 0, 80, 30);
    const [place] = placeBadges([shapeOf(top)], badge);
    expect(covered(top, place)).toBe(0);
  });

  test("with no free spot beside it the badge goes inside its own candidate", () => {
    // B in a hole of A: every spot around B is A's.
    const b = rect(100, 60, 40, 20, 60, 40);
    const a = rect(100, 60, 0, 0, 100, 60);
    for (let i = 0; i < a.length; i += 1) if (b[i]) a[i] = 0;
    const [, place] = placeBadges([shapeOf(a), shapeOf(b)], badge);
    expect(covered(a, place)).toBe(0);
    expect(covered(b, place)).toBe(badge.w * badge.h);
  });

  test("Labeling: a badge stays off a hint marker (keep-off box)", () => {
    const shape = shapeOf(rect(100, 60, 40, 30, 50, 40));
    const [free] = placeBadges([shape], badge);
    // A point right where the badge would go (above the top row).
    const x = Math.round(free.left);
    const y = Math.round((free.top / 100) * 60);
    const marker = { x0: x - 2, y0: y - 2, x1: x + 2, y1: y + 2 };
    const [place] = placeBadges([shape], badge, undefined, {
      rects: [marker],
    });
    const x0 = Math.round(place.left - badge.w / 2);
    const y0 = Math.round((place.top / 100) * 60 - badge.h / 2);
    const apart =
      x0 >= marker.x1 ||
      x0 + badge.w <= marker.x0 ||
      y0 >= marker.y1 ||
      y0 + badge.h <= marker.y0;
    expect(apart).toBe(true);
  });

  test("Labeling: a badge stays off a chosen candidate, its own too", () => {
    // B in a hole of A, B chosen: its badge goes onto A rather than onto B,
    // where the points go (without the keep-off it sits inside B).
    const b = rect(100, 60, 40, 20, 60, 40);
    const a = rect(100, 60, 0, 0, 100, 60);
    for (let i = 0; i < a.length; i += 1) if (b[i]) a[i] = 0;
    const shapes = [shapeOf(a), shapeOf(b)];
    const [, place] = placeBadges(shapes, badge, undefined, {
      field: coverField([shapes[1]]),
    });
    expect(covered(b, place)).toBe(0);
  });

  test("a frame-filling candidate keeps its badge inside the frame", () => {
    const [place] = placeBadges([shapeOf(rect(100, 60, 0, 0, 100, 60))], badge);
    expect(place.left - badge.w / 2).toBeGreaterThanOrEqual(0);
    expect((place.top / 100) * 60 - badge.h / 2).toBeGreaterThanOrEqual(0);
  });

  test("the cover table counts every candidate on a pixel", () => {
    const field = coverField([
      shapeOf(rect(100, 60, 0, 0, 10, 10)),
      shapeOf(rect(100, 60, 5, 5, 10, 10)),
    ])!;
    expect(field.sums[60 * 101 + 100]).toBe(125);
  });
});

test("badgeAt: the badge whose box holds the point, the last drawn first", () => {
  const places = [
    { left: 50, top: 50 },
    { left: 52, top: 50 },
  ];
  const half = { x: 0.03, y: 0.02 };
  expect(badgeAt(places, half, 0.52, 0.5)).toBe(1);
  expect(badgeAt(places, half, 0.475, 0.5)).toBe(0);
  expect(badgeAt(places, half, 0.6, 0.5)).toBe(-1);
});

test("candidateNumber is the N of 후보 N, else the place in the list", () => {
  expect(candidateNumber("3-12", 0)).toBe("12");
  expect(candidateNumber("odd", 4)).toBe("5");
});
