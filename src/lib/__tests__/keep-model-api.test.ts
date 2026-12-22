import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  applyKeepModel,
  approvedTraining,
  canTrain,
  carryOverVideos,
  getKeepModelCarryOver,
  defaultBaseModelId,
  keepModelFlow,
  keepModelLabel,
  keepModelLine,
  listKeepModels,
  trainKeepModel,
  trainingEstimate,
  type KeepModel,
  type KeepModelApplication,
} from "../keep-model-api";
import type { SegmentationBatch } from "../segmentation-api";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function model(overrides: Partial<KeepModel>): KeepModel {
  return {
    id: "m",
    profile_id: "p",
    name: "keep",
    base_model_id: null,
    base_name: "base.pt",
    video_keys: ["top"],
    dataset_ids: ["d1"],
    status: "succeeded",
    summary: null,
    metrics: null,
    weights_sha256: "a".repeat(64),
    error: null,
    created_at: "2026-11-24T00:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function batch(reviews: Array<[number, "approved" | "pending"]>) {
  return {
    id: "b",
    dataset_id: "d1",
    fingerprint: "f",
    template_id: "t",
    ready_to_export: false,
    items: reviews.map(([episode_index, review_status], index) => ({
      id: `i${index}`,
      episode_index,
      video_key: `cam${index}`,
      preview_id: `p${index}`,
      job_status: "succeeded",
      review_status,
    })),
  } as SegmentationBatch;
}

describe("keep model training", () => {
  test("counts approved videos and their episodes", () => {
    expect(
      approvedTraining(
        batch([
          [0, "approved"],
          [0, "approved"],
          [1, "approved"],
          [2, "pending"],
        ]),
      ),
    ).toEqual({ videos: 3, episodes: 2 });
  });

  test("continues from the newest model of the same dataset", () => {
    const models = [
      model({ id: "other", dataset_ids: ["d2"] }),
      model({ id: "running", status: "running" }),
      model({ id: "same" }),
      model({ id: "older" }),
    ];
    const base = { name: "base.pt", available: true };
    expect(defaultBaseModelId(models, "d1", base)).toBe("same");
    expect(defaultBaseModelId(models, "d3", base)).toBeNull();
    expect(defaultBaseModelId(models, "d3", null)).toBe("other");
    expect(defaultBaseModelId([], "d1", null)).toBeNull();
  });

  test("needs an approval and some weights", () => {
    const base = { name: "base.pt", available: true };
    expect(canTrain(0, null, base)).toBe(false);
    expect(canTrain(2, null, base)).toBe(true);
    expect(canTrain(2, null, { name: "base.pt", available: false })).toBe(
      false,
    );
    expect(canTrain(2, "m", null)).toBe(true);
  });

  test("a round on top of a model can train on its carry-over alone", () => {
    const carried = carryOverVideos({ previous: 4, corrected: 3 });
    expect(carried).toBe(7);
    expect(carryOverVideos(null)).toBe(0);
    expect(canTrain(0, "m", null, carried)).toBe(true);
    // The configured base carries nothing over.
    expect(canTrain(0, null, { name: "base.pt", available: true }, 7)).toBe(
      false,
    );
    expect(canTrain(0, "m", null, 0)).toBe(false);
  });

  test("applies a model and reads its carry-over", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      calls.push([url, init]);
      const body = url.includes("/apply")
        ? { id: "prep", kind: "segmentation.batch_prepare", status: "queued" }
        : { previous: 2, corrected: "x" };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: url.includes("/apply") ? 202 : 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;
    expect(await getKeepModelCarryOver("m1", "me")).toEqual({
      previous: 2,
      corrected: 0,
    });
    const job = await applyKeepModel("m1", {
      profile_id: "me",
      idempotency_key: "k",
      dataset_id: "d1",
    });
    expect(job.id).toBe("prep");
    expect(calls[0][0]).toBe(
      "/api/v1/segmentation/keep-models/m1/carry-over?profile_id=me",
    );
    expect(calls[1][0]).toBe("/api/v1/segmentation/keep-models/m1/apply");
    expect(calls[1][1]?.method).toBe("POST");
    expect(JSON.parse(String(calls[1][1]?.body)).dataset_id).toBe("d1");
  });

  test("describes each state in one line", () => {
    expect(keepModelLine(model({ status: "queued" }))).toBe("대기 중");
    expect(
      keepModelLine(
        model({
          status: "running",
          progress: { overall: 0.42, current_item: "YOLO 학습 3/60" },
        }),
      ),
    ).toBe("YOLO 학습 3/60 · 42%");
    expect(
      keepModelLine(
        model({
          metrics: { "metrics/mAP50-95(M)": 0.81234 },
          summary: {
            split_policy: "frames",
            episodes: 2,
            train_frames: 96,
            val_frames: 24,
          },
        }),
      ),
    ).toBe(
      "mask mAP50-95 0.812 · 에피소드 2개 · 학습 96 / 검증 24 프레임 · 에피소드가 3개 미만이라 프레임으로 검증",
    );
    expect(
      keepModelLine(
        model({
          summary: {
            split_policy: "episodes",
            episodes: 5,
            train_frames: 900,
            val_frames: 200,
            skipped_suspect_frames: 301,
            suspect_videos: 7,
          },
        }),
      ),
    ).toBe(
      "에피소드 5개 · 학습 900 / 검증 200 프레임 · 승인 마스크가 끊긴 영상 7개의 301프레임 제외",
    );
    expect(keepModelLine(model({ status: "failed", error: "no base" }))).toBe(
      "실패 · no base",
    );
  });

  test("lists and starts training through the keep-model routes", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      calls.push([url, init]);
      const body = url.endsWith("/train")
        ? { job: { id: "j", kind: "keep_model.train" }, model: model({}) }
        : { configured_base: null, models: "bad" };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: url.endsWith("/train") ? 202 : 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;
    expect(await listKeepModels("me")).toEqual({
      configured_base: null,
      models: [],
    });
    const started = await trainKeepModel({
      profile_id: "me",
      idempotency_key: "k",
      batch_ids: ["b"],
    });
    expect(started.job.id).toBe("j");
    expect(calls[0][0]).toBe("/api/v1/segmentation/keep-models?profile_id=me");
    expect(calls[1][0]).toBe("/api/v1/segmentation/keep-models/train");
    expect(calls[1][1]?.method).toBe("POST");
    expect(JSON.parse(String(calls[1][1]?.body)).batch_ids).toEqual(["b"]);
  });
});

