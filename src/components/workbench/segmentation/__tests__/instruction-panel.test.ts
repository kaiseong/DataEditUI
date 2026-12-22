import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptySegmentationDraft } from "@/lib/segmentation-draft";
import { InstructionPanel } from "../instruction-panel";

const render = (frameLoading: boolean) =>
  renderToStaticMarkup(
    createElement(InstructionPanel, {
      panel: "instruction",
      instructionPrompt: {
        frame_index: 12,
        target: "replace",
        text: "black plug",
        confidence_threshold: 0.5,
        points: [],
        box: null,
      },
      editInstruction: () => {},
      editingObject: true,
      candidateBusy: false,
      // The last frame stays on screen while frame 12 loads.
      frameSource: "blob:last-frame",
      frameLoading,
      findCandidates: async () => {},
      frameIndex: 12,
      setFrameIndex: () => {},
      candidateJob: null,
      candidateSample: null,
      draft: emptySegmentationDraft(),
      objectId: 1,
      profileId: "p",
    }),
  );

const candidateButton = (html: string) =>
  html.split("<button").find((button) => button.includes("후보 찾기")) ?? "";

test("candidates wait until the requested frame is on screen", () => {
  expect(candidateButton(render(true))).toContain("disabled");
  expect(candidateButton(render(false))).not.toContain("disabled");
});
