import { describe, expect, test } from "bun:test";
import type {
  ConfirmedSegmentationObject,
  SegmentationBatch,
  SegmentationPrompt,
  SegmentationScope,
} from "@/lib/segmentation-api";
import {
  emptySegmentationDraft,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { Profile } from "@/lib/workbench-api";
import {
  createdMessage,
  leftovers,
  rangeOf,
  shareMessage,
  textOnlyDraft,
  workflowTemplateInput,
} from "../workflow-support";

const prompt = (fields: Partial<SegmentationPrompt>) =>
  ({
    frame_index: 7,
    target: "protect",
    text: "",
    points: [],
    box: null,
    ...fields,
  }) as SegmentationPrompt;

describe("textOnlyDraft", () => {
  test("nothing for no draft", () => {
    expect(textOnlyDraft(undefined)).toBeUndefined();
  });

  test("keeps the Instruction and engine objects, drops what belongs to a frame", () => {
    const draft: SegmentationDraft = {
      ...emptySegmentationDraft(),
      prompts: [
        prompt({
          object_id: 1,
          text: "cable",
          points: [{ x: 0.1, y: 0.2, label: "include" }],
          box: [0, 0, 1, 1],
          selected_candidates: [{ sample_id: "s", candidate_id: "c" }],
          member_candidate_id: "c",
          anchor_sha256: "abc",
        }),
        prompt({ object_id: 2, text: "  ", box: [0, 0, 1, 1] }),
        prompt({ object_id: 3, source: "robot_body" }),
      ],
      corrections: [{}] as SegmentationDraft["corrections"],
      manual_regions: [{}] as NonNullable<SegmentationDraft["manual_regions"]>,
      selected_candidate_ids: ["c"],
    };
    const result = textOnlyDraft(draft)!;
    expect(result.prompts.map((item) => item.object_id)).toEqual([1, 3]);
    expect(result.prompts[0]).toMatchObject({
      text: "cable",
      frame_index: 0,
      points: [],
      box: null,
      selected_candidates: [],
      member_candidate_id: null,
      anchor_sha256: null,
    });
    expect(result.prompts[1]).toMatchObject({
      source: "robot_body",
      frame_index: 0,
    });
    expect(result.corrections).toEqual([]);
    expect(result.manual_regions).toEqual([]);
    expect(result.selected_candidate_ids).toEqual([]);
    expect(result.mode).toBe(draft.mode);
  });
});

describe("workflowTemplateInput", () => {
  const profile = { id: "p1" } as Profile;
  const scope = {
    video_keys: ["front", "wrist"],
    fingerprint: "",
    metadata_revision: "rev",
  } as unknown as SegmentationScope;
  const configured: SegmentationDraft = {
    ...emptySegmentationDraft(),
    mode: "protect_foreground",
    edge_margin_px: 4,
    prompts: [prompt({ text: "cable" })],
  };

  test("null without a profile or a camera with objects", () => {
    expect(
      workflowTemplateInput(
        null,
        scope,
        { front: configured },
        "t",
        "d",
        {},
        0,
      ),
    ).toBeNull();
    expect(
      workflowTemplateInput(
        profile,
        scope,
        { front: emptySegmentationDraft() },
        "t",
        "d",
        {},
        0,
      ),
    ).toBeNull();
  });

  test("the cameras with objects, each with its source episode", () => {
    const input = workflowTemplateInput(
      profile,
      scope,
      { front: configured, wrist: emptySegmentationDraft() },
      "  my template ",
      "d1",
      {},
      12,
    )!;
    expect(input).toMatchObject({
      profile_id: "p1",
      name: "my template",
      dataset_id: "d1",
      fingerprint: null,
      metadata_revision: "rev",
    });
    expect(input.cameras).toHaveLength(1);
    expect(input.cameras[0]).toMatchObject({
      video_key: "front",
      reuse_policy: "text_by_default",
      source_episode_index: 12,
      mode: "protect_foreground",
      camera_mode: "fixed",
      edge_margin_px: 4,
      manual_regions: [],
    });
    expect(
      workflowTemplateInput(
        profile,
        scope,
        { front: configured },
        "t",
        "d1",
        { front: 3 },
        12,
      )!.cameras[0].source_episode_index,
    ).toBe(3);
  });
});

describe("createdMessage", () => {
  const batch = (dispatchError: boolean) =>
    ({
      items: [{ dispatch_error: dispatchError ? "queue" : null }],
    }) as unknown as SegmentationBatch;

  test("a group, a failed registration, a plain batch", () => {
    expect(createdMessage(batch(false), 3)).toContain(
      "작업 묶음 3개를 한 그룹으로 등록",
    );
    expect(createdMessage(batch(true), 1)).toContain(
      "대기열 등록에 실패했습니다",
    );
    expect(createdMessage(batch(false), 1)).toContain(
      "선택 영상의 작업 묶음을 등록했습니다",
    );
  });
});

describe("share outcome", () => {
  const object = { name: "케이블" } as ConfirmedSegmentationObject;

  test("leftovers: null when every video was reached", () => {
    expect(
      leftovers(object, { applied: 2, revoked: 0, left: [], failures: [] }),
    ).toBeNull();
    expect(
      leftovers(object, {
        applied: 1,
        revoked: 0,
        left: ["a", "b"],
        failures: ["Episode 1: x"],
      }),
    ).toEqual({ object, itemIds: ["a", "b"], failures: ["Episode 1: x"] });
  });

  test("shareMessage: counts, revoked approvals and what was missed", () => {
    expect(
      shareMessage("케이블", true, {
        applied: 4,
        revoked: 0,
        left: [],
        failures: [],
      }),
    ).toBe(
      "케이블을(를) 템플릿과 같은 카메라의 다른 에피소드 4개에 반영했습니다. 바뀐 객체만 다시 추적합니다.",
    );
    const missed = shareMessage("케이블", false, {
      applied: 2,
      revoked: 1,
      left: ["a", "b", "c"],
      failures: ["Episode 1: x"],
    });
    expect(missed).toContain(
      "다른 에피소드 2개에 반영했습니다 (승인 1건 해제, 다시 검토 필요).",
    );
    expect(missed).toContain("(실패 1개 · 멈춰서 못 한 2개)");
    expect(missed).not.toContain("템플릿과");
  });
});

describe("rangeOf", () => {
  test("the lowest and highest, or nulls for none", () => {
    expect(rangeOf([5, 2, 9])).toEqual([2, 9]);
    expect(rangeOf([4])).toEqual([4, 4]);
    expect(rangeOf([])).toEqual([null, null]);
  });
});
