import { describe, expect, test } from "bun:test";
import {
  labelAnchor,
  maskBounds,
  maskEdgePath,
  maskFillPath,
  maskFromRgba,
  maskName,
  sampleFillIds,
} from "../sample-mask-fill";

/** A mask from rows of "#" (object) and "." (outside). */
function grid(rows: string[]) {
  const width = rows[0].length;
  const mask = new Uint8Array(
    rows.flatMap((row) => [...row].map((cell) => (cell === "#" ? 1 : 0))),
  );
  return { mask, width, height: rows.length };
}

describe("sample mask fill", () => {
  test("only objects with pixels and a mask file are filled", () => {
    const sample = {
      object_masks: { "3": 120, "1": 40, "2": 0, "5": 9 },
      robot_objects: [
        { object_id: 7, area_pixels: 300 },
        { object_id: 8, area_pixels: 0 },
      ],
      artifacts: {
        "mask.png": "a",
        "object-1.png": "b",
        "object-2.png": "c",
        "object-3.png": "d",
        "object-7.png": "e",
        "object-8.png": "f",
      },
    };
    // 2 and 8 have no pixels, 5 has no file.
    expect(sampleFillIds(sample)).toEqual([1, 3, 7]);
    expect(sampleFillIds({ artifacts: {} })).toEqual([]);
    expect(maskName(12)).toBe("object-12.png");
  });

  test("luminance times alpha, half or more, is the object", () => {
    const rgba = [
      ...[255, 255, 255, 255], // white
      ...[0, 0, 0, 255], // black
      ...[128, 128, 128, 255], // just bright enough
      ...[127, 127, 127, 255], // just too dark
      ...[255, 255, 255, 100], // white but mostly transparent
      ...[0, 255, 0, 255], // green: luminance 149.7
    ];
    expect([...maskFromRgba(rgba, 6, 1)]).toEqual([1, 0, 1, 0, 0, 1]);
  });

  test("bounds are the box around the pixels, one past the last", () => {
    const { mask, width, height } = grid([".....", "..##.", ".###.", "....."]);
    expect(maskBounds(mask, width, height)).toEqual({
      x0: 1,
      y0: 1,
      x1: 4,
      y1: 3,
    });
    const empty = grid(["...", "..."]);
    expect(maskBounds(empty.mask, empty.width, empty.height)).toBeNull();
    const full = grid(["##", "##"]);
    expect(maskBounds(full.mask, 2, 2)).toEqual({ x0: 0, y0: 0, x1: 2, y1: 2 });
  });

  test("the fill is one rectangle per run of a row", () => {
    const { mask, width, height } = grid(["#.##", "....", ".##."]);
    expect(maskFillPath(mask, width, height)).toBe(
      "M0 0h1v1h-1z" + "M2 0h2v1h-2z" + "M1 2h2v1h-2z",
    );
    const empty = grid(["..", ".."]);
    expect(maskFillPath(empty.mask, 2, 2)).toBe("");
  });

  test("the edge runs between the object and what is outside it", () => {
    // One pixel in the middle: its four sides.
    const one = grid(["...", ".#.", "..."]);
    expect(maskEdgePath(one.mask, 3, 3)).toBe("M1 1h1M1 2h1M1 1v1M2 1v1");
    // A 2×2 block: each side is one joined run, nothing inside.
    const block = grid(["....", ".##.", ".##.", "...."]);
    expect(maskEdgePath(block.mask, 4, 4)).toBe("M1 1h2M1 3h2M1 1v2M3 1v2");
    // At the picture's border the border itself is the edge.
    const corner = grid(["#.", ".."]);
    expect(maskEdgePath(corner.mask, 2, 2)).toBe("M0 0h1M0 1h1M0 0v1M1 0v1");
    const empty = grid(["..", ".."]);
    expect(maskEdgePath(empty.mask, 2, 2)).toBe("");
  });

  test("the label hangs from the box's top-left corner, in percent", () => {
    expect(
      labelAnchor({ x0: 160, y0: 120, x1: 320, y1: 240 }, 640, 480),
    ).toEqual({ left: 25, top: 25 });
    expect(labelAnchor({ x0: 0, y0: 0, x1: 1, y1: 1 }, 640, 480)).toEqual({
      left: 0,
      top: 0,
    });
  });
});
