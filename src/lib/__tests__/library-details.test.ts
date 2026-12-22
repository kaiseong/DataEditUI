import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatasetTrashPanel } from "../../components/workbench/dataset-trash-panel";
import { MiddleCutName } from "../../components/workbench/dataset-name-editor";
import {
  cameraAspect,
  cameraBoxLayout,
  cameraRoom,
  cameraRowWidths,
  commonNamePrefix,
  roomAbovePlaybackBar,
  videoFeatureSize,
  watchEpisodeColumn,
} from "../camera-row";
import {
  datasetTrashErrorMessage,
  matchesTrashQuery,
  TRASH_SEARCH_FROM,
  visibleTrashEntries,
} from "../dataset-trash";
import { middleCutParts, NAME_TAIL_CHARS } from "../library-presentation";
import { sortProfilesLikeServer } from "../profile-selection";
import {
  DUPLICATE_PROFILE_MESSAGE,
  knownDetailMessage,
} from "../request-errors";
import {
  WorkbenchApiError,
  type DatasetSummary,
  type DatasetTrashEntry,
} from "../workbench-api";

const dataset: DatasetSummary = {
  id: "dataset-1",
  storage_area: "derived",
  relative_path: "derived/kitchen_demo_flag--5a3c",
  name: "kitchen_demo_flag--5a3c",
  codebase_version: "v3.0",
  readiness: "ready",
  robot_type: "rby1",
  total_episodes: 4,
  total_frames: 120,
  total_tasks: 1,
  fps: 30,
  fingerprint: "fp-1",
  scan_error: null,
  first_seen_at: "2026-09-21T00:00:00Z",
  last_seen_at: "2026-09-21T00:00:00Z",
  available: true,
};

function entry(index: number, name = `demo_${index}`): DatasetTrashEntry {
  return {
    dataset: { ...dataset, id: `d-${index}`, name },
    original_relative_path: `derived/${name}`,
    trashed_at: "2026-11-25T08:46:00Z",
    state: "trashed",
    requested_by_profile_id: "p1",
    requested_by_profile_name: "박가람",
    trashed_by_profile_id: "p1",
    trashed_by_profile_name: "박가람",
  };
}

function panel(entries: DatasetTrashEntry[], error: string | null = null) {
  return renderToStaticMarkup(
    createElement(DatasetTrashPanel, {
      entries,
      currentProfileId: "p1",
      error,
      onRestored: () => {},
      onRefresh: async () => {},
    }),
  );
}

describe("library trash", () => {
  test("a long trash scrolls in its own box and can be searched", () => {
    const many = Array.from({ length: 90 }, (_, index) => entry(index));
    const html = panel(many);
    expect(html).toContain('class="dataset-trash-panel__list"');
    expect(html).toContain("휴지통 검색");
    // A short trash has no search field.
    expect(panel(many.slice(0, TRASH_SEARCH_FROM))).not.toContain(
      "휴지통 검색",
    );
  });

  test("the search matches name, path and mover, every word", () => {
    const item = entry(1, "kitchen_demo_20260301_101500_flag--5a3c");
    expect(matchesTrashQuery(item, "")).toBe(true);
    expect(matchesTrashQuery(item, "FLAG--5A3C")).toBe(true);
    expect(matchesTrashQuery(item, "derived 박가람")).toBe(true);
    expect(matchesTrashQuery(item, "kitchen 최우주")).toBe(false);
  });

  test("a search left in the field stops applying once the field is gone", () => {
    const eleven = Array.from({ length: TRASH_SEARCH_FROM + 1 }, (_, index) =>
      entry(index),
    );
    expect(visibleTrashEntries(eleven, "demo_3")).toHaveLength(1);
    // One restored or purged: the field disappears, every row comes back.
    const ten = eleven.filter((item) => item.dataset.name !== "demo_3");
    expect(visibleTrashEntries(ten, "demo_3")).toHaveLength(TRASH_SEARCH_FROM);
  });

  test("an unread trash shows no count", () => {
    const html = panel([], "휴지통을 불러오지 못했습니다.");
    expect(html).toContain("확인 안 됨");
    expect(html).not.toMatch(/<strong[^>]*>0<\/strong>/);
  });

  test("a refusal without a known code keeps the server's reason", () => {
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError(
          "휴지통 상태가 변경됐거나 다른 작업이 진행 중입니다.",
          409,
        ),
        "restore",
      ),
    ).toBe("휴지통 상태가 변경됐거나 다른 작업이 진행 중입니다.");
    // Only the status known: the general sentence.
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError("요청을 완료하지 못했습니다 (409).", 409),
        "restore",
      ),
    ).toContain("데이터셋 상태가 바뀌어");
  });
});

describe("dataset names cut in the middle", () => {
  test("a long name keeps its end", () => {
    const name = "kitchen_demo_20260301_101500_flag--5a3c9e1f";
    const [head, tail] = middleCutParts(name);
    expect(head + tail).toBe(name);
    expect(tail).toBe(name.slice(-NAME_TAIL_CHARS));
    expect(middleCutParts("tray_sorting_01")).toEqual(["tray_sorting_01", ""]);
    const html = renderToStaticMarkup(createElement(MiddleCutName, { name }));
    expect(html).toContain('class="dataset-name-editor__tail"');
  });
});

