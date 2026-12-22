import { describe, expect, test } from "bun:test";
import {
  addCorrectionPoint,
  bindHintsToMember,
  unassignedHints,
  instructionThreshold,
  cameraLabel,
  candidateGuidance,
  candidateGuidanceSignature,
  candidateInstructionSignature,
  instructionSignatureOf,
  setObjectTarget,
  objectForInputTarget,
  clampEdgeMargin,
  clampNormalized,
  clearFrameCorrections,
  emptySegmentationDraft,
  hasSegmentationGuidance,
  normalizeSegmentationBox,
  promptFor,
  retainRequestKey,
  updatePrompt,
  draftFromSegmentationSpec,
  orderWorkflowCameras,
  segmentationBatchCanExport,
  segmentationMaskSignature,
  invalidateChangedMaskSelection,
  moveSemanticPromptToFrame,
  objectsFromDraft,
  semanticPromptFor,
  updateSemanticPrompt,
  batchItemAttention,
  batchEstimate,
  batchItemCount,
  anchorObject,
  objectTracking,
  setObjectTracking,
  shareObjectCorrections,
  shareObjectDefinition,
  defaultRobotCameras,
  defaultRobotRole,
  isRobotObject,
  robotRefOf,
  setRobotObject,
  objectHintFrames,
  adjacentHintFrame,
  objectCarry,
  importedObjectPrompt,
  withObjectEdit,
  draftHasObject,
  reboundDraft,
  MAX_CORRECTION_POINTS,
  WORKSPACE_LIMITS,
  duplicateObject,
  objectChipFacts,
  workspaceLimitProblem,
  workspaceUsage,
  workspaceUsageLevel,
  workspaceUsageText,
} from "../segmentation-draft";
import type { ConfirmedSegmentationObject } from "../segmentation-api";

describe("segmentation draft", () => {
  test("new drafts preserve foreground with black background and require no image", () => {
    expect(emptySegmentationDraft()).toMatchObject({
      mode: "object_selection",
      render_mode: "black",
      camera_mode: "fixed",
      background_base64: "",
      manual_regions: [],
      selected_candidate_ids: [],
    });
  });

  test("object keyframes and corrections never overwrite other tracks", () => {
    let draft = updatePrompt(
      emptySegmentationDraft(),
      4,
      "protect",
      (prompt) => ({ ...prompt, text: "black plug" }),
      1,
    );
    draft = updatePrompt(
      draft,
      4,
      "protect",
      (prompt) => ({ ...prompt, text: "board" }),
      2,
    );
    expect(promptFor(draft, 4, "protect", 1).text).toBe("black plug");
    expect(promptFor(draft, 4, "protect", 2).text).toBe("board");
    draft = addCorrectionPoint(
      draft,
      4,
      "protect",
      0.03,
      { x: 0.2, y: 0.3 },
      "add",
      1,
    );
    draft = addCorrectionPoint(
      draft,
      4,
      "protect",
      0.03,
      { x: 0.6, y: 0.7 },
      "add",
      2,
    );
    expect(draft.corrections).toHaveLength(2);
    expect(
      clearFrameCorrections(draft, 4, "protect", 1).corrections[0].object_id,
    ).toBe(2);
  });

  test("manual preservation is valid guidance without a model prompt", () => {
    expect(
      hasSegmentationGuidance(
        {
          ...emptySegmentationDraft(),
          mode: "protect_foreground",
          manual_regions: [{ box: [0.2, 0.2, 0.4, 0.4] }],
        },
        "protect",
      ),
    ).toBe(true);
  });

  test("only render and selection changes reuse cached masks", () => {
    const draft = emptySegmentationDraft();
    const signature = segmentationMaskSignature(draft);
    expect(
      segmentationMaskSignature({
        ...draft,
        render_mode: "image",
        background_base64: "new-image",
        edge_margin_px: 8,
        selected_candidate_ids: ["1-1"],
      }),
    ).toBe(signature);
    expect(
      segmentationMaskSignature(
        updatePrompt(
          draft,
          0,
          "protect",
          (prompt) => ({ ...prompt, text: "board" }),
          1,
        ),
      ),
    ).not.toBe(signature);
    expect(
      segmentationMaskSignature({ ...draft, camera_mode: "wrist" }),
    ).not.toBe(signature);
  });

  test("model guidance edits clear stale candidate choices while rerender preserves them", () => {
    const current = {
      ...emptySegmentationDraft(),
      selected_candidate_ids: ["1-1"],
    };
    const edited = updatePrompt(
      current,
      0,
      "protect",
      (prompt) => ({ ...prompt, text: "new object" }),
      1,
    );
    expect(
      invalidateChangedMaskSelection(current, edited).selected_candidate_ids,
    ).toEqual([]);
    expect(
      invalidateChangedMaskSelection(current, {
        ...current,
        render_mode: "image",
      }).selected_candidate_ids,
    ).toEqual(["1-1"]);
  });

  test("workflow cameras stack front, right, left, then the rest in order", () => {
    expect(
      orderWorkflowCameras([
        "observation.images.left",
        "observation.images.wrist",
        "observation.images.right",
        "observation.images.front",
        "observation.images.top",
      ]),
    ).toEqual([
      "observation.images.front",
      "observation.images.right",
      "observation.images.left",
      "observation.images.wrist",
      "observation.images.top",
    ]);
    expect(orderWorkflowCameras(["cam_left_wrist", "cam_front"])).toEqual([
      "cam_front",
      "cam_left_wrist",
    ]);
  });

  test("edge margin is a bounded whole pixel count that survives reload", () => {
    expect(clampEdgeMargin(3.6)).toBe(4);
    expect(clampEdgeMargin(-2)).toBe(0);
    expect(clampEdgeMargin(500)).toBe(64);
    expect(clampEdgeMargin(Number.NaN)).toBe(0);
    const spec = {
      ...emptySegmentationDraft(),
      dataset_id: "source",
      fingerprint: "hash",
      episode_index: 1,
      video_key: "top",
    };
    expect(draftFromSegmentationSpec(spec).edge_margin_px).toBe(0);
    expect(
      draftFromSegmentationSpec({ ...spec, edge_margin_px: 6 }).edge_margin_px,
    ).toBe(6);
  });

  test("loaded drafts cannot leak stale source-preview cache identifiers", () => {
    const draft = draftFromSegmentationSpec({
      ...emptySegmentationDraft(),
      dataset_id: "source",
      fingerprint: "hash",
      episode_index: 1,
      video_key: "top",
      source_preview_id: "stale-cache",
    });
    expect("source_preview_id" in draft).toBe(false);
    expect("dataset_id" in draft).toBe(false);
  });

  test("export gate requires every clip successful and explicitly approved", () => {
    const item = { job_status: "succeeded", review_status: "approved" };
    expect(
      segmentationBatchCanExport({
        ready_to_export: true,
        items: [item, item],
      }),
    ).toBe(true);
    expect(
      segmentationBatchCanExport({
        ready_to_export: true,
        items: [item, { ...item, review_status: "pending" }],
      }),
    ).toBe(false);
    expect(
      segmentationBatchCanExport({
        ready_to_export: true,
        items: [item, { ...item, job_status: "failed" }],
      }),
    ).toBe(false);
    expect(
      segmentationBatchCanExport({
        ready_to_export: true,
        items: [{ ...item, dispatch_error: "offline" }],
      }),
    ).toBe(false);
    expect(
      segmentationBatchCanExport({ ready_to_export: true, items: [] }),
    ).toBe(false);
    expect(
      segmentationBatchCanExport({ ready_to_export: false, items: [item] }),
    ).toBe(false);
  });
  test("prompt edits are isolated by frame and target", () => {
    let draft = emptySegmentationDraft();
    draft = updatePrompt(draft, 3, "replace", (prompt) => ({
      ...prompt,
      text: "counter",
    }));
    draft = updatePrompt(draft, 3, "protect", (prompt) => ({
      ...prompt,
      text: "robot hand",
    }));
    expect(promptFor(draft, 3, "replace").text).toBe("counter");
    expect(promptFor(draft, 3, "protect").text).toBe("robot hand");
    expect(promptFor(draft, 4, "replace").text).toBe("");
  });

  test("empty prompt updates remove the prompt", () => {
    const seeded = updatePrompt(
      emptySegmentationDraft(),
      0,
      "replace",
      (prompt) => ({ ...prompt, text: "floor" }),
    );
    const cleared = updatePrompt(seeded, 0, "replace", (prompt) => ({
      ...prompt,
      text: " ",
    }));
    expect(cleared.prompts).toHaveLength(0);
  });

  test("correction brushes stay per-frame and protection target", () => {
    let draft = addCorrectionPoint(
      emptySegmentationDraft(),
      8,
      "protect",
      0.02,
      { x: 1.4, y: -0.2 },
    );
    expect(draft.corrections[0]).toEqual({
      frame_index: 8,
      target: "protect",
      operation: "add",
      radius: 0.02,
      points: [{ x: 1, y: 0 }],
    });
    draft = clearFrameCorrections(draft, 8, "protect");
    expect(draft.corrections).toHaveLength(0);
  });

  test("normalization rejects non-finite values and clamps bounds", () => {
    expect(clampNormalized(Number.NaN)).toBe(0);
    expect(clampNormalized(-1)).toBe(0);
    expect(clampNormalized(2)).toBe(1);
    expect(normalizeSegmentationBox([0.8, 0.9, 0.5, 0.5])).toEqual([
      0.8, 0.9, 0.2, 0.1,
    ]);
  });

  test("legacy brush corrections alone are not a valid primary prompt", () => {
    const corrected = addCorrectionPoint(
      { ...emptySegmentationDraft(), mode: "protect_foreground" },
      0,
      "replace",
      0.02,
      { x: 0.5, y: 0.5 },
    );
    expect(hasSegmentationGuidance(corrected, "replace")).toBe(false);
  });

  test("erase brush is serialized separately from add brush", () => {
    let draft = addCorrectionPoint(
      emptySegmentationDraft(),
      2,
      "replace",
      0.03,
      { x: 0.4, y: 0.5 },
    );
    draft = addCorrectionPoint(
      draft,
      2,
      "replace",
      0.03,
      { x: 0.6, y: 0.5 },
      "erase",
    );
    expect(draft.corrections.map((item) => item.operation)).toEqual([
      "add",
      "erase",
    ]);
  });

  test("ambiguous preview retries retain a key only for the exact snapshot", () => {
    const first = retainRequestKey(null, "preview:snapshot-1", () => "key-1");
    let generated = false;
    expect(
      retainRequestKey(first, "preview:snapshot-1", () => {
        generated = true;
        return "must-not-replace";
      }),
    ).toBe(first);
    expect(generated).toBe(false);
    expect(
      retainRequestKey(first, "preview:snapshot-2", () => "key-2"),
    ).toEqual({ signature: "preview:snapshot-2", key: "key-2" });
  });

  test("export retries retain a key until the approved output tuple changes", () => {
    const first = retainRequestKey(
      null,
      "profile:preview:approval:output-a",
      () => "export-key-1",
    );
    expect(
      retainRequestKey(
        first,
        "profile:preview:approval:output-a",
        () => "must-not-replace",
      ),
    ).toBe(first);
    expect(
      retainRequestKey(
        first,
        "profile:preview:approval:output-b",
        () => "export-key-2",
      ),
    ).toEqual({
      signature: "profile:preview:approval:output-b",
      key: "export-key-2",
    });
  });
});

