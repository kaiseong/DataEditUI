import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SegmentationSampleResult } from "@/lib/segmentation-api";
import { emptySegmentationDraft } from "@/lib/segmentation-draft";
import type { Job } from "@/lib/workbench-api";
import { newObjectEdited } from "../editor-support";
import { placesHint } from "../editor-use-pointer";
import { InstructionPanel } from "../instruction-panel";
import { SampleResult } from "../sample-result";
import { frameColumnEnd } from "../use-frame-column-end";
import {
  doneNotice,
  isDoneNotice,
  LINE_BOTTOM,
  LINE_GAP,
  lineBottom,
} from "../use-notice-placement";
import { WorkflowSharedApply } from "../workflow-shared-apply";

describe("a new object's name and kind are unsaved edits", () => {
  test("as opened: no edit", () => {
    expect(newObjectEdited(false, 5, "객체 5", "protect")).toBe(false);
    // the name carried from another episode is what it opened with too
    expect(newObjectEdited(false, 1, "보드", "protect", "보드")).toBe(false);
    expect(newObjectEdited(false, 5, " 객체 5 ", "protect")).toBe(false);
  });
  test("renamed or switched to 제거할 객체: an edit", () => {
    expect(newObjectEdited(false, 5, "케이블", "protect")).toBe(true);
    expect(newObjectEdited(false, 5, "객체 5", "replace")).toBe(true);
    expect(newObjectEdited(false, 1, "케이블", "protect", "보드")).toBe(true);
  });
  test("an object in effect is compared with its saved name elsewhere", () => {
    expect(newObjectEdited(true, 5, "케이블", "replace")).toBe(false);
  });
});

test("only the main button places a hint", () => {
  expect(placesHint({ button: 0 })).toBe(true);
  expect(placesHint({ button: 1 })).toBe(false);
  expect(placesHint({ button: 2 })).toBe(false);
});

describe("the object column's box ends at the frame's tools row", () => {
  test("measured from the object column's top, with the column padding", () => {
    expect(frameColumnEnd(820.4, 200, 12)).toBe(632);
    expect(frameColumnEnd(null, 200, 12)).toBeNull();
    expect(frameColumnEnd(100, 200, 0)).toBe(0);
  });
});

describe("a notice line keeps clear of 저장·취소 and the tools row", () => {
  const view = 900;
  test("nothing under it: its own place", () => {
    expect(lineBottom(view, 50, [])).toBe(LINE_BOTTOM);
    expect(lineBottom(view, 50, [{ top: 300, bottom: 340 }])).toBe(LINE_BOTTOM);
  });
  test("over the save bar and the tools row: above the higher of them", () => {
    const bottom = lineBottom(view, 50, [
      { top: 821, bottom: 873 },
      { top: 830, bottom: 866 },
    ]);
    expect(bottom).toBe(view - 821 + LINE_GAP);
    const top = view - bottom - 50;
    expect(view - bottom).toBeLessThanOrEqual(821 - LINE_GAP);
    expect(top).toBeGreaterThan(0);
  });
  test("moving up over another row moves it above that one too", () => {
    const bottom = lineBottom(view, 50, [
      { top: 848, bottom: 900 },
      { top: 790, bottom: 826 },
    ]);
    expect(view - bottom).toBeLessThanOrEqual(790 - LINE_GAP);
  });
});

const sample = {
  result_type: "segmentation.sample",
  sample_id: "s-1",
  frame_count: 1,
  source_frame_index: 7,
  candidates: [
    { candidate_id: "2-0", object_id: 2, artifact_name: "candidate-2-0.png" },
    { candidate_id: "2-1", object_id: 2, artifact_name: "candidate-2-1.png" },
  ],
  artifacts: {},
  object_masks: { "2": 900, "3": 400 },
} as unknown as SegmentationSampleResult;

const sampleHtml = (view: string, confirmedIds: number[] = []) =>
  renderToStaticMarkup(
    createElement(SampleResult, {
      sample,
      profileId: "p",
      sampleView: view,
      setSampleView: () => {},
      objectNames: { 2: "보드(2)", 3: "판(3)" },
      onConfirm: () => {},
      confirmedIds,
    }),
  );
const buttonWith = (html: string, words: string) =>
  html.split("<button").find((button) => button.includes(words)) ?? "";

