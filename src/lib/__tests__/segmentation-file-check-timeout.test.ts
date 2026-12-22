import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  APPROVE_TIMEOUT_MS,
  FILE_CHECK_TIMEOUT_MS,
  approveSegmentationBatchItem,
  approveSegmentationPreview,
  createSegmentationPreview,
  exportSegmentationDataset,
  getSegmentationPreview,
  rerunSegmentationBatchItems,
  rerunStoppedSegmentationBatch,
  retrySegmentationBatch,
  saveSegmentationTemplate,
  type SegmentationSpec,
} from "../segmentation-api";
import { READ_TIMEOUT_MS, WRITE_TIMEOUT_MS } from "../workbench-api";

const originalFetch = globalThis.fetch;
const originalTimeout = globalThis.setTimeout;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalTimeout;
});

/** The time limit each request sets (its timers never fire here). */
function recordLimits(): number[] {
  const delays: number[] = [];
  globalThis.setTimeout = ((_handler: () => void, delay?: number) => {
    delays.push(delay ?? 0);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  return delays;
}

/** A fetch that answers only when `answer` is called (a slow server). */
function lateFetch(body: unknown) {
  const pending: Array<() => void> = [];
  globalThis.fetch = mock(
    () =>
      new Promise<Response>((resolve) =>
        pending.push(() =>
          resolve(
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        ),
      ),
  ) as unknown as typeof fetch;
  return () => pending.splice(0).forEach((answer) => answer());
}

const spec = (extra: Partial<SegmentationSpec> = {}) =>
  ({
    dataset_id: "d",
    episode_index: 0,
    video_key: "observation.images.front",
    mode: "object_selection",
    prompts: [],
    corrections: [],
    ...extra,
  }) as unknown as SegmentationSpec;

describe("requests that wait for a file check get ten minutes", () => {
  test("approvals use the same limit", () => {
    expect(FILE_CHECK_TIMEOUT_MS).toBe(600_000);
    expect(APPROVE_TIMEOUT_MS).toBe(FILE_CHECK_TIMEOUT_MS);
  });

  test("each call that hashes a preview or walks the source", async () => {
    const delays = recordLimits();
    const answer = lateFetch({ rerun: 0, batch: {} });
    const calls = [
      approveSegmentationPreview("p", "u", "h"),
      approveSegmentationBatchItem("b", "i", "u", "h"),
      getSegmentationPreview("p", "u"),
      exportSegmentationDataset("u", "k", "p", "t", "out"),
      rerunStoppedSegmentationBatch("b", "u"),
      rerunSegmentationBatchItems("b", "u", ["i"]),
      retrySegmentationBatch("b", "u"),
      createSegmentationPreview("u", "k", spec({ source_preview_id: "p" })),
    ];
    answer();
    await Promise.allSettled(calls);
    expect(delays).toEqual(calls.map(() => FILE_CHECK_TIMEOUT_MS));
  });

  test("a new preview and a template save keep the write default", async () => {
    const delays = recordLimits();
    const answer = lateFetch({});
    const calls = [
      createSegmentationPreview("u", "k", spec()),
      saveSegmentationTemplate({
        profile_id: "u",
        dataset_id: "d",
        name: "t",
        cameras: [],
      } as unknown as Parameters<typeof saveSegmentationTemplate>[0]),
    ];
    answer();
    await Promise.allSettled(calls);
    expect(delays).toEqual([WRITE_TIMEOUT_MS, WRITE_TIMEOUT_MS]);
    expect(READ_TIMEOUT_MS).toBe(60_000);
  });

  test("an answer that comes late but inside the limit is used", async () => {
    recordLimits();
    const answer = lateFetch({ spec: spec(), result: { preview_id: "p" } });
    const opened = getSegmentationPreview("p", "u");
    // Two and a half minutes on: the timer never fired, the answer comes.
    answer();
    const value = await opened;
    expect(value.result.preview_id).toBe("p");
  });
});