test("object intent changes all its keyframes without changing point polarity or another object", () => {
  const draft = emptySegmentationDraft();
  draft.prompts = [0, 5].map((frame_index) => ({
    object_id: 1,
    frame_index,
    target: "protect",
    text: frame_index ? "" : "plug",
    points: [{ x: 0.5, y: 0.5, label: 0 }],
    box: null,
  }));
  draft.prompts.push({ ...draft.prompts[0], object_id: 2 });
  draft.corrections = [
    {
      object_id: 1,
      frame_index: 5,
      target: "protect",
      radius: 0.1,
      operation: "erase",
      points: [{ x: 0.4, y: 0.5 }],
    },
  ];
  const changed = setObjectTarget(draft, 1, "replace");
  expect(
    changed.prompts
      .slice(0, 2)
      .every((item) => item.target === "replace" && item.points[0].label === 0),
  ).toBe(true);
  expect(changed.prompts[2].target).toBe("protect");
  expect(changed.corrections[0].target).toBe("replace");
  expect(changed.corrections[0].operation).toBe("erase");
  expect(segmentationMaskSignature(changed)).not.toBe(
    segmentationMaskSignature(draft),
  );
});

test("new mode accepts additive brush guidance but never manual regions", () => {
  let draft = emptySegmentationDraft();
  expect(
    hasSegmentationGuidance({
      ...draft,
      manual_regions: [{ box: [0, 0, 0.5, 0.5] }],
    }),
  ).toBe(false);
  draft = addCorrectionPoint(
    draft,
    0,
    "replace",
    0.1,
    { x: 0.5, y: 0.5 },
    "add",
    1,
  );
  expect(hasSegmentationGuidance(draft)).toBe(true);
  expect(hasSegmentationGuidance(draft, "protect")).toBe(false);
});

test("switching input intent preserves existing object hints across frames", () => {
  let draft = updatePrompt(
    emptySegmentationDraft(),
    5,
    "protect",
    (p) => ({ ...p, points: [{ x: 0.3, y: 0.5, label: 1 }] }),
    1,
  );
  draft = addCorrectionPoint(
    draft,
    8,
    "protect",
    0.02,
    { x: 0.2, y: 0.4 },
    "add",
    1,
  );
  const before = JSON.stringify(draft);
  expect(objectForInputTarget(draft, 1, "protect", "replace", [1, 2])).toBe(3);
  expect(JSON.stringify(draft)).toBe(before);
  expect(objectForInputTarget(draft, 1, "protect", "protect", [1])).toBe(1);
  expect(
    objectForInputTarget(
      emptySegmentationDraft(),
      1,
      "protect",
      "replace",
      [1],
    ),
  ).toBe(1);
  expect(
    objectForInputTarget(
      draft,
      1,
      "protect",
      "replace",
      Array.from({ length: 32 }, (_, i) => i + 1),
    ),
  ).toBeNull();
});

test("confirmed objects exclude unconfirmed annotations and member hints remain isolated", () => {
  const base = emptySegmentationDraft();
  const first = updatePrompt(
    base,
    0,
    "protect",
    (p) => ({ ...p, points: [{ x: 0.2, y: 0.3, label: 1 }] }),
    1,
    "1-2",
  );
  const next = updatePrompt(
    first,
    0,
    "protect",
    (p) => ({ ...p, points: [{ x: 0.8, y: 0.3, label: 0 }] }),
    1,
    "1-3",
  );
  expect(next.prompts).toHaveLength(2);
  expect(promptFor(next, 0, "protect", 1, "1-2").points[0].label).toBe(1);
  expect(promptFor(next, 0, "protect", 1, "1-3").points[0].label).toBe(0);
});

