import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";

// The typeface is a pair: Inter for Latin and digits, Noto Sans KR for Hangul.
// Hangul ships at 400 / 500 / 700 only, so 600 and 650 take the 700 face by
// font matching. A 600 Hangul face, another family or a changed order fails
// here.

const LAYOUT = "src/app/layout.tsx";
const TOKENS = "src/app/globals.css";
const FONTS = "src/app/fonts";

describe("typeface", () => {
  test("the layout loads Inter and three Hangul faces, nothing else", async () => {
    const layout = await Bun.file(LAYOUT).text();
    const files = [...layout.matchAll(/"\.\/fonts\/([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(files).toEqual([
      "InterLatin.woff2",
      "NotoSansKR-Regular.subset.woff2",
      "NotoSansKR-Medium.subset.woff2",
      "NotoSansKR-Bold.subset.woff2",
    ]);
    const weights = [...layout.matchAll(/weight: "([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(weights).toEqual(["100 900", "400", "500", "700"]);
    expect(layout.match(/display: "swap"/g)).toHaveLength(2);
    expect(layout).toContain("${inter.variable} ${notoSansKr.variable}");
  });

  test("the font folder holds these files and their licences, nothing else", () => {
    // A typeface that the layout does not load does not stay in the folder.
    expect(readdirSync(FONTS).sort()).toEqual([
      "InterLatin.woff2",
      "LICENSE-Inter.txt",
      "LICENSE-NotoSansCJK.txt",
      "NotoSansKR-Bold.subset.woff2",
      "NotoSansKR-Medium.subset.woff2",
      "NotoSansKR-Regular.subset.woff2",
    ]);
  });

  test("the sans stack is Inter, then the Hangul face, then system fonts", async () => {
    const css = await Bun.file(TOKENS).text();
    const stack = css.match(/--font-sans:\s*([^;]+);/)?.[1] ?? "";
    expect(stack.split(",").map((name) => name.trim())).toEqual([
      "var(--font-inter)",
      "var(--font-noto-kr)",
      '"Noto Sans KR"',
      '"Noto Sans CJK KR"',
      '"Malgun Gothic"',
      '"Apple SD Gothic Neo"',
      "sans-serif",
    ]);
  });
});