describe("server sentences in Korean", () => {
  test("a duplicate user name", () => {
    expect(
      knownDetailMessage(
        "/api/v1/profiles",
        409,
        "A profile with this name already exists",
      ),
    ).toBe(DUPLICATE_PROFILE_MESSAGE);
    expect(
      knownDetailMessage("/api/v1/profiles/p1", 404, "Profile not found"),
    ).toContain("사용자를 찾을 수 없습니다");
  });
  test("Hugging Face out of reach", () => {
    expect(
      knownDetailMessage(
        "/api/v1/hf/datasets?limit=200",
        502,
        "Hugging Face datasets are temporarily unavailable",
      ),
    ).toContain("Hugging Face에 연결하지 못했습니다");
    expect(
      knownDetailMessage(
        "/api/v1/hf/datasets",
        502,
        "Hugging Face request failed",
      ),
    ).toContain("Hugging Face에 연결하지 못했습니다");
  });
  test("Flags changed first elsewhere", () => {
    expect(
      knownDetailMessage(
        "/api/v1/datasets/x/flags",
        409,
        "Flags changed in another session. Reload and try again.",
      ),
    ).toContain("검토 표시(Flag)를 먼저 바꿨습니다");
  });
});

describe("users in the server's order", () => {
  test("code point order of the folded name, then creation time", () => {
    const at = "2026-10-01T00:00:00Z";
    // A lone vowel sorts before every syllable here, unlike localeCompare.
    const names = ["김하늘", "\u1175바다", "Test 계정", "박가람", "새 연구원"];
    const sorted = sortProfilesLikeServer(
      names.map((name) => ({ name, created_at: at })),
    ).map((profile) => profile.name);
    expect(sorted).toEqual([
      "Test 계정",
      "\u1175바다",
      "김하늘",
      "박가람",
      "새 연구원",
    ]);
  });
});

describe("camera row", () => {
  const landscape = 640 / 480;
  const portrait = 480 / 640;
  test("three cameras share one line at the usual window sizes", () => {
    for (const width of [1100, 790]) {
      const widths = cameraRowWidths([landscape, portrait, portrait], width);
      const used = widths.reduce((sum, value) => sum + value, 0) + 3 * 16 + 16;
      expect(used).toBeLessThanOrEqual(width);
      // One common height (within a pixel of rounding).
      const heights = widths.map((value, index) =>
        Math.round(value / [landscape, portrait, portrait][index]),
      );
      expect(
        Math.max(...heights.slice(1)) - Math.min(...heights.slice(1)),
      ).toBeLessThanOrEqual(1);
    }
  });
  test("a wide row stops at 384px per camera", () => {
    expect(cameraRowWidths([landscape, portrait, portrait], 1600)).toEqual([
      384, 384, 384,
    ]);
  });
  test("a lower height limit and a row too narrow", () => {
    expect(cameraRowWidths([portrait], 1600, { maxHeight: 400 })).toEqual([
      300,
    ]);
    expect(cameraRowWidths([landscape, landscape], 100)).toEqual([160, 160]);
  });
});

