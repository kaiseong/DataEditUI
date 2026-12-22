import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SegmentationSampleResult } from "@/lib/segmentation-api";
import {
  SampleBesidePicture,
  SampleResult,
  sampleViewName,
} from "../sample-result";
import {
  defaultSampleView,
  SAMPLE_BESIDE_MIN,
  SAMPLE_BESIDE_MIN_SHARE,
  samplePlacement,
} from "../use-sample-beside";

/** The frame's well: the picture plus 8px padding on each side. */
const free = (columnInner: number, frameWidth: number) =>
  columnInner - (frameWidth + 16);

// Step 1's editor with the right wrist (480x640) and the front (640x480)
// camera: [window, frame column inner width, frame picture width x height,
// expected picture width beside the frame or null = below].
const MEASURED: [string, number, number, number, number | null][] = [
  ["wrist 1920x1080", 1186, 534, 712, 504],
  ["wrist 1440x900", 706, 372, 496, 290],
  ["wrist 1280x800", 946, 249, 332, 219],
  ["wrist 1100x700", 766, 180, 240, 150],
  ["front 1920x1080", 1186, 949, 712, null],
  ["front 1440x900", 706, 661, 496, null],
  ["front 1280x800", 946, 443, 332, 389],
  ["front 1100x700", 766, 320, 240, 266],
];

describe("where the sample's picture goes", () => {
  for (const [name, column, width, height, expected] of MEASURED)
    test(`${name}: ${expected === null ? "below" : `beside, ${expected}px`}`, () => {
      expect(samplePlacement(free(column, width), width, height)).toEqual(
        expected === null ? null : { width: expected },
      );
    });
  test("a picture under 60% of the frame's width stays below at full size", () => {
    // The review editor's front camera at 1920x1080: 354px free beside an
    // 816x612 frame would give a 326px mask (40%): below.
    expect(samplePlacement(354, 816, 612)).toBeNull();
    // 60% exactly is enough.
    expect(SAMPLE_BESIDE_MIN_SHARE).toBe(0.6);
    expect(samplePlacement(240 + 12 + 16, 400, 4000, 0)).toEqual({
      width: 240,
    });
    expect(samplePlacement(239 + 12 + 16, 400, 4000, 0)).toBeNull();
  });
  test("240px of free width is room, 239px is not", () => {
    expect(samplePlacement(SAMPLE_BESIDE_MIN, 300, 400)).not.toBeNull();
    expect(samplePlacement(SAMPLE_BESIDE_MIN - 1, 300, 400)).toBeNull();
  });
  test("never wider than the frame, the free width or the frame's height allows", () => {
    // wide free width, tall frame: the frame's own width
    expect(samplePlacement(2000, 300, 4000, 0)).toEqual({ width: 300 });
    // narrow free width: the free width less the gap and the well's padding
    expect(samplePlacement(260, 300, 400)).toEqual({ width: 232 });
    // a taller row under the picture makes the picture lower
    expect(samplePlacement(2000, 300, 400, 80)!.width).toBe(240);
  });
  test("an unmeasured frame stays below", () => {
    expect(samplePlacement(500, 0, 0)).toBeNull();
  });
  test("the first view: the mask beside, the composite below", () => {
    expect(defaultSampleView(true)).toBe("mask.png");
    expect(defaultSampleView(false)).toBe("composite.png");
  });
});

const sample = {
  result_type: "segmentation.sample",
  sample_id: "s-1",
  frame_count: 1,
  source_frame_index: 553,
  candidates: [
    { candidate_id: "2-0", object_id: 2, artifact_name: "candidate-2-0.png" },
  ],
  artifacts: {},
  object_masks: { "2": 900 },
  robot_objects: [{ object_id: 1, area_pixels: 5000 }],
} as unknown as SegmentationSampleResult;
const names = { 1: "로봇 몸체", 2: "보드" };

const resultHtml = (pictureBeside: boolean) =>
  renderToStaticMarkup(
    createElement(SampleResult, {
      sample,
      profileId: "p",
      sampleView: defaultSampleView(pictureBeside),
      setSampleView: () => {},
      objectNames: names,
      onConfirm: () => {},
      pictureBeside,
    }),
  );
const besideHtml = (view: string, frameIndex = 553) =>
  renderToStaticMarkup(
    createElement(SampleBesidePicture, {
      sample,
      profileId: "p",
      sampleView: view,
      setSampleView: () => {},
      objectNames: names,
      frameIndex,
      width: 290,
    }),
  );
const pressed = (html: string) =>
  [
    ...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>(.*?)<\/button>/g),
  ].map((match) => match[1].replace(/<[^>]*>/g, ""));

describe("the sample result in both places", () => {
  test("below (no room): the buttons and the picture, on 합성", () => {
    const html = resultHtml(false);
    expect(html).toContain("segmentation-sample-picture");
    expect(html).toContain("composite.png");
    expect(pressed(html)).toEqual(["합성"]);
    expect(html).toContain("프레임 553에서 이 마스크로 확정");
  });
  test("beside: the rows stay, the picture and its three buttons leave", () => {
    const html = resultHtml(true);
    expect(html).not.toContain("segmentation-sample-picture");
    expect(html).not.toContain(">원본<");
    expect(html).not.toContain(">합성<");
    // the rest in its order
    const order = [
      "영상 승인·내보내기에는",
      "로봇 몸체는 관절 상태로",
      "프레임 553에서 이 마스크로 확정",
      "후보 0 확인",
    ].map((words) => html.indexOf(words));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  test("beside: the mask first, its buttons under the picture and a caption", () => {
    const html = besideHtml(defaultSampleView(true));
    expect(html).toContain("/artifacts/mask.png");
    expect(html).toContain('alt="현재 프레임 분할 샘플"');
    expect(html).toContain("data-media-well");
    expect(html).toContain("width:290px");
    expect(pressed(html)).toEqual(["마스크"]);
    expect(html.indexOf("<img")).toBeLessThan(html.indexOf(">원본<"));
    expect(html).toContain("프레임 553 샘플 · 마스크");
  });
  test("the caption follows the view and says when the frame differs", () => {
    expect(besideHtml("composite.png")).toContain("프레임 553 샘플 · 합성");
    expect(besideHtml("object-2.png")).toContain(
      "프레임 553 샘플 · 보드(2) 마스크",
    );
    expect(besideHtml("mask.png", 600)).toContain(
      "프레임 553 샘플 · 지금 프레임 600과 다름",
    );
  });
  test("view names", () => {
    expect(sampleViewName("original.png", sample)).toBe("원본");
    expect(sampleViewName("candidate-2-0.png", sample, names)).toBe(
      "보드(2) · 후보 0",
    );
  });
});