test("candidate preview retains same-object frame hints without other objects", () => {
  const draft = emptySegmentationDraft();
  draft.prompts = [
    {
      object_id: 1,
      target: "protect",
      frame_index: 0,
      text: "board",
      points: [{ x: 0.2, y: 0.3, label: 1 }],
      box: [0.1, 0.1, 0.3, 0.3],
    },
    {
      object_id: 2,
      target: "replace",
      frame_index: 0,
      text: "wire",
      points: [],
      box: null,
    },
  ];
  draft.corrections = [
    {
      object_id: 1,
      target: "protect",
      frame_index: 0,
      operation: "add",
      radius: 0.02,
      points: [{ x: 0.2, y: 0.3 }],
    },
    {
      object_id: 1,
      target: "protect",
      frame_index: 1,
      operation: "add",
      radius: 0.02,
      points: [{ x: 0.2, y: 0.3 }],
    },
  ];
  const input = candidateGuidance(draft, 1, 0);
  expect(input.prompts).toHaveLength(1);
  expect(input.prompts[0].points).toHaveLength(1);
  expect(input.prompts[0].box).toEqual([0.1, 0.1, 0.3, 0.3]);
  expect(input.corrections).toHaveLength(1);
  const before = candidateGuidanceSignature(draft, 1, 0);
  draft.prompts[0].points = [];
  expect(candidateGuidanceSignature(draft, 1, 0)).not.toBe(before);
});

describe("candidateInstructionSignature", () => {
  const draft = () => ({
    ...emptySegmentationDraft(),
    prompts: [
      {
        object_id: 2,
        frame_index: 0,
        target: "protect" as const,
        text: "plug",
        confidence_threshold: 0.3,
        selected_candidates: [{ sample_id: "s", candidate_id: "2-0" }],
        points: [],
        box: null,
      },
    ],
  });

  test("reads the same from a search's signature, whatever Labeling adds", () => {
    const found = draft();
    const signature = candidateGuidanceSignature(found, 2, 0);
    expect(instructionSignatureOf(signature)).toBe(
      candidateInstructionSignature(found, 2, 0),
    );
    // A point, a Box, a member prompt, a brush stroke and another choice.
    let labeled = updatePrompt(
      found,
      0,
      "protect",
      (p) => ({ ...p, points: [{ x: 0.1, y: 0.2, label: 1 }] }),
      2,
    );
    labeled = updatePrompt(
      labeled,
      0,
      "protect",
      (p) => ({ ...p, box: [0.1, 0.1, 0.2, 0.2] }),
      2,
      "2-0",
    );
    labeled = addCorrectionPoint(
      labeled,
      0,
      "protect",
      0.02,
      { x: 0.3, y: 0.3 },
      "add",
      2,
      "2-0",
    );
    labeled.prompts[0].selected_candidates = [];
    expect(candidateGuidanceSignature(labeled, 2, 0)).not.toBe(signature);
    expect(candidateInstructionSignature(labeled, 2, 0)).toBe(
      instructionSignatureOf(signature)!,
    );
  });

  test("changes with the words, the score, the frame or the object", () => {
    const signature = instructionSignatureOf(
      candidateGuidanceSignature(draft(), 2, 0),
    );
    const words = draft();
    words.prompts[0].text = "cable";
    const score = draft();
    score.prompts[0].confidence_threshold = 0.5;
    expect(candidateInstructionSignature(words, 2, 0)).not.toBe(signature);
    expect(candidateInstructionSignature(score, 2, 0)).not.toBe(signature);
    expect(candidateInstructionSignature(draft(), 2, 1)).not.toBe(signature);
    expect(candidateInstructionSignature(draft(), 3, 0)).not.toBe(signature);
  });

  test("an unreadable signature is null", () => {
    expect(instructionSignatureOf(undefined)).toBeNull();
    expect(instructionSignatureOf("not json")).toBeNull();
  });
});

describe("object-level Instruction", () => {
  const ref = { sample_id: "s-1", candidate_id: "1-3" };
  const base = {
    ...emptySegmentationDraft(),
    prompts: [
      {
        object_id: 1,
        frame_index: 10,
        target: "protect" as const,
        text: "board",
        confidence_threshold: 0.4,
        selected_candidates: [ref],
        points: [{ x: 0.5, y: 0.5, label: 1 as const }],
        box: null,
      },
    ],
  };

  test("the Instruction is the same on every frame", () => {
    expect(semanticPromptFor(base, 1, "protect", 300).frame_index).toBe(10);
    expect(semanticPromptFor(base, 1, "protect", 300).text).toBe("board");
    const edited = updateSemanticPrompt(base, 1, "protect", 300, (p) => ({
      ...p,
      confidence_threshold: 0.6,
    }));
    expect(edited.prompts).toHaveLength(1);
    expect(edited.prompts[0].frame_index).toBe(10);
    expect(edited.prompts[0].confidence_threshold).toBe(0.6);
  });

  test("re-detecting moves the Instruction but keeps old geometry", () => {
    const moved = moveSemanticPromptToFrame(base, 1, "protect", 300);
    const semantic = moved.prompts.find((p) => p.text);
    const geometry = moved.prompts.find((p) => !p.text);
    expect(semantic?.frame_index).toBe(300);
    expect(semantic?.confidence_threshold).toBe(0.4);
    expect(semantic?.selected_candidates).toEqual([]);
    expect(geometry?.frame_index).toBe(10);
    expect(geometry?.points).toHaveLength(1);
  });

  test("objects in effect come from the draft, named from the workspace", () => {
    const draft = {
      ...base,
      corrections: [
        {
          object_id: 2,
          frame_index: 0,
          target: "replace" as const,
          operation: "add" as const,
          radius: 0.02,
          points: [{ x: 0.1, y: 0.1 }],
        },
      ],
    };
    const objects = objectsFromDraft(draft, [
      {
        object_id: 1,
        name: "보드",
        target: "protect",
        prompts: [],
        corrections: [],
      },
    ]);
    expect(
      objects.map((item) => [item.object_id, item.name, item.target]),
    ).toEqual([
      [1, "보드", "protect"],
      [2, "객체 2", "replace"],
    ]);
    // An object carried from another episode keeps its name there until this
    // episode saves its own; a saved name still wins.
    expect(
      objectsFromDraft(
        draft,
        [
          {
            object_id: 1,
            name: "보드",
            target: "protect",
            prompts: [],
            corrections: [],
          },
        ],
        { 1: "옛 이름", 2: "케이블" },
      ).map((item) => item.name),
    ).toEqual(["보드", "케이블"]);
  });

  test("a server null member id extends the same brush stroke", () => {
    const fromServer = {
      ...emptySegmentationDraft(),
      corrections: [
        {
          object_id: 1,
          frame_index: 0,
          target: "protect" as const,
          operation: "add" as const,
          radius: 0.02,
          member_candidate_id: null,
          points: [{ x: 0.1, y: 0.1 }],
        },
      ],
    };
    const next = addCorrectionPoint(
      fromServer,
      0,
      "protect",
      0.02,
      { x: 0.2, y: 0.2 },
      "add",
      1,
    );
    expect(next.corrections).toHaveLength(1);
    expect(next.corrections[0].points).toHaveLength(2);
  });
});