describe("cameras beside the 3D view", () => {
  const landscape = 640 / 480;
  const portrait = 480 / 640;
  /** The box these video widths take: its lines' widths and its height
   *  (a well is 16px wider than its video and 46px taller, lines 12px apart). */
  const laidOut = (
    aspects: number[],
    { widths, lineStarts }: { widths: number[]; lineStarts: number[] },
  ) => {
    const bounds = [0, ...lineStarts, widths.length];
    const lines = bounds.slice(0, -1).map((start, i) => {
      const line = widths.slice(start, bounds[i + 1]);
      const heights = line.map((width, k) => width / aspects[start + k]);
      return {
        width:
          line.reduce((sum, width) => sum + width + 16, 0) +
          (line.length - 1) * 8,
        height: Math.max(...heights),
        spread: Math.max(...heights) - Math.min(...heights),
      };
    });
    return {
      lines,
      height:
        lines.reduce((sum, line) => sum + line.height + 46, 0) +
        (lines.length - 1) * 12,
    };
  };
  test("a head camera above two wrist cameras, each line as wide as the box allows", () => {
    const aspects = [landscape, portrait, portrait];
    for (const [boxWidth, boxHeight] of [
      [492, 891],
      [342, 806],
      [631, 890],
      [700, 890],
      [682, 768],
    ]) {
      const layout = cameraBoxLayout(aspects, boxWidth, boxHeight);
      // the two wrist cameras are alike: never one beside the head camera
      expect(layout.lineStarts).toEqual([1]);
      // and drawn at one size
      expect(layout.widths[1]).toBe(layout.widths[2]);
      const { lines, height } = laidOut(aspects, layout);
      for (const line of lines) {
        expect(line.width).toBeLessThanOrEqual(boxWidth);
        // one video height per line (within the rounding of whole widths)
        expect(line.spread).toBeLessThan(2);
      }
      expect(height).toBeLessThanOrEqual(boxHeight);
    }
    // a 1920px window: the head camera at its largest (Chromium's box is 490
    // wide, Firefox's about 493 with scrollbars drawn over the page)
    expect(cameraBoxLayout(aspects, 490, 848).widths).toEqual([384, 225, 225]);
    expect(cameraBoxLayout(aspects, 492, 891).widths).toEqual([384, 226, 226]);
    // a narrower box: both lines fill its width
    expect(cameraBoxLayout(aspects, 342, 806).widths).toEqual([326, 151, 151]);
    // a wide, low box: the wrist line gives up height, the head keeps its size
    expect(cameraBoxLayout(aspects, 682, 768).widths).toEqual([384, 282, 282]);
    // narrow and tall: a line per wrist camera shows more video in all (the
    // head camera a little smaller, 268px wide, not 284)
    expect(cameraBoxLayout(aspects, 300, 767)).toEqual({
      widths: [268, 150, 150],
      lineStarts: [1, 2],
      scrolls: false,
    });
  });
  test("a low box takes the height from the tallest line first", () => {
    const aspects = [landscape, portrait, portrait];
    const layout = cameraBoxLayout(aspects, 492, 500);
    const { height, lines } = laidOut(aspects, layout);
    expect(height).toBeLessThanOrEqual(500);
    expect(lines.every((line) => line.width <= 492)).toBe(true);
    // both lines at the one limit (within the rounding of whole widths)
    expect(
      Math.max(...lines.map((line) => line.height)) -
        Math.min(...lines.map((line) => line.height)),
    ).toBeLessThan(2);
    expect(
      Math.min(...lines.map((line) => line.height)),
    ).toBeGreaterThanOrEqual(120);
  });
  test("a hidden camera: the others never all get smaller, the smallest never does", () => {
    // the 1920 × 970 window with the left wrist camera hidden (the box keeps
    // its height: the 「숨긴 영상」 button stands in the 3D panel's header):
    // the head camera stays at its largest, the right wrist below grows (not
    // one line of both at 216px, the box two thirds empty)
    expect(cameraBoxLayout([landscape, portrait], 490, 738)).toEqual({
      widths: [384, 259],
      lineStarts: [1],
      scrolls: false,
    });
    for (let boxWidth = 280; boxWidth <= 700; boxWidth += 6)
      for (let boxHeight = 300; boxHeight <= 900; boxHeight += 15) {
        const three = cameraBoxLayout(
          [landscape, portrait, portrait],
          boxWidth,
          boxHeight,
        );
        const two = cameraBoxLayout([landscape, portrait], boxWidth, boxHeight);
        // the head and the right wrist camera, video heights
        const before = [
          three.widths[0] / landscape,
          three.widths[1] / portrait,
        ];
        const after = [two.widths[0] / landscape, two.widths[1] / portrait];
        expect(after.some((height, i) => height >= before[i] - 0.5)).toBe(true);
        expect(Math.min(...after)).toBeGreaterThanOrEqual(
          Math.min(...before) - 0.5,
        );
        // four cameras of one shape, one hidden: the three left never all
        // get smaller
        for (const shape of [landscape, 16 / 9]) {
          const four = cameraBoxLayout(
            Array(4).fill(shape),
            boxWidth,
            boxHeight,
          );
          const left = cameraBoxLayout(
            Array(3).fill(shape),
            boxWidth,
            boxHeight,
          );
          expect(Math.max(...left.widths)).toBeGreaterThanOrEqual(
            Math.min(...four.widths.slice(0, 3)) - 0.5,
          );
        }
      }
  });
  test("cameras of one shape: stacked when the box is narrow, side by side when it is low", () => {
    const three = [landscape, landscape, landscape];
    expect(cameraBoxLayout(three, 450, 888)).toEqual({
      widths: [322, 322, 322],
      lineStarts: [1, 2],
      scrolls: false,
    });
    expect(cameraBoxLayout(three, 1300, 400).lineStarts).toEqual([]);
    expect(cameraBoxLayout([landscape, landscape], 450, 888)).toEqual({
      widths: [384, 384],
      lineStarts: [1],
      scrolls: false,
    });
  });
  test("many cameras share lines", () => {
    const five = Array(5).fill(landscape);
    const layout = cameraBoxLayout(five, 450, 888);
    const { height, lines } = laidOut(five, layout);
    expect(height).toBeLessThanOrEqual(888);
    expect(lines.length).toBeLessThan(5);
    expect(lines.every((line) => line.width <= 450)).toBe(true);
    const twelve = Array(12).fill(landscape);
    const many = cameraBoxLayout(twelve, 900, 900);
    expect(many.widths.length).toBe(12);
    expect(laidOut(twelve, many).height).toBeLessThanOrEqual(900);
    // eight cameras still try every cut; nine only lines of equal length
    const eight = Array(8).fill(landscape);
    const eightLaid = laidOut(eight, cameraBoxLayout(eight, 414, 1115));
    expect(eightLaid.height).toBeLessThanOrEqual(1115);
    expect(eightLaid.lines.every((line) => line.width <= 414)).toBe(true);
    expect(cameraBoxLayout([], 450, 300)).toEqual({
      widths: [],
      lineStarts: [],
      scrolls: false,
    });
  });
  test("cameras of one shape are drawn at one size", () => {
    // five: 2 + 2 + 1 lines, the camera alone no larger than the others
    const five = Array(5).fill(landscape);
    const layout = cameraBoxLayout(five, 450, 888);
    expect(new Set(layout.widths).size).toBe(1);
    expect(laidOut(five, layout).lines.length).toBe(3);
    // a 2560 × 1000 window: not one wrist camera beside the head camera and
    // the other alone below, larger
    const wide = cameraBoxLayout([landscape, portrait, portrait], 682, 768);
    expect(wide.widths[1]).toBe(wide.widths[2]);
  });
  test("every cut up to eight cameras; the area of what each video shows", () => {
    // lines of 1 + 2 + 2 that trying only some cuts misses
    expect(cameraBoxLayout([1.7667, 1, 0.75, 0.5625, 1], 688, 1017)).toEqual({
      widths: [383, 319, 239, 179, 319],
      lineStarts: [1, 3],
      scrolls: false,
    });
    // each video counts at its own height (a 16:9 camera at most 384 wide is
    // lower than its line)
    expect(cameraBoxLayout([16 / 9, 1, 1, 16 / 9], 716, 975)).toEqual({
      widths: [384, 338, 338, 384],
      lineStarts: [1, 3],
      scrolls: false,
    });
    // lines lowered to one size per shape until nothing changes (a single
    // pass leaves them apart)
    expect(
      cameraBoxLayout(
        [1, 1.7778, 0.5625, 0.5625, 0.75, 0.75, 0.75, 1.7667],
        576,
        677,
      ),
    ).toEqual({
      widths: [171, 304, 96, 96, 128, 128, 128, 302],
      lineStarts: [2, 6],
      scrolls: false,
    });
  });
  test("when nothing fits: the cut whose smallest video is largest, made smaller to the box", () => {
    // 1280 × 575: one pixel short at 120px gives 119px, not one camera per
    // line 522px tall (the last one under the playback bar)
    const headAndWrists = [landscape, portrait, portrait];
    const low = cameraBoxLayout(headAndWrists, 298, 343);
    expect(low).toEqual({
      widths: [158, 89, 89],
      lineStarts: [1],
      scrolls: false,
    });
    expect(laidOut(headAndWrists, low).height).toBeLessThanOrEqual(343);
    const three = [landscape, landscape, landscape];
    const short = cameraBoxLayout(three, 450, 300);
    expect(short).toEqual({
      widths: [130, 130, 130],
      lineStarts: [1],
      scrolls: false,
    });
    expect(laidOut(three, short).height).toBeLessThanOrEqual(300);
    // a line of cameras smaller than 120px may still be the best: about
    // 1280 × 420, all three on one line at 83px (not 60px and a scrollbar)
    expect(cameraBoxLayout(headAndWrists, 298, 188)).toEqual({
      widths: [110, 62, 62],
      lineStarts: [],
      scrolls: false,
    });
    // four and five cameras of one shape two by two, without a scrollbar
    expect(cameraBoxLayout(Array(4).fill(landscape), 298, 468)).toEqual({
      widths: [129, 129, 129, 129],
      lineStarts: [2],
      scrolls: false,
    });
    expect(cameraBoxLayout(Array(5).fill(landscape), 298, 568)).toEqual({
      widths: [129, 129, 129, 129, 129],
      lineStarts: [1, 3],
      scrolls: false,
    });
    // a line the width allows at 92px: one line, not two at 48 and 54px
    expect(cameraBoxLayout([4, 32 / 9], 737, 164)).toEqual({
      widths: [368, 327],
      lineStarts: [],
      scrolls: false,
    });
    // a line exactly as wide as the box fits it: the three on one line at
    // 60px (3 × 80 + 3 × 16 + 2 × 8 = 304), 6px to scroll
    expect(cameraBoxLayout(three, 304, 100)).toEqual({
      widths: [80, 80, 80],
      lineStarts: [],
      scrolls: true,
    });
    // a box far too low: half of 120px, and the box scrolls
    const tiny = cameraBoxLayout(three, 450, 100);
    expect(Math.min(...tiny.widths.map((w) => w / landscape))).toBe(60);
    expect(tiny.scrolls).toBe(true);
    expect(laidOut(three, tiny).height).toBeGreaterThan(100);
    // there too, cameras of one shape are drawn at one size (each video at
    // 60px, in the fewest lines the width allows at that height)
    expect(
      cameraBoxLayout([4 / 3, 32 / 9, 16 / 9, 4 / 3, 32 / 9], 639, 195),
    ).toEqual({
      widths: [80, 213, 106, 80, 213],
      lineStarts: [2],
      scrolls: true,
    });
    // a 1280 × 320 window: the three on one line at 60px, 106px tall (18px
    // to scroll), not two lines 224px tall (one line is too wide at 120px)
    const onOneLine = { widths: [80, 45, 45], lineStarts: [] };
    expect(cameraBoxLayout(headAndWrists, 298, 88)).toEqual({
      ...onOneLine,
      scrolls: true,
    });
    expect(cameraBoxLayout(headAndWrists, 298, 105)).toEqual({
      ...onOneLine,
      scrolls: true,
    });
    expect(cameraBoxLayout(headAndWrists, 298, 106)).toEqual({
      ...onOneLine,
      scrolls: false,
    });
    // a camera too wide for the box keeps to its width there too
    const witness = [3.556, 4, portrait, 3.556];
    const fallback = cameraBoxLayout(witness, 333, 247);
    expect(
      laidOut(witness, fallback).lines.every((line) => line.width <= 333),
    ).toBe(true);
    expect(fallback.scrolls).toBe(true);
  });
  test("made smaller to the box: one limit from the tallest line down, half of 120px kept", () => {
    // one factor for every line would take the low lines under 60px (and the
    // box would scroll) where one limit for all keeps every line at 60px or
    // more
    expect(cameraBoxLayout(Array(5).fill(landscape), 298, 343)).toEqual({
      widths: [80, 80, 80, 80, 80],
      lineStarts: [1, 3],
      scrolls: false,
    });
    expect(cameraBoxLayout(Array(3).fill(16 / 9), 330, 252)).toEqual({
      widths: [131, 131, 131],
      lineStarts: [1],
      scrolls: false,
    });
    expect(cameraBoxLayout(Array(4).fill(16 / 9), 362, 226)).toEqual({
      widths: [108, 108, 108, 108],
      lineStarts: [2],
      scrolls: false,
    });
    // a line too wide for the box at 120px starts from the height the width
    // allows (the head camera, 32:9, at 63px; the wrists not under it)
    expect(cameraBoxLayout([32 / 9, portrait, portrait], 298, 230)).toEqual({
      widths: [224, 47, 47],
      lineStarts: [1],
      scrolls: false,
    });
    // 60px is the edge: a pixel lower and the box scrolls
    const three = [landscape, landscape, landscape];
    expect(cameraBoxLayout(three, 298, 224)).toEqual({
      widths: [80, 80, 80],
      lineStarts: [1],
      scrolls: false,
    });
    expect(cameraBoxLayout(three, 298, 223).scrolls).toBe(true);
    expect(cameraBoxLayout(three, 298, 239)).toEqual({
      widths: [89, 89, 89],
      lineStarts: [1],
      scrolls: false,
    });
    // cameras of one shape on two lines at one size (not the one alone 2px
    // wider)
    expect(cameraBoxLayout(three, 336, 248)).toEqual({
      widths: [96, 96, 96],
      lineStarts: [1],
      scrolls: false,
    });
    expect(cameraBoxLayout(three, 280, 286).widths).toEqual([120, 120, 120]);
    // where 83px on one line beats two lines: all three side by side
    expect(
      cameraBoxLayout([landscape, portrait, portrait], 298, 270).lineStarts,
    ).toEqual([]);
    // each video counts at its line's height: three 16:9 cameras 106px wide
    // stand in lines 60px tall (106 ÷ 16:9 is 59.6: counted so, they would be
    // under 60px and the box would scroll)
    expect(cameraBoxLayout(Array(3).fill(16 / 9), 280, 225)).toEqual({
      widths: [106, 106, 106],
      lineStarts: [1],
      scrolls: false,
    });
    // and no taller than its width allows: a 32:9 head camera at most
    // 384 × 108 counts as 108px, so the wrists stay below it
    expect(cameraBoxLayout([32 / 9, portrait, portrait], 506, 324)).toEqual({
      widths: [384, 84, 84],
      lineStarts: [1],
      scrolls: false,
    });
    // the last resort keeps every video at 60px, the 32:9 head camera too
    // (scaling each line by the room over its floor would take it to 38px,
    // under the 49px of the cut given up for being under 60px), and the box
    // scrolls
    expect(cameraBoxLayout([32 / 9, portrait, portrait], 280, 204)).toEqual({
      widths: [213, 45, 45],
      lineStarts: [1],
      scrolls: true,
    });
    // and loses no pixel to a fraction: a box a pixel wider draws it no smaller
    for (const boxWidth of [282, 283])
      expect(cameraBoxLayout([32 / 9], boxWidth, 101).widths).toEqual([213]);
    // a box that scrolls never holds a video under the least it may be: 60px,
    // or as tall as the camera is alone in the box when that is less (less
    // the rounding of a whole width)
    const aloneIn = (aspect: number, boxWidth: number) => {
      let height = Math.min(512, Math.floor(384 / aspect));
      while (height > 0 && Math.floor(height * aspect) > boxWidth - 16)
        height--;
      return height;
    };
    for (const aspects of [
      [landscape, portrait, portrait],
      [landscape, landscape, landscape, landscape],
      [16 / 9, 16 / 9, 16 / 9],
      [32 / 9, portrait, portrait],
      [8 / 3, portrait, portrait],
      [32 / 9, landscape, portrait, portrait, 1, 1],
      [6, landscape, portrait],
      [6.9, portrait, portrait],
      [7.3, landscape, portrait, portrait],
    ])
      for (let boxWidth = 280; boxWidth <= 700; boxWidth += 14)
        for (let boxHeight = 40; boxHeight <= 400; boxHeight += 7) {
          const layout = cameraBoxLayout(aspects, boxWidth, boxHeight);
          if (!layout.scrolls) continue;
          layout.widths.forEach((width, i) =>
            expect(width / aspects[i]).toBeGreaterThanOrEqual(
              Math.min(60, aloneIn(aspects[i], boxWidth)) -
                1 / aspects[i] -
                1e-9,
            ),
          );
        }
  });
  test("a camera too wide to be 60px tall: as tall as it is alone, the others filling the box", () => {
    // a 6:1 camera alone in a box 298px wide is 47px tall, the least it may
    // be; in a box too low the others stay at 60px and it scrolls
    expect(cameraBoxLayout([6, landscape, portrait], 298, 28)).toEqual({
      widths: [282, 80, 45],
      lineStarts: [1],
      scrolls: true,
    });
    // at the tallest it fits alone, 41px (282 = 298 - 16): the wrists fill the
    // box (taken a pixel lower, 40px, it would seem under the least, and the
    // wrists would stay at 60px with 58px of the box empty)
    expect(cameraBoxLayout([6.9, portrait, portrait], 298, 263)).toEqual({
      widths: [282, 88, 88],
      lineStarts: [1],
      scrolls: false,
    });
    // one camera only: a pixel more of box height never draws it smaller
    expect(cameraBoxLayout([6.1846], 325, 95)).toEqual({
      widths: [309],
      lineStarts: [],
      scrolls: true,
    });
    expect(cameraBoxLayout([6.1846], 325, 96).widths).toEqual([309]);
    // held at 384px wide in every cut, its size decides nothing: the cut
    // with the most video area, the wrists 84px tall (the fewest lines, all
    // three on one line with the wrists at 60px, leave 169px of the box empty)
    expect(cameraBoxLayout([7.3, portrait, portrait], 538, 275)).toEqual({
      widths: [384, 63, 63],
      lineStarts: [2],
      scrolls: false,
    });
    // a wrist a pixel wider alone on its line is rounding, not more video:
    // the two wrists stay side by side
    expect(cameraBoxLayout([landscape, portrait, portrait], 280, 335)).toEqual({
      widths: [153, 86, 86],
      lineStarts: [1],
      scrolls: false,
    });
    expect(cameraBoxLayout(Array(4).fill(landscape), 280, 434)).toEqual({
      widths: [120, 120, 120, 120],
      lineStarts: [2],
      scrolls: false,
    });
    // a box narrower than two wells: one camera on each line, none of the
    // lines wider than the box
    expect(
      cameraBoxLayout([landscape, portrait, portrait], 10, 300).lineStarts,
    ).toEqual([1, 2]);
    expect(cameraBoxLayout([20, 20], 35, 300).lineStarts).toEqual([1]);
  });
  test("of two cuts the same in size the fewer lines, so a pixel more of box does not come and go", () => {
    // five 16:9 (and five 4:3) cameras: three of them on lines of their own a
    // pixel taller are the same size, so the box a pixel taller does not take
    // them to four lines and back
    for (let boxHeight = 513; boxHeight <= 519; boxHeight++)
      expect(cameraBoxLayout(Array(5).fill(16 / 9), 298, boxHeight)).toEqual({
        widths: [129, 129, 129, 129, 129],
        lineStarts: [1, 3],
        scrolls: false,
      });
    for (let boxHeight = 613; boxHeight <= 619; boxHeight++)
      expect(
        cameraBoxLayout(Array(5).fill(landscape), 300, boxHeight).lineStarts,
      ).toEqual([1, 3]);
    // two a pixel taller alone on a line: four 4:3 cameras stay two by two
    expect(
      cameraBoxLayout(Array(4).fill(landscape), 286, 441).lineStarts,
    ).toEqual([2]);
    // the wrists 2px taller on a line of their own are more video (the 6:1
    // camera at its least in both): three lines, not two that leave 177px of
    // the box empty
    expect(cameraBoxLayout([6, landscape, portrait], 280, 440)).toEqual({
      widths: [264, 156, 87],
      lineStarts: [1, 2],
      scrolls: false,
    });
    // areas within a pixel of width on every video are the same: the wrists
    // 84px wide under the head (445px² more) stay 83px beside it ...
    expect(cameraBoxLayout([32 / 9, portrait, portrait], 614, 325)).toEqual({
      widths: [384, 83, 83],
      lineStarts: [],
      scrolls: false,
    });
    // ... but 84px under it against 81px beside it (1,320px² more) is more
    expect(cameraBoxLayout([32 / 9, portrait, portrait], 610, 324)).toEqual({
      widths: [384, 84, 84],
      lineStarts: [1],
      scrolls: false,
    });
  });
  test("the box scrolls only when its lines are taller than it", () => {
    const four = Array(4).fill(landscape);
    // four cameras at 60px: 46px of name and padding per line, 12px between
    // lines, 224px in all
    expect(cameraBoxLayout(four, 360, 224)).toEqual({
      widths: [80, 80, 80, 80],
      lineStarts: [1],
      scrolls: false,
    });
    expect(cameraBoxLayout(four, 360, 223)).toEqual({
      widths: [80, 80, 80, 80],
      lineStarts: [2],
      scrolls: true,
    });
  });
  test("the most video area, and nine cameras in lines of equal length", () => {
    // a tall box: the head camera large above the wrists (three lines would
    // grow the wrists but take the head to 257px wide, with less video in all)
    expect(cameraBoxLayout([landscape, portrait, portrait], 300, 741)).toEqual({
      widths: [284, 130, 130],
      lineStarts: [1],
      scrolls: false,
    });
    const nine = Array(3).fill([landscape, portrait, portrait]).flat();
    expect(cameraBoxLayout(nine, 280, 346)).toEqual({
      widths: [81, 45, 45, 81, 45, 45, 81, 45, 45],
      lineStarts: [3, 6],
      scrolls: false,
    });
    expect(cameraBoxLayout(nine, 790, 927)).toEqual({
      widths: [340, 191, 191, 340, 191, 191, 340, 191, 191],
      lineStarts: [3, 6],
      scrolls: false,
    });
  });
  test("lines at the smallest size stay there and the others give up the room", () => {
    // five cameras: 2 + 2 + 1 fit at 120px though one factor for every line
    // would take the narrow lines under it
    const five = Array(5).fill(landscape);
    for (const [boxWidth, boxHeight] of [
      [395, 658],
      [380, 658],
    ]) {
      const layout = cameraBoxLayout(five, boxWidth, boxHeight);
      const { height, lines } = laidOut(five, layout);
      expect(lines.length).toBeLessThan(5);
      expect(height).toBeLessThanOrEqual(boxHeight);
      expect(
        Math.min(...lines.map((line) => line.height)),
      ).toBeGreaterThanOrEqual(120);
    }
    expect(
      laidOut(
        [landscape, landscape, portrait, portrait],
        cameraBoxLayout([landscape, landscape, portrait, portrait], 343, 573),
      ).height,
    ).toBeLessThanOrEqual(573);
  });
  test("a camera too wide for the box stands alone, as wide as the box", () => {
    const wide = 1280 / 480;
    const aspects = [wide, landscape, landscape];
    const layout = cameraBoxLayout(aspects, 301, 707);
    // the 8:3 camera at the tallest it fits, 107px: 285 = 301 - 16, not 282
    // (106px, the height found downwards from 285 / (8 / 3) = 106.9)
    expect(layout).toEqual({
      widths: [285, 285, 285],
      lineStarts: [1, 2],
      scrolls: false,
    });
    const { height, lines } = laidOut(aspects, layout);
    expect(lines.every((line) => line.width <= 301)).toBe(true);
    expect(height).toBeLessThanOrEqual(707);
    expect(cameraBoxLayout([2560 / 720], 301, 500).widths).toEqual([284]);
  });
  test("the most video area, then the fewest lines; an unknown or broken shape is 4:3", () => {
    // head over wrists (all three 208px) shows more than one line at 184px
    expect(cameraBoxLayout([landscape, portrait, portrait], 585, 520)).toEqual({
      widths: [277, 156, 156],
      lineStarts: [1],
      scrolls: false,
    });
    // one line or two show the same: one line
    expect(cameraBoxLayout([landscape, landscape], 840, 700)).toEqual({
      widths: [384, 384],
      lineStarts: [],
      scrolls: false,
    });
    const known = cameraBoxLayout([landscape, portrait], 700, 400);
    expect(known).toEqual({
      widths: [384, 265],
      lineStarts: [],
      scrolls: false,
    });
    for (const unknown of [NaN, 0, -2, Infinity])
      expect(cameraBoxLayout([unknown, portrait], 700, 400)).toEqual(known);
    // where the head camera is not at its widest, so 4:3 and 16:9 differ
    const fourThree = cameraBoxLayout([landscape, portrait], 532, 567);
    expect(fourThree.widths[0]).toBeLessThan(384);
    expect(cameraBoxLayout([NaN, portrait], 532, 567)).toEqual(fourThree);
    // a portrait camera alone: at most 384 × 512
    expect(cameraBoxLayout([portrait], 800, 900).widths).toEqual([384]);
    // a broken shape (wider than 20:1 or taller than 1:20) does not take the
    // other cameras with it (each video 0px wide)
    const headAndWrists = cameraBoxLayout(
      [landscape, portrait, portrait],
      490,
      738,
    );
    for (const broken of [385, 1 / 30])
      expect(cameraBoxLayout([broken, portrait, portrait], 490, 738)).toEqual(
        headAndWrists,
      );
  });
  test("camera names without what they all begin with", () => {
    const short = (names: string[]) =>
      names.map((name) => name.slice(commonNamePrefix(names)));
    expect(
      short([
        "observation.images.front",
        "observation.images.right",
        "observation.images.left",
      ]),
    ).toEqual(["front", "right", "left"]);
    expect(
      short(["observation.images.head.rgb", "observation.images.wrist.rgb"]),
    ).toEqual(["head.rgb", "wrist.rgb"]);
    expect(short(["a.b.c", "a.x.d"])).toEqual(["b.c", "x.d"]);
    // nothing to take off: one name, no shared part, a name that would be empty
    expect(short(["observation.images.front"])).toEqual([
      "observation.images.front",
    ]);
    expect(short(["front", "left"])).toEqual(["front", "left"]);
    expect(short(["a.b.", "a.b.c"])).toEqual(["a.b.", "a.b.c"]);
    expect(short([])).toEqual([]);
    // a first name beginning with a dot the others lack
    expect(short([".a", "b"])).toEqual([".a", "b"]);
    expect(short([".front", "observation.images.left"])).toEqual([
      ".front",
      "observation.images.left",
    ]);
    expect(short(["..a", ".b"])).toEqual([".a", "b"]);
  });
  test("a video's size as info.json records it", () => {
    expect(videoFeatureSize({ shape: [480, 640, 3] })).toEqual([640, 480]);
    expect(
      videoFeatureSize({
        shape: [3, 640, 480],
        names: ["channels", "height", "width"],
      }),
    ).toEqual([480, 640]);
    // names of other words: read as without names
    expect(
      videoFeatureSize({ shape: [3, 480, 640], names: ["c", "h", "w"] }),
    ).toEqual([640, 480]);
    // named, any number of axes
    expect(
      videoFeatureSize({
        shape: [1, 480, 640, 3],
        names: ["time", "height", "width", "channels"],
      }),
    ).toEqual([640, 480]);
    // without names, channels (1, 3 or 4) first is read as such
    expect(videoFeatureSize({ shape: [3, 480, 640] })).toEqual([640, 480]);
    expect(videoFeatureSize({ shape: [1, 480, 640] })).toEqual([640, 480]);
    expect(videoFeatureSize({ shape: [4, 480, 640] })).toEqual([640, 480]);
    expect(videoFeatureSize({ shape: [480, 640, 4] })).toEqual([640, 480]);
    expect(videoFeatureSize({ shape: [3, 4, 3] })).toEqual([4, 3]);
    expect(videoFeatureSize({ shape: [480, 640] })).toEqual([640, 480]);
    // unnamed axes of other counts, or a size of 0: unknown
    expect(videoFeatureSize({ shape: [1, 480, 640, 3] })).toBeUndefined();
    expect(videoFeatureSize({ shape: [480, 0, 3] })).toBeUndefined();
    expect(videoFeatureSize({ shape: [480] })).toBeUndefined();
    expect(videoFeatureSize(undefined)).toBeUndefined();
  });
  test("a camera is laid out and drawn at the shape its video told, else info.json's, else 4:3", () => {
    expect(cameraAspect(4 / 3, 3 / 4)).toBe(4 / 3);
    expect(cameraAspect(undefined, 3 / 4)).toBe(3 / 4);
    expect(cameraAspect(undefined, undefined)).toBe(4 / 3);
    expect(cameraAspect()).toBe(4 / 3);
    // a broken shape (info.json's [10, 480, 3] is 48:1) counts as 4:3, as the
    // layout counts it: not a strip 4.7px high in a well laid out at 4:3
    for (const broken of [48, 1 / 48, 0, -1, Number.NaN, Infinity])
      expect(cameraAspect(undefined, broken)).toBe(4 / 3);
    expect(cameraAspect(1 / 20)).toBe(1 / 20);
    expect(cameraAspect(20)).toBe(20);
    // the layout reads a shape the same way
    expect(cameraBoxLayout([48], 300, 500)).toEqual(
      cameraBoxLayout([4 / 3], 300, 500),
    );
  });
  test("the player lays a camera out at the shape its <video> is drawn at", async () => {
    // Checked in the source (no DOM test environment): laid out at 4:3 and
    // drawn 3:4, a wrist would stand about 100px under the playback bar (1270
    // × 560) until its video told its size.
    const player = (
      await Bun.file("src/components/simple-videos-player.tsx").text()
    ).replace(/\s+/g, " ");
    expect(player).toContain(
      "(info: VideoInfo) => cameraAspect(aspects[info.filename], info.aspect)",
    );
    expect(player).toContain("rowCameras.map(shapeOf)");
    expect(player).toContain(
      "cameraBoxLayout(rowAspects, rowBox.width, rowBox.room)",
    );
    expect(player).toContain("cameraRowWidths(rowAspects, rowBox.width");
    expect(player).toContain("aspectRatio: `auto ${shapeOf(info)}`");
  });
});

