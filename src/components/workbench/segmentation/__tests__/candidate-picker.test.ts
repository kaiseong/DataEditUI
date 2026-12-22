import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SegmentationPreviewResult } from "@/lib/segmentation-api";
import type { SegmentationDraft } from "@/lib/segmentation-draft";
import { CandidatePicker } from "../candidate-picker";

const preview = {
  preview_id: "p-1",
  candidates: [
    {
      candidate_id: "8-3",
      object_id: 8,
      sam_object_id: 3,
      target: "protect",
      frame_index: 377,
      area_pixels: 1200,
      artifact_name: "candidate-8-3.png",
    },
  ],
} as unknown as SegmentationPreviewResult;

const render = (shown: SegmentationPreviewResult) =>
  renderToStaticMarkup(
    createElement(CandidatePicker, {
      cacheSource: { preview: shown, signature: "s" },
      draft: { selected_candidate_ids: [] } as unknown as SegmentationDraft,
      editRender: () => {},
      objectNames: { 8: "board", 9: "cup" },
    }),
  );

test("each candidate shows its surroundings in the frame, not the bare mask", () => {
  const html = render(preview);
  expect(html).toContain(
    'src="/api/v1/segmentation/previews/p-1/candidates/8-3/thumbnail?frame_index=377&amp;style=tint"',
  );
  expect(html).not.toContain("artifacts/candidate-8-3.png");
  expect(html).toContain('alt="board(8) · 후보 3 영역"');
  expect(html).toContain('title="프레임 377"');
});

test("candidates of an object to remove read in red words, those to keep do not", () => {
  const html = render({
    ...preview,
    candidates: [
      ...(preview.candidates ?? []),
      {
        candidate_id: "9-1",
        object_id: 9,
        sam_object_id: 1,
        target: "replace",
        frame_index: 12,
        area_pixels: 800,
        artifact_name: "candidate-9-1.png",
      },
    ],
  } as SegmentationPreviewResult);
  const [, keep, remove] = html.split('<label class="segmentation-candidate"');
  expect(keep).toContain('data-target="protect"');
  expect(keep).not.toContain("제거할 객체");
  expect(remove).toContain('data-target="replace"');
  expect(remove).toContain(
    '<span class="segmentation-candidate__name">cup(9) · 후보 1 · 제거할 객체</span>',
  );
  expect(remove).toContain('alt="cup(9) · 후보 1 · 제거할 객체 영역"');
  // the red is explained once, in words
  expect(html).toContain("빨간 글씨는 제거할 객체의 후보입니다");
});

test("without objects to remove there is no red legend", () => {
  expect(render(preview)).not.toContain("빨간 글씨");
});