describe("batch rework list", () => {
  const base = {
    id: "i",
    episode_index: 3,
    video_key: "observation.images.wrist",
    preview_id: "p",
    review_status: "pending" as const,
  };
  const result = {
    preview_id: "p",
    recipe_hash: "h",
    fingerprint: "f",
    frame_count: 100,
    model: "SAM 3.1",
  };

  test("failed, blocked and unselected items need work", () => {
    expect(batchItemAttention({ ...base, job_status: "failed" })).toContain(
      "실패",
    );
    expect(
      batchItemAttention({
        ...base,
        job_status: "succeeded",
        result: { ...result, selection_required: true },
      }),
    ).toContain("후보 선택");
    expect(batchItemAttention({ ...base, job_status: "running" })).toBeNull();
    // A guidance error is corrected in the editor; others can simply run again.
    expect(
      batchItemAttention({
        ...base,
        job_status: "failed",
        error_code: "segmentation_guidance",
      }),
    ).toContain("보정");
    expect(
      batchItemAttention({ ...base, job_status: "interrupted" }),
    ).toContain("다시 실행");
  });

  test("an object missing on some frames is reported with its range", () => {
    const covered = {
      ...base,
      job_status: "succeeded",
      result: {
        ...result,
        object_coverage: [
          {
            object_id: 2,
            target: "protect" as const,
            visible_frames: 100,
            frame_count: 100,
            missing_ranges: [],
          },
          {
            object_id: 4,
            target: "protect" as const,
            visible_frames: 70,
            frame_count: 100,
            missing_ranges: [
              [40, 59],
              [90, 99],
            ] as Array<[number, number]>,
          },
        ],
      },
    };
    expect(batchItemAttention(covered)).toBe(
      "객체 4 누락 30/100프레임 (40–59 외 1구간)",
    );
    expect(
      batchItemAttention({
        ...covered,
        result: {
          ...covered.result,
          object_coverage: [covered.result.object_coverage[0]],
        },
      }),
    ).toBeNull();
    expect(batchItemAttention(covered, true)).toContain("재생성");
  });
});

describe("batch list rows", () => {
  test("count videos from compact rows and from whole batches", () => {
    const row = {
      id: "b",
      dataset_id: "d",
      fingerprint: "f",
      template_id: "t",
    };
    expect(batchItemCount({ ...row, item_count: 7, items: [] })).toBe(7);
    expect(
      batchItemCount({
        ...row,
        items: [
          {
            id: "i",
            episode_index: 0,
            video_key: "top",
            preview_id: null,
            job_status: "pending",
            review_status: "pending",
          },
        ],
      }),
    ).toBe(1);
    expect(batchItemCount(row)).toBe(0);
  });
});

describe("progress estimates", () => {
  test("whole-job remaining time extrapolates from elapsed time", async () => {
    const { wholeJobEstimate, formatDuration } =
      await import("../job-presentation");
    expect(wholeJobEstimate(0.25, 60)).toEqual({
      percent: 25,
      remainingSeconds: 180,
    });
    expect(wholeJobEstimate(0.01, 60)?.remainingSeconds).toBeNull();
    expect(wholeJobEstimate(undefined, 60)).toBeNull();
    expect(formatDuration(3725)).toBe("1시간 2분");
    expect(formatDuration(200)).toBe("3분 20초");
    expect(formatDuration(9)).toBe("9초");
  });

  test("batch estimate uses finished items and the running item's fraction", () => {
    const item = (
      job_status: string,
      started?: string,
      finished?: string,
      overall?: number,
    ) => ({
      id: job_status,
      episode_index: 0,
      video_key: "wrist",
      preview_id: "p",
      review_status: "pending" as const,
      job_status,
      started_at: started,
      finished_at: finished,
      progress: overall === undefined ? null : { overall },
    });
    const now = Date.parse("2026-10-02T00:10:00Z");
    const estimate = batchEstimate(
      [
        item("succeeded", "2026-10-02T00:00:00Z", "2026-10-02T00:03:00Z"),
        item("failed", "2026-10-02T00:03:00Z", "2026-10-02T00:06:00Z"),
        item("running", "2026-10-02T00:06:00Z", undefined, 0.5),
        item("queued"),
      ],
      now,
    );
    expect(estimate).toEqual({
      done: 2,
      total: 4,
      percent: 62,
      remainingSeconds: 270,
    });
    const first = batchEstimate(
      [
        item("running", "2026-10-02T00:08:00Z", undefined, 0.25),
        item("queued"),
      ],
      now,
    );
    expect(first.remainingSeconds).toBe(480 * 1.75);
    // A failure that ends after 10 s does not shorten the estimate.
    const quickFailure = batchEstimate(
      [
        item("succeeded", "2026-10-02T00:00:00Z", "2026-10-02T00:03:00Z"),
        item("failed", "2026-10-02T00:03:00Z", "2026-10-02T00:03:10Z"),
        item("queued"),
        item("queued"),
      ],
      now,
    );
    expect(quickFailure.done).toBe(2);
    expect(quickFailure.remainingSeconds).toBe(360);
    // An item not queued yet ("pending") is not done either.
    expect(batchEstimate([item("pending"), item("interrupted")], now)).toEqual(
      expect.objectContaining({ done: 1, total: 2 }),
    );
  });
});

describe("confirmed masks", () => {
  const chosen = { sample_id: "s1", candidate_id: "5-5" };
  const base = () => ({
    ...emptySegmentationDraft(),
    prompts: [
      {
        object_id: 5,
        frame_index: 1120,
        target: "protect" as const,
        text: "arm",
        confidence_threshold: 0.1,
        selected_candidates: [chosen],
        points: [],
        box: null,
      },
      {
        object_id: 5,
        frame_index: 1120,
        target: "protect" as const,
        text: "",
        member_candidate_id: "5-5",
        points: [{ x: 0.5, y: 0.5, label: 1 as const }],
        box: null,
      },
      {
        object_id: 6,
        frame_index: 3,
        target: "protect" as const,
        text: "plug",
        selected_candidates: [{ sample_id: "s2", candidate_id: "6-1" }],
        points: [],
        box: null,
      },
    ],
  });

  test("a mask confirmed on the Instruction frame replaces chosen candidates", () => {
    const next = anchorObject(base(), 5, "protect", 1120, "a".repeat(64));
    const [semantic, hint, other] = next.prompts;
    expect(semantic.anchor_sha256).toBe("a".repeat(64));
    expect(semantic.selected_candidates).toEqual([]);
    expect(hint.member_candidate_id).toBeNull();
    expect(other.selected_candidates).toEqual([
      { sample_id: "s2", candidate_id: "6-1" },
    ]);
  });

  test("another frame gets its own anchor prompt and keeps the tracking mode", () => {
    const tracked = setObjectTracking(base(), 5, "in_out");
    expect(objectTracking(tracked, 5)).toBe("in_out");
    expect(objectTracking(tracked, 6)).toBeNull();
    const once = anchorObject(tracked, 5, "protect", 1500, "b".repeat(64));
    const twice = anchorObject(once, 5, "protect", 1500, "c".repeat(64));
    const anchors = twice.prompts.filter(
      (p) => p.object_id === 5 && p.anchor_sha256 && !p.text,
    );
    expect(anchors).toHaveLength(1); // re-confirming a frame replaces it
    expect(anchors[0]).toMatchObject({
      frame_index: 1500,
      anchor_sha256: "c".repeat(64),
      tracking: "in_out",
    });
  });
});