describe("the room the cameras are measured in", () => {
  // The page as far as camera-row reads it: the window, the episode's column
  // (scrolled or not) and the observers, put back after each test (defined,
  // not assigned: other tests define the window read-only).
  const globals = globalThis as unknown as Record<string, unknown>;
  const put = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  const kept = ["window", "ResizeObserver", "MutationObserver"].map(
    (name) => [name, globals[name]] as const,
  );
  afterEach(() => {
    for (const [name, value] of kept) put(name, value);
  });
  /** A row `top` px from the window's top in a column scrolled `scrollTop`
   *  px, its own column's bottom at `columnBottom`. */
  const row = (top: number, scrollTop: number, columnBottom = 900) => {
    const column = { scrollTop };
    return {
      closest: (selector: string) =>
        selector === ".episode-workspace-main" ? column : null,
      getBoundingClientRect: () => ({ top, bottom: top + 300 }),
      parentElement: {
        getBoundingClientRect: () => ({ bottom: columnBottom }),
      },
    } as unknown as HTMLElement;
  };

  test("the same with the episode's column scrolled", () => {
    put("window", { innerHeight: 560 });
    // 560 - 134 - 24 (air) - 74 (the playback bar), and the same 300px down
    expect(roomAbovePlaybackBar(row(134, 0))).toBe(328);
    expect(roomAbovePlaybackBar(row(-166, 300))).toBe(328);
    // above the charts, less 22px for a camera's name line: scrolled, the
    // distance counted as room would take the videos under the playback bar
    expect(cameraRoom(row(134, 0), "row")).toBe(306);
    expect(cameraRoom(row(-166, 300), "row")).toBe(306);
    // in a box, the part of its column above the playback bar
    expect(cameraRoom(row(134, 0, 400.6), "box")).toBe(266);
    expect(cameraRoom(row(134, 0, 900), "box")).toBe(328);
    expect(cameraRoom(row(-166, 300, 100.6), "box")).toBe(266);
  });

  test("measured again when the window or the column changes, or an item of the column comes or goes", () => {
    const listeners = new Map<string, () => void>();
    const seen: string[] = [];
    const callbacks: (() => void)[] = [];
    put("window", {
      addEventListener: (type: string, listener: () => void) =>
        listeners.set(type, listener),
      removeEventListener: (type: string, listener: () => void) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
    });
    put(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          callbacks.push(callback);
        }
        observe(target: { name: string }) {
          seen.push(`size of ${target.name}`);
        }
        disconnect() {
          seen.push("size off");
        }
      },
    );
    put(
      "MutationObserver",
      class {
        constructor(callback: () => void) {
          callbacks.push(callback);
        }
        observe(target: { name: string }, options: MutationObserverInit) {
          seen.push(`items of ${target.name} ${JSON.stringify(options)}`);
        }
        disconnect() {
          seen.push("items off");
        }
      },
    );
    const column = { name: "column" };
    const element = {
      closest: (selector: string) =>
        selector === ".episode-workspace-main" ? column : null,
    } as unknown as HTMLElement;
    let measured = 0;
    const stop = watchEpisodeColumn(element, () => measured++);
    // the episode's title above the videos comes and goes with the tab
    // (「에피소드 보기」 has it there, 「언어 주석」 below them): an item of the
    // column, not a change of its size
    expect(seen).toEqual([
      "size of column",
      'items of column {"childList":true}',
    ]);
    listeners.get("resize")?.();
    for (const callback of callbacks) callback();
    expect(measured).toBe(3);
    stop();
    expect(listeners.size).toBe(0);
    expect(seen.slice(2)).toEqual(["size off", "items off"]);
  });

  test("the player and the 3D view measure so, before the next paint", async () => {
    // The repository has no DOM test environment, so the lines that join the
    // two to the column are checked in the source: without them every test
    // above passes and the videos run under the playback bar after
    // 「언어 주석」 (the room in a box is not the row's, 22px lower).
    const source = async (path: string) =>
      (await Bun.file(path).text()).replace(/\s+/g, " ");
    const player = await source("src/components/simple-videos-player.tsx");
    expect(player).toContain("const room = cameraRoom(row, layout);");
    expect(player).toContain("const measureNow = () => flushSync(measure);");
    expect(player).toContain("watchEpisodeColumn(row, measureNow)");
    const panel = await source("src/components/robot-3d/robot-3d-panel.tsx");
    expect(panel).toContain(
      "watchEpisodeColumn(canvasBox.current, () => flushSync(measure))",
    );
  });
});
