import { describe, expect, test } from "bun:test";
import {
  announceShareRetry,
  EMPTY_SEGMENTATION_LOCATION,
  initialSegmentationLocation,
  readSegmentationLocation,
  readStoredShareRetry,
  readStoredSegmentationLocation,
  segmentationBatchHref,
  SHARE_RETRY_EVENT,
  withSegmentationLocation,
  writeStoredShareRetry,
  writeStoredSegmentationLocation,
  type ShareRetryNotice,
  type StoredShareRetry,
} from "../segmentation-location";

const BATCH = "0b5c2f3e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";

describe("segmentation location", () => {
  test("reads the step, batch and camera from the address and drops malformed ones", () => {
    expect(
      readSegmentationLocation(
        `dataset=d&step=3&batch=${BATCH}&camera=observation.images.left`,
      ),
    ).toEqual({ step: 3, batch: BATCH, camera: "observation.images.left" });
    expect(readSegmentationLocation("step=4&batch=../x&camera=")).toEqual(
      EMPTY_SEGMENTATION_LOCATION,
    );
  });

  test("writes the place into the address and keeps the other parameters", () => {
    expect(
      withSegmentationLocation("/augment?dataset=d&job=j", {
        step: 2,
        batch: null,
        camera: "observation.images.front",
      }),
    ).toBe("/augment?dataset=d&job=j&step=2&camera=observation.images.front");
    expect(
      withSegmentationLocation(`/augment?step=3&batch=${BATCH}`, {
        step: null,
        batch: null,
        camera: null,
      }),
    ).toBe("/augment");
  });

  test("links a batch's review with or without its dataset", () => {
    expect(segmentationBatchHref(BATCH, "data-a")).toBe(
      `/augment?dataset=data-a&step=3&batch=${BATCH}`,
    );
    expect(segmentationBatchHref(BATCH)).toBe(`/augment?step=3&batch=${BATCH}`);
  });

  test("the tab keeps a place per user and dataset; the address wins field by field", () => {
    const stored = new Map<string, string>();
    const store = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    const place = { step: 3 as const, batch: BATCH, camera: "left" };
    writeStoredSegmentationLocation("p", "d", place, store);
    expect(readStoredSegmentationLocation("p", "d", store)).toEqual(place);
    expect(readStoredSegmentationLocation("p", "other", store)).toEqual(
      EMPTY_SEGMENTATION_LOCATION,
    );
    expect(
      initialSegmentationLocation(
        { step: 1, batch: null, camera: null },
        readStoredSegmentationLocation("p", "d", store),
      ),
    ).toEqual({ step: 1, batch: BATCH, camera: "left" });
    stored.set("datasetui.segmentation.location.v1:p:d", "{bad");
    expect(readStoredSegmentationLocation("p", "d", store)).toEqual(
      EMPTY_SEGMENTATION_LOCATION,
    );
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readStoredSegmentationLocation("p", "d", failing)).toEqual(
      EMPTY_SEGMENTATION_LOCATION,
    );
    expect(() =>
      writeStoredSegmentationLocation("p", "d", place, failing),
    ).not.toThrow();
  });
});

describe("an object share's leftovers", () => {
  const retry: StoredShareRetry = {
    object: {
      object_id: 2,
      name: "케이블",
      target: "protect",
      prompts: [
        {
          object_id: 2,
          frame_index: 0,
          target: "protect",
          text: "black cable",
          points: [],
          box: null,
        },
      ],
      corrections: [],
    },
    itemIds: ["i4", "i9"],
    failures: ["Episode 4: 원본 확인 실패"],
  };
  const memory = () => {
    const stored = new Map<string, string>();
    return {
      stored,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    };
  };

  test("are kept per user and batch until a share or 닫기 clears them", () => {
    const store = memory();
    writeStoredShareRetry("p", BATCH, retry, store);
    expect(readStoredShareRetry("p", BATCH, store)).toEqual(retry);
    expect(readStoredShareRetry("p", "other", store)).toBeNull();
    expect(readStoredShareRetry("q", BATCH, store)).toBeNull();
    writeStoredShareRetry("p", BATCH, null, store);
    expect(readStoredShareRetry("p", BATCH, store)).toBeNull();
    expect(store.stored.size).toBe(0);
  });

  test("damaged or empty entries and blocked storage read as nothing", () => {
    const store = memory();
    const key = `datasetui.segmentation.share-retry.v1:p:${BATCH}`;
    store.stored.set(key, JSON.stringify({ ...retry, itemIds: [] }));
    expect(readStoredShareRetry("p", BATCH, store)).toBeNull();
    store.stored.set(key, JSON.stringify({ ...retry, object: { name: 1 } }));
    expect(readStoredShareRetry("p", BATCH, store)).toBeNull();
    store.stored.set(key, "{");
    expect(readStoredShareRetry("p", BATCH, store)).toBeNull();
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readStoredShareRetry("p", BATCH, failing)).toBeNull();
    expect(() =>
      writeStoredShareRetry("p", BATCH, retry, failing),
    ).not.toThrow();
    expect(() =>
      writeStoredShareRetry("p", BATCH, null, failing),
    ).not.toThrow();
  });

  test("every open page hears of them, also one opened before a share stopped", () => {
    const originalWindow = globalThis.window;
    const page = new EventTarget();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: page,
    });
    try {
      const heard: ShareRetryNotice[] = [];
      page.addEventListener(SHARE_RETRY_EVENT, (event) =>
        heard.push((event as CustomEvent<ShareRetryNotice>).detail),
      );
      announceShareRetry({ profileId: "p", batchId: BATCH, retry });
      announceShareRetry({ profileId: "p", batchId: BATCH, retry: null });
      expect(heard).toEqual([
        { profileId: "p", batchId: BATCH, retry },
        { profileId: "p", batchId: BATCH, retry: null },
      ]);
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    // Without a page (server rendering), nothing to tell.
    expect(() =>
      announceShareRetry({ profileId: "p", batchId: BATCH, retry }),
    ).not.toThrow();
  });
});