describe("sharing a corrected object", () => {
  const prompt = (
    over: Partial<import("../segmentation-api").SegmentationPrompt>,
  ) => ({
    object_id: 3,
    frame_index: 0,
    target: "protect" as const,
    text: "",
    points: [],
    box: null,
    ...over,
  });
  const saved = (over: Record<string, unknown>[] = []) => ({
    object_id: 3,
    name: "black arm",
    target: "protect" as const,
    prompts: [
      prompt({
        frame_index: 900,
        text: "black arm",
        confidence_threshold: 0.2,
        anchor_sha256: "a".repeat(64),
        tracking: "in_out" as const,
        auto_select: "best" as const,
      }),
      prompt({ frame_index: 900, points: [{ x: 0.1, y: 0.1, label: 1 }] }),
      ...over.map((item) => prompt(item)),
    ],
    corrections: [],
  });

  test("updates the Instruction, keeps the episode's own hints unlinked", () => {
    const other = [
      prompt({
        frame_index: 40,
        text: "arm",
        confidence_threshold: 0.5,
        selected_candidates: [{ sample_id: "s", candidate_id: "3-1" }],
      }),
      prompt({
        frame_index: 40,
        member_candidate_id: "3-1",
        points: [{ x: 0.7, y: 0.7, label: 1 }],
      }),
      prompt({ object_id: 4, frame_index: 2, text: "plug" }),
    ];
    const merged = shareObjectDefinition(other, saved())!;
    expect(merged.find((p) => p.object_id === 4)?.text).toBe("plug");
    const mine = merged.filter((p) => p.object_id === 3);
    expect(mine[0]).toMatchObject({
      frame_index: 40,
      text: "black arm",
      confidence_threshold: 0.2,
      selected_candidates: [],
      anchor_sha256: null,
      tracking: "in_out",
      auto_select: "best",
    });
    expect(mine[1]).toMatchObject({
      points: [{ x: 0.7, y: 0.7, label: 1 }],
      member_candidate_id: null,
    });
    expect(mine).toHaveLength(2); // the source episode's point stays behind
  });

  test("a new object arrives on frame 0; a fixed region carries its box", () => {
    const fixed = {
      ...saved(),
      prompts: [
        prompt({
          frame_index: 120,
          text: "gripper",
          box: [0.1, 0.6, 0.3, 0.4] as [number, number, number, number],
          tracking: "fixed" as const,
          anchor_sha256: "b".repeat(64),
        }),
      ],
    };
    const mine = prompt({
      frame_index: 7,
      box: [0.5, 0.5, 0.2, 0.2] as [number, number, number, number],
      tracking: "fixed" as const,
    });
    const merged = shareObjectDefinition([mine], fixed)!;
    expect(merged).toEqual([
      expect.objectContaining({
        frame_index: 0,
        text: "gripper",
        box: [0.1, 0.6, 0.3, 0.4],
        anchor_sha256: null,
      }),
    ]); // its Box is the region everywhere; another one is replaced
    const boxOnly = {
      ...saved(),
      prompts: [
        prompt({
          box: [0.1, 0.6, 0.3, 0.4] as [number, number, number, number],
          tracking: "fixed" as const,
        }),
      ],
    };
    expect(shareObjectDefinition([], boxOnly)).toEqual([
      expect.objectContaining({ text: "", box: [0.1, 0.6, 0.3, 0.4] }),
    ]);
    const geometryOnly = {
      ...saved(),
      prompts: [prompt({ points: [{ x: 0.5, y: 0.5, label: 1 }] })],
    };
    expect(shareObjectDefinition([], geometryOnly)).toBeNull();
    // Decided by the object alone (the share prompt counts on it): an
    // episode with its own Instruction for the object changes no more.
    expect(
      shareObjectDefinition([mine, prompt({ text: "arm" })], geometryOnly),
    ).toBeNull();
    expect(shareObjectDefinition([prompt({ text: "arm" })], boxOnly)).not.toBe(
      null,
    );
  });

  test("brush strokes of the shared object follow its new 남기기/제거하기", () => {
    const stroke = (over: Record<string, unknown>) => ({
      object_id: 3,
      frame_index: 12,
      target: "protect" as const,
      operation: "add" as const,
      radius: 4,
      points: [{ x: 0.2, y: 0.2 }],
      ...over,
    });
    const removed = { ...saved(), target: "replace" as const };
    const result = shareObjectCorrections(
      [
        stroke({}),
        stroke({ object_id: 4 }),
        stroke({ object_id: undefined, target: "replace" }),
      ],
      removed,
    );
    expect(result.map((c) => c.target)).toEqual([
      "replace",
      "protect",
      "replace",
    ]);
    expect(result[0]).toMatchObject({
      frame_index: 12,
      points: [{ x: 0.2, y: 0.2 }],
    });
    // unchanged purpose: strokes are kept as they are
    expect(shareObjectCorrections([stroke({})], saved())).toEqual([stroke({})]);
  });
});

describe("robot body objects", () => {
  const share = shareObjectDefinition;
  const guidance = hasSegmentationGuidance;
  const empty = emptySegmentationDraft;
  const profile = {
    id: "rby1m-v1.2-high-speed",
    label: "RB-Y1",
    state_dim: 16,
    roles: ["head", "left_wrist", "right_wrist"],
    default_torso_deg: [0, -29.75, 67.57, -15.38, 0, 10],
    default_head_deg: [0, 49],
    role_name_patterns: {
      head: ["front", "head", "top"],
      left_wrist: ["left"],
      right_wrist: ["right"],
    },
    role_sizes: {},
  };
  const ref = {
    profile_id: profile.id,
    role: "left_wrist" as const,
    calibration_id: "cal-1",
  };

  test("roles default from the camera names", () => {
    expect(defaultRobotRole("observation.images.front", profile)).toBe("head");
    expect(defaultRobotRole("observation.images.left", profile)).toBe(
      "left_wrist",
    );
    expect(defaultRobotRole("observation.images.depth", profile)).toBeNull();
    expect(
      defaultRobotCameras(
        [
          "observation.images.front",
          "observation.images.right",
          "observation.images.left",
        ],
        profile,
      ),
    ).toEqual({
      head: "observation.images.front",
      left_wrist: "observation.images.left",
      right_wrist: "observation.images.right",
    });
  });

  test("setting a robot object replaces that object's SAM hints and brushes", () => {
    let draft = empty();
    draft = {
      ...draft,
      prompts: [
        {
          object_id: 1,
          frame_index: 3,
          target: "protect",
          text: "arm",
          points: [],
          box: null,
        },
        {
          object_id: 2,
          frame_index: 0,
          target: "protect",
          text: "board",
          points: [],
          box: null,
        },
      ],
      corrections: [
        {
          object_id: 1,
          frame_index: 3,
          target: "protect",
          operation: "add",
          radius: 0.1,
          points: [{ x: 0.5, y: 0.5 }],
        },
      ],
    };
    const next = setRobotObject(draft, 1, ref);
    expect(isRobotObject(next, 1)).toBe(true);
    expect(isRobotObject(next, 2)).toBe(false);
    expect(robotRefOf(next, 1)).toEqual(ref);
    expect(next.corrections).toEqual([]);
    expect(
      next.prompts.map((p: { object_id?: number }) => p.object_id),
    ).toEqual([2, 1]);
    expect(next.prompts[1]).toMatchObject({
      source: "robot_body",
      target: "protect",
      text: "",
      frame_index: 0,
    });
    expect(guidance(next, "protect")).toBe(true);
    const cleared = setRobotObject(next, 1, null);
    expect(isRobotObject(cleared, 1)).toBe(false);
  });

  test("sharing a robot object copies its robot prompt to other episodes", () => {
    const object = {
      object_id: 1,
      name: "로봇",
      target: "protect" as const,
      prompts: [
        {
          object_id: 1,
          frame_index: 0,
          target: "protect" as const,
          text: "",
          points: [],
          box: null,
          source: "robot_body" as const,
          robot: ref,
        },
      ],
      corrections: [],
    };
    const prompts = [
      {
        object_id: 1,
        frame_index: 5,
        target: "protect" as const,
        text: "old",
        points: [],
        box: null,
      },
      {
        object_id: 2,
        frame_index: 0,
        target: "protect" as const,
        text: "board",
        points: [],
        box: null,
      },
    ];
    const shared = share(prompts, object);
    expect(shared).toHaveLength(2);
    expect(
      shared?.find((p: { object_id?: number }) => p.object_id === 1),
    ).toMatchObject({ source: "robot_body", robot: ref, frame_index: 0 });
  });
});