describe("sample result buttons", () => {
  test("the candidate being viewed has the pressed look", () => {
    const html = sampleHtml("candidate-2-1.png");
    expect(buttonWith(html, "후보 1 확인")).toContain('aria-pressed="true"');
    expect(buttonWith(html, "후보 0 확인")).toContain('aria-pressed="false"');
  });
  test("confirm says 프레임", () => {
    const html = sampleHtml("composite.png");
    expect(html).toContain("프레임 7에서 이 마스크로 확정");
    expect(html).not.toContain("Frame 7");
  });
  test("a confirmed object says 확정됨 and the others can still be confirmed", () => {
    const html = sampleHtml("composite.png", [2]);
    expect(html).toContain("확정됨");
    expect(html.split("이 마스크로 확정").length - 1).toBe(1);
  });
});

const panelHtml = (busy: boolean, job: Job | null) =>
  renderToStaticMarkup(
    createElement(InstructionPanel, {
      panel: "instruction",
      instructionPrompt: {
        frame_index: 0,
        target: "protect",
        text: "board",
        points: [],
        box: null,
      },
      editInstruction: () => {},
      editingObject: true,
      candidateBusy: busy,
      frameSource: "blob:f",
      frameLoading: false,
      findCandidates: async () => {},
      cancelCandidates: () => {},
      frameIndex: 0,
      setFrameIndex: () => {},
      candidateJob: job,
      candidateSample: null,
      candidatesShown: false,
      chooseCandidate: () => {},
      contextPhotos: {},
      candidatePointer: null,
      setCandidatePointer: () => {},
      objectId: 2,
      profileId: "p",
    }),
  );

describe("a candidate search can be left", () => {
  test("while it waits for an answer the panel offers 탐지 취소", () => {
    expect(panelHtml(true, null)).toContain("탐지 취소");
    expect(panelHtml(false, null)).not.toContain("탐지 취소");
  });
  test("a queued job keeps its own 대기 작업 취소 instead", () => {
    const queued = {
      id: "j",
      kind: "segmentation.sample",
      status: "queued",
      profile_id: "p",
    } as unknown as Job;
    expect(panelHtml(true, queued)).not.toContain("탐지 취소");
  });
});

test("a camera's apply does not make 전체 look busy", () => {
  const html = renderToStaticMarkup(
    createElement(WorkflowSharedApply, {
      sharedRender: { ...emptySegmentationDraft(), edge_margin_px: 0 },
      setSharedRender: () => {},
      workflowCameras: ["observation.images.front", "observation.images.right"],
      applyStates: {
        "observation.images.front": { configured: true, running: true },
        "observation.images.right": { configured: true, running: false },
      },
      applyCameras: async () => {},
      applying: true,
      configuredCameras: [
        "observation.images.front",
        "observation.images.right",
      ],
      allApproved: false,
      approvableCameras: [],
      approveReadyCameras: async () => {},
      applyMessage: null,
      applyHostRef: () => () => {},
    } as unknown as Parameters<typeof WorkflowSharedApply>[0]),
  );
  expect(html.split("처리 중").length - 1).toBe(1);
  expect(html).toContain("전체 · 카메라 2개");
});

describe("only a success notice closes by itself", () => {
  test("a text marked done is a success notice", () => {
    expect(doneNotice("객체 설정을 저장했습니다.")).toBe(
      "객체 설정을 저장했습니다.",
    );
    expect(isDoneNotice("객체 설정을 저장했습니다.")).toBe(true);
  });
  test("a refusal, a next step or nothing is not", () => {
    expect(
      isDoneNotice("Instruction 후보를 찾고 저장할 후보를 선택하세요."),
    ).toBe(false);
    expect(isDoneNotice("2개를 승인하고 멈췄습니다 (남은 3개).")).toBe(false);
    expect(isDoneNotice(null)).toBe(false);
  });
  test("only the newest marked texts are kept", () => {
    doneNotice("가장 오래된 안내");
    for (let i = 0; i < 40; i += 1) doneNotice(`안내 ${i}`);
    expect(isDoneNotice("가장 오래된 안내")).toBe(false);
    expect(isDoneNotice("안내 39")).toBe(true);
  });
});