function application(
  overrides: Partial<KeepModelApplication>,
): KeepModelApplication {
  return {
    job_id: "a",
    dataset_id: "d1",
    template_id: "t",
    video_keys: ["top"],
    episode_count: 2000,
    job_status: "succeeded",
    batch_ids: ["applied"],
    created_at: "2026-11-25T00:00:00Z",
    ...overrides,
  };
}

describe("keep model flow", () => {
  const counts = { approvedVideos: 0, approvedEpisodes: 0, correctedVideos: 0 };
  const states = (flow: ReturnType<typeof keepModelFlow>) =>
    flow.steps.map((step) => step.state);

  test("starts at approving videos", () => {
    const flow = keepModelFlow({ models: [], datasetId: "d1", ...counts });
    expect(states(flow)).toEqual(["current", "todo", "todo", "todo"]);
    expect(flow.next).toBe("train");
    expect(flow.applyTarget).toBeNull();
  });

  test("with approvals the next step is training", () => {
    const flow = keepModelFlow({
      models: [],
      datasetId: "d1",
      ...counts,
      approvedVideos: 15,
      approvedEpisodes: 5,
    });
    expect(states(flow)).toEqual(["done", "current", "todo", "todo"]);
    expect(flow.steps[0].detail).toBe("승인한 영상 15개 · 에피소드 5개");
    expect(flow.next).toBe("train");
  });

  test("a running training has no next button", () => {
    const flow = keepModelFlow({
      models: [model({ id: "r", status: "running" })],
      datasetId: "d1",
      ...counts,
    });
    expect(states(flow)).toEqual(["done", "current", "todo", "todo"]);
    expect(flow.training?.id).toBe("r");
    expect(flow.next).toBeNull();
  });

  test("a trained model is applied next, then corrected", () => {
    const trained = model({
      id: "m3",
      round: 3,
      metrics: { "metrics/mAP50-95(M)": 0.8123 },
    });
    const before = keepModelFlow({
      models: [trained],
      datasetId: "d1",
      ...counts,
    });
    expect(states(before)).toEqual(["done", "done", "current", "todo"]);
    expect(before.steps[1].detail).toBe("3차 모델 · mask mAP50-95 0.812");
    expect(before.next).toBe("apply");

    const preparing = keepModelFlow({
      models: [
        { ...trained, applications: [application({ job_status: "running" })] },
      ],
      datasetId: "d1",
      ...counts,
    });
    expect(preparing.steps[2].detail).toBe("작업 묶음 준비 중");
    expect(preparing.next).toBe("train");

    const after = keepModelFlow({
      models: [
        {
          ...trained,
          applications: [
            application({ dataset_id: "d2" }),
            application({ job_id: "old", job_status: "failed" }),
            application({ job_id: "new" }),
          ],
        },
      ],
      datasetId: "d1",
      ...counts,
      correctedVideos: 7,
    });
    expect(states(after)).toEqual(["done", "done", "done", "current"]);
    expect(after.application?.job_id).toBe("new");
    expect(after.steps[2].detail).toBe("에피소드 2,000개에 적용함");
    expect(after.steps[3].detail).toContain("7개");
    expect(after.next).toBe("train");
  });

  test("another dataset's model is applied only when nothing is approved here", () => {
    const foreign = model({ id: "x", dataset_ids: ["d2"] });
    const idle = keepModelFlow({
      models: [foreign],
      datasetId: "d1",
      ...counts,
    });
    expect(idle.applyTarget?.id).toBe("x");
    expect(idle.steps[1].detail).toContain("다른 데이터셋에서 학습");
    expect(idle.next).toBe("apply");
    const approved = keepModelFlow({
      models: [foreign],
      datasetId: "d1",
      ...counts,
      approvedVideos: 3,
      approvedEpisodes: 1,
    });
    expect(approved.next).toBe("train");
  });

  test("names a model by its round and estimates a running training", () => {
    expect(keepModelLabel(model({ round: 2 }))).toBe("2차 모델");
    expect(keepModelLabel(model({ name: "keep r1" }))).toBe("keep r1");
    expect(trainingEstimate(model({ status: "running" }))).toBeNull();
    expect(
      trainingEstimate(
        model({
          status: "running",
          progress: { overall: 0.25, elapsed_seconds: 100 },
        }),
      ),
    ).toEqual({ percent: 25, remainingSeconds: 300 });
  });
});