describe("hint frames on the timeline", () => {
  test("lists each object's frames with points, Box, brush, Instruction or anchor", () => {
    let draft = updatePrompt(
      emptySegmentationDraft(),
      12,
      "protect",
      (p) => ({ ...p, points: [{ x: 0.1, y: 0.2, label: 1 }] }),
      1,
    );
    draft = updatePrompt(
      draft,
      3,
      "protect",
      (p) => ({ ...p, box: [0.1, 0.1, 0.2, 0.2] }),
      1,
    );
    draft = addCorrectionPoint(
      draft,
      40,
      "protect",
      0.02,
      { x: 0.5, y: 0.5 },
      "add",
      1,
    );
    draft = updatePrompt(
      draft,
      7,
      "replace",
      (p) => ({ ...p, text: "cable" }),
      2,
    );
    draft = setRobotObject(draft, 3, {
      profile_id: "rby1",
      role: "head",
      calibration_id: "c",
    });
    const frames = objectHintFrames(draft);
    expect(frames.get(1)).toEqual([3, 12, 40]);
    expect(frames.get(2)).toEqual([7]);
    // A robot body object has no frame of its own.
    expect(frames.has(3)).toBe(false);
  });

  test("finds the previous and next hint frame", () => {
    expect(adjacentHintFrame([3, 12, 40], 12, 1)).toBe(40);
    expect(adjacentHintFrame([3, 12, 40], 12, -1)).toBe(3);
    expect(adjacentHintFrame([3, 12, 40], 0, -1)).toBeNull();
    expect(adjacentHintFrame([3, 12, 40], 41, 1)).toBeNull();
    expect(adjacentHintFrame([], 5, 1)).toBeNull();
  });
});

describe("what an object carries to other episodes", () => {
  const object = (
    prompts: ConfirmedSegmentationObject["prompts"],
    corrections: ConfirmedSegmentationObject["corrections"] = [],
  ): ConfirmedSegmentationObject => ({
    object_id: 1,
    name: "부품",
    target: "protect",
    prompts,
    corrections,
  });
  const prompt = (
    extra: Partial<ConfirmedSegmentationObject["prompts"][number]>,
  ) => ({
    object_id: 1,
    frame_index: 4,
    target: "protect" as const,
    text: "",
    points: [],
    box: null,
    ...extra,
  });

  test("follows the batch rule for cameras that detect again by text", () => {
    expect(objectCarry(object([prompt({ text: "plug" })]))).toBe("text");
    expect(
      objectCarry(
        object([
          prompt({ text: "plug", points: [{ x: 0.1, y: 0.1, label: 1 }] }),
        ]),
      ),
    ).toBe("text");
    expect(
      objectCarry(
        object([prompt({ box: [0.1, 0.1, 0.3, 0.3], tracking: "fixed" })]),
      ),
    ).toBe("fixed");
    expect(
      objectCarry(
        object([
          prompt({
            source: "robot_body",
            robot: { profile_id: "r", role: "head", calibration_id: "c" },
          }),
        ]),
      ),
    ).toBe("robot");
    // A keep-model object runs the same model on every episode.
    const keep = object([
      prompt({ source: "keep_model", keep_model: { model_id: "m1" } }),
    ]);
    expect(objectCarry(keep)).toBe("robot");
    expect(duplicateObject(keep, 2)).toBeNull();
    expect(importedObjectPrompt(keep, 2, 0)).toBeNull();
    // Clicks only: the representative episode alone.
    expect(
      objectCarry(object([prompt({ points: [{ x: 0.1, y: 0.1, label: 1 }] })])),
    ).toBe("episode");
    expect(objectCarry(object([prompt({ box: [0.1, 0.1, 0.3, 0.3] })]))).toBe(
      "episode",
    );
    expect(
      objectCarry(
        object(
          [],
          [
            {
              object_id: 1,
              frame_index: 4,
              target: "protect",
              operation: "add",
              radius: 0.02,
              points: [{ x: 0.5, y: 0.5 }],
            },
          ],
        ),
      ),
    ).toBe("episode");
  });

  test("an imported object brings its Instruction, not another camera's hints", () => {
    const source = object([
      prompt({
        text: "black plug",
        confidence_threshold: 0.4,
        auto_select: "best",
        tracking: "fixed",
        box: [0.1, 0.1, 0.2, 0.2],
        points: [{ x: 0.2, y: 0.2, label: 1 }],
        selected_candidates: [{ sample_id: "s", candidate_id: "1-0" }],
        anchor_sha256: "a".repeat(64),
      }),
    ]);
    expect(importedObjectPrompt(source, 5, 30)).toEqual({
      object_id: 5,
      frame_index: 30,
      target: "protect",
      text: "black plug",
      confidence_threshold: 0.4,
      selected_candidates: [],
      member_candidate_id: null,
      points: [],
      box: null,
      anchor_sha256: null,
      tracking: null,
      auto_select: "best",
    });
    expect(
      importedObjectPrompt(
        object([prompt({ points: [{ x: 0.2, y: 0.2, label: 1 }] })]),
        5,
        0,
      ),
    ).toBeNull();
  });
});

describe("one object's edit on top of the others", () => {
  const prompt = (objectId: number, frame: number) => ({
    object_id: objectId,
    frame_index: frame,
    target: "protect" as const,
    text: "",
    points: [{ x: 0.1 * objectId, y: 0.2, label: 1 as const }],
    box: null,
  });
  const stroke = (objectId: number) => ({
    object_id: objectId,
    frame_index: 3,
    target: "protect" as const,
    operation: "add" as const,
    radius: 0.02,
    points: [{ x: 0.3, y: 0.3 }],
  });

  test("replaces only that object's prompts and corrections", () => {
    const base = {
      ...emptySegmentationDraft(),
      render_mode: "white" as const,
      prompts: [prompt(1, 0), prompt(2, 0)],
      corrections: [stroke(1), stroke(2)],
    };
    const edit = {
      prompts: [prompt(2, 9), prompt(1, 40)],
      corrections: [],
    };
    const merged = withObjectEdit(base, edit, 2);
    expect(merged.render_mode).toBe("white");
    expect(merged.prompts).toEqual([prompt(1, 0), prompt(2, 9)]);
    expect(merged.corrections).toEqual([stroke(1)]);
  });

  test("an object without an id is object 1", () => {
    const legacy = { ...prompt(1, 0), object_id: undefined };
    const merged = withObjectEdit(
      { ...emptySegmentationDraft(), prompts: [legacy, prompt(2, 0)] },
      { prompts: [prompt(1, 5)], corrections: [] },
      1,
    );
    expect(merged.prompts).toEqual([prompt(2, 0), prompt(1, 5)]);
  });

  test("tells whether a draft holds anything of an object", () => {
    const draft = {
      ...emptySegmentationDraft(),
      prompts: [{ ...prompt(1, 0), object_id: undefined }],
      corrections: [stroke(3)],
    };
    expect(draftHasObject(draft, 1)).toBe(true);
    expect(draftHasObject(draft, 3)).toBe(true);
    expect(draftHasObject(draft, 2)).toBe(false);
    expect(draftHasObject(emptySegmentationDraft(), 1)).toBe(false);
  });
});

describe("keeping stale objects on the current source", () => {
  const prompt = (objectId: number, frame: number) => ({
    object_id: objectId,
    frame_index: frame,
    target: "protect" as const,
    text: "",
    points: [{ x: 0.1 * objectId, y: 0.2, label: 1 as const }],
    box: null,
  });
  const opened = {
    ...emptySegmentationDraft(),
    prompts: [prompt(1, 0), prompt(2, 4)],
  };

  test("the empty edit a stale load opened is closed, every object kept", () => {
    // A stale load opens object 1 for editing with nothing in the draft.
    const rebound = reboundDraft(opened, emptySegmentationDraft(), 1, true);
    expect(rebound.keepsEdit).toBe(false);
    expect(rebound.draft).toBe(opened);
    expect(objectsFromDraft(rebound.draft).map((o) => o.object_id)).toEqual([
      1, 2,
    ]);
  });

  test("an edit kept through a save conflict stays on top", () => {
    const kept = {
      ...emptySegmentationDraft(),
      prompts: [prompt(2, 9)],
    };
    const rebound = reboundDraft(opened, kept, 2, true);
    expect(rebound.keepsEdit).toBe(true);
    expect(rebound.draft.prompts).toEqual([prompt(1, 0), prompt(2, 9)]);
  });

  test("nothing is kept when no object is being edited", () => {
    const rebound = reboundDraft(
      opened,
      { ...emptySegmentationDraft(), prompts: [prompt(1, 7)] },
      1,
      false,
    );
    expect(rebound).toEqual({ draft: opened, keepsEdit: false });
  });
});

describe("brush size per stroke", () => {
  const sizes = (draft: ReturnType<typeof emptySegmentationDraft>) =>
    draft.corrections.map((item) => [item.radius, item.points.length]);

  test("another size starts its own stroke group; the same size extends one", () => {
    let draft = addCorrectionPoint(
      emptySegmentationDraft(),
      3,
      "protect",
      0.05,
      { x: 0.2, y: 0.2 },
      "add",
      1,
    );
    draft = addCorrectionPoint(
      draft,
      3,
      "protect",
      0.05,
      { x: 0.3, y: 0.2 },
      "add",
      1,
    );
    draft = addCorrectionPoint(
      draft,
      3,
      "protect",
      0.01,
      { x: 0.4, y: 0.2 },
      "add",
      1,
    );
    // The wide strokes keep their size after the brush got thinner.
    expect(sizes(draft)).toEqual([
      [0.05, 2],
      [0.01, 1],
    ]);
    draft = addCorrectionPoint(
      draft,
      3,
      "protect",
      0.05,
      { x: 0.5, y: 0.2 },
      "add",
      1,
    );
    expect(sizes(draft)).toEqual([
      [0.01, 1],
      [0.05, 3],
    ]);
  });

  test("a full stroke group goes on in a new one", () => {
    const full = {
      ...emptySegmentationDraft(),
      corrections: [
        {
          object_id: 1,
          frame_index: 0,
          target: "protect" as const,
          operation: "add" as const,
          radius: 0.02,
          points: Array.from({ length: MAX_CORRECTION_POINTS }, (_, i) => ({
            x: i / 2000,
            y: 0.5,
          })),
        },
      ],
    };
    const next = addCorrectionPoint(
      full,
      0,
      "protect",
      0.02,
      { x: 0.9, y: 0.9 },
      "add",
      1,
    );
    expect(sizes(next)).toEqual([
      [0.02, MAX_CORRECTION_POINTS],
      [0.02, 1],
    ]);
  });
});

describe("per camera limits", () => {
  const object = (
    id: number,
    prompts: number,
    corrections: number,
  ): ConfirmedSegmentationObject => ({
    object_id: id,
    name: `객체 ${id}`,
    target: "protect",
    prompts: Array.from({ length: prompts }, (_, frame) => ({
      object_id: id,
      frame_index: frame,
      target: "protect" as const,
      text: "",
      points: [{ x: 0.5, y: 0.5, label: 1 as const }],
      box: null,
    })),
    corrections: Array.from({ length: corrections }, (_, frame) => ({
      object_id: id,
      frame_index: frame,
      target: "protect" as const,
      operation: "add" as const,
      radius: 0.02,
      points: [{ x: 0.5, y: 0.5 }],
    })),
  });

  test("counts every object of the camera and says how close it is", () => {
    const usage = workspaceUsage([object(1, 3, 10), object(2, 2, 0)]);
    expect([usage.prompts, usage.corrections]).toEqual([5, 10]);
    expect(usage.bytes).toBe(
      new TextEncoder().encode(
        JSON.stringify([object(1, 3, 10), object(2, 2, 0)]),
      ).length,
    );
    expect(workspaceUsageText(usage)).toBe("지시 5/32 · 보정 10/100");
    expect(workspaceUsageLevel(usage)).toBe("ok");
    expect(workspaceLimitProblem(usage)).toBeNull();
    expect(workspaceUsageLevel(workspaceUsage([object(1, 29, 0)]))).toBe(
      "near",
    );
    expect(
      workspaceUsageLevel({
        prompts: 1,
        brushOnly: 0,
        corrections: 90,
        bytes: 10,
      }),
    ).toBe("near");
  });

  test("brush-only objects count once more when applied", () => {
    const erased = object(4, 0, 1);
    erased.corrections[0].operation = "erase";
    const usage = workspaceUsage([
      object(1, 16, 0),
      object(2, 15, 0),
      object(3, 0, 2),
      erased,
    ]);
    // saving counts 31 prompts; applying seeds one more for object 3 only
    expect([usage.prompts, usage.brushOnly]).toEqual([31, 1]);
    expect(workspaceUsageText(usage)).toBe(
      "지시 31/32 (적용 때 32) · 보정 3/100",
    );
    expect(workspaceUsageLevel(usage)).toBe("near");
    const past = workspaceUsage([
      object(1, 16, 0),
      object(2, 15, 0),
      object(3, 0, 2),
      object(5, 0, 1),
    ]);
    expect(workspaceUsageText(past)).toBe(
      "지시 31/32 (적용 때 33) · 보정 3/100",
    );
    // the save goes through; applying would be refused
    expect(workspaceUsageLevel(past)).toBe("apply");
    expect(workspaceLimitProblem(past)).toBeNull();
    expect(workspaceUsageLevel(workspaceUsage([object(1, 1, 0)]))).toBe("ok");
    expect(workspaceUsageLevel(workspaceUsage([object(1, 0, 1)]))).toBe("ok");
  });

  test("past a limit the save is refused with the numbers", () => {
    const over = workspaceUsage([object(1, 20, 0), object(2, 13, 0)]);
    expect(workspaceUsageLevel(over)).toBe("over");
    expect(workspaceLimitProblem(over)).toContain(
      "지시 33/32개 · 보정 0/100개",
    );
    const big = {
      prompts: 1,
      brushOnly: 0,
      corrections: 1,
      bytes: WORKSPACE_LIMITS.bytes + 1024 * 200,
    };
    expect(workspaceUsageText(big)).toBe(
      "지시 1/32 · 보정 1/100 · 용량 1.20/1 MiB",
    );
    expect(workspaceLimitProblem(big)).toContain("지금 1.20 MiB");
  });

  test("a size near the limit never reads as the limit itself", () => {
    const sized = (bytes: number) => ({
      prompts: 1,
      brushOnly: 0,
      corrections: 1,
      bytes,
    });
    const over = sized(WORKSPACE_LIMITS.bytes + 1);
    expect(workspaceUsageLevel(over)).toBe("over");
    expect(workspaceUsageText(over)).toContain("용량 1.01/1 MiB");
    expect(workspaceLimitProblem(over)).toContain("지금 1.01 MiB");
    const under = sized(WORKSPACE_LIMITS.bytes - 1);
    expect(workspaceUsageLevel(under)).toBe("near");
    expect(workspaceUsageText(under)).toContain("용량 0.99/1 MiB");
    expect(workspaceLimitProblem(under)).toBeNull();
    // exactly the limit is taken
    const limit = sized(WORKSPACE_LIMITS.bytes);
    expect(workspaceUsageText(limit)).toContain("용량 1.00/1 MiB");
    expect(workspaceLimitProblem(limit)).toBeNull();
  });
});

describe("object chips and copies", () => {
  const saved: ConfirmedSegmentationObject = {
    object_id: 2,
    name: "케이블",
    target: "replace",
    prompts: [
      {
        object_id: 2,
        frame_index: 4,
        target: "replace",
        text: "black cable",
        confidence_threshold: 0.4,
        selected_candidates: [{ sample_id: "s1", candidate_id: "2-0" }],
        points: [],
        box: null,
        tracking: "continuous",
        auto_select: "best",
      },
      {
        object_id: 2,
        frame_index: 9,
        target: "replace",
        text: "",
        points: [],
        box: null,
        anchor_sha256: "a".repeat(64),
      },
      {
        object_id: 2,
        frame_index: 12,
        target: "replace",
        text: "",
        member_candidate_id: "2-0",
        points: [{ x: 0.4, y: 0.4, label: 1 }],
        box: null,
      },
      {
        object_id: 2,
        frame_index: 20,
        target: "replace",
        text: "",
        points: [{ x: 0.6, y: 0.6, label: 0 }],
        box: [0.1, 0.1, 0.2, 0.2],
      },
    ],
    corrections: [
      {
        object_id: 2,
        frame_index: 20,
        target: "replace",
        operation: "add",
        radius: 0.03,
        points: [{ x: 0.2, y: 0.2 }],
      },
      {
        object_id: 2,
        frame_index: 12,
        target: "replace",
        operation: "erase",
        radius: 0.03,
        member_candidate_id: "2-0",
        points: [{ x: 0.3, y: 0.3 }],
      },
    ],
  };

  test("a chip counts the frames with hints and tells a confirmed mask", () => {
    expect(objectChipFacts(saved)).toEqual({
      hintFrames: 4,
      confirmedMask: true,
    });
    expect(
      objectChipFacts({
        ...saved,
        prompts: saved.prompts.slice(3),
        corrections: saved.corrections.slice(0, 1),
      }),
    ).toEqual({ hintFrames: 1, confirmedMask: false });
  });

  test("a copy keeps the hints and settings, not what binds them to the original", () => {
    const copy = duplicateObject(saved, 5);
    expect(copy?.object_id).toBe(5);
    expect(copy?.name).toBe("케이블 사본");
    expect(copy?.target).toBe("replace");
    expect(copy?.prompts).toEqual([
      {
        ...saved.prompts[0],
        object_id: 5,
        selected_candidates: [],
        member_candidate_id: null,
        anchor_sha256: null,
      },
      {
        ...saved.prompts[3],
        object_id: 5,
        selected_candidates: [],
        member_candidate_id: null,
        anchor_sha256: null,
      },
    ]);
    expect(copy?.corrections).toEqual([
      { ...saved.corrections[0], object_id: 5, member_candidate_id: null },
    ]);
    // The original is not changed.
    expect(saved.prompts[0].selected_candidates).toHaveLength(1);
  });

  test("a robot body object is not copied", () => {
    expect(
      duplicateObject(
        {
          object_id: 1,
          name: "로봇 몸체",
          target: "protect",
          prompts: [
            {
              object_id: 1,
              frame_index: 0,
              target: "protect",
              text: "",
              points: [],
              box: null,
              source: "robot_body",
              robot: {
                profile_id: "rby1",
                role: "head",
                calibration_id: "00000000-0000-0000-0000-000000000001",
              },
            },
          ],
          corrections: [],
        },
        3,
      ),
    ).toBeNull();
  });
});

describe("cameraLabel", () => {
  test("shows a camera by the last part of its key everywhere", () => {
    expect(cameraLabel("observation.images.cam_high")).toBe("cam_high");
    expect(cameraLabel("front")).toBe("front");
    // A key that ends in a dot keeps its full text rather than going blank.
    expect(cameraLabel("observation.images.")).toBe("observation.images.");
  });
});

describe("the least SAM score of an Instruction that stores none", () => {
  test("a new Instruction starts at 0.1, saved words keep 0.5", () => {
    expect(instructionThreshold({ text: "" })).toBe(0.1);
    expect(instructionThreshold({ text: "  " })).toBe(0.1);
    expect(instructionThreshold({ text: "black plug" })).toBe(0.5);
  });
});

describe("hints placed while an object had one candidate", () => {
  const draft = {
    ...emptySegmentationDraft(),
    prompts: [
      {
        object_id: 2,
        frame_index: 0,
        target: "protect" as const,
        text: "board",
        confidence_threshold: 0.1,
        selected_candidates: [{ sample_id: "s", candidate_id: "2-0" }],
        points: [
          { x: 0.1, y: 0.2, label: 1 as const },
          { x: 0.3, y: 0.4, label: 0 as const },
        ],
        box: [0.1, 0.1, 0.2, 0.2] as [number, number, number, number],
      },
      {
        object_id: 2,
        frame_index: 5,
        target: "protect" as const,
        text: "",
        points: [{ x: 0.5, y: 0.5, label: 1 as const }],
        box: null,
      },
      {
        object_id: 3,
        frame_index: 0,
        target: "protect" as const,
        text: "",
        points: [{ x: 0.9, y: 0.9, label: 1 as const }],
        box: null,
      },
    ],
    corrections: [
      {
        object_id: 2,
        frame_index: 0,
        target: "protect" as const,
        operation: "add" as const,
        radius: 0.025,
        points: [{ x: 0.2, y: 0.2 }],
      },
      {
        object_id: 3,
        frame_index: 0,
        target: "protect" as const,
        operation: "erase" as const,
        radius: 0.025,
        points: [{ x: 0.8, y: 0.8 }],
      },
    ],
  };

  test("are counted per object", () => {
    expect(unassignedHints(draft, 2)).toEqual({
      points: 3,
      boxes: 1,
      strokes: 1,
    });
    expect(unassignedHints(draft, 3)).toEqual({
      points: 1,
      boxes: 0,
      strokes: 1,
    });
  });

  test("become that candidate's before a second one joins", () => {
    const bound = bindHintsToMember(draft, 2, "2-0");
    expect(unassignedHints(bound, 2)).toEqual({
      points: 0,
      boxes: 0,
      strokes: 0,
    });
    const instruction = bound.prompts.find((p) => p.text === "board")!;
    expect(instruction.points).toEqual([]);
    expect(instruction.box).toBeNull();
    expect(instruction.selected_candidates).toEqual([
      { sample_id: "s", candidate_id: "2-0" },
    ]);
    expect(instruction.confidence_threshold).toBe(0.1);
    const members = bound.prompts.filter(
      (p) => p.member_candidate_id === "2-0",
    );
    expect(members.map((p) => [p.frame_index, p.points.length, p.box])).toEqual(
      [
        [0, 2, [0.1, 0.1, 0.2, 0.2]],
        [5, 1, null],
      ],
    );
    expect(members.every((p) => p.text === "" && p.object_id === 2)).toBe(true);
    expect(
      bound.corrections.find((c) => c.object_id === 2)!.member_candidate_id,
    ).toBe("2-0");
    // the other object is untouched, and a second call changes nothing
    expect(unassignedHints(bound, 3)).toEqual({
      points: 1,
      boxes: 0,
      strokes: 1,
    });
    expect(bindHintsToMember(bound, 2, "2-0")).toEqual(bound);
    // what the Labeling tab then shows for the candidate
    expect(promptFor(bound, 0, "protect", 2, "2-0").points).toHaveLength(2);
  });
});
