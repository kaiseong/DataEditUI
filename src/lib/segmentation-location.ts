import { datasetWorkflowHref } from "./dataset-navigation";
import type { ConfirmedSegmentationObject } from "./segmentation-api";

/**
 * Where the segmentation workflow was: its step, the open batch and the step 1
 * camera tab. Kept in the address (shareable, survives a reload) and per tab
 * for each user and dataset (the rail's dataset links drop extra parameters).
 * The tab also keeps what an object share left undone on a batch.
 */
export type SegmentationLocation = {
  step: 1 | 2 | 3 | null;
  batch: string | null;
  camera: string | null;
};

export const EMPTY_SEGMENTATION_LOCATION: SegmentationLocation = {
  step: null,
  batch: null,
  camera: null,
};

const BATCH_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function step(value: unknown): SegmentationLocation["step"] {
  const number = Number(value);
  return number === 1 || number === 2 || number === 3 ? number : null;
}

function batchId(value: unknown): string | null {
  return typeof value === "string" && BATCH_ID.test(value) ? value : null;
}

function camera(value: unknown): string | null {
  return typeof value === "string" && value && value.length <= 200
    ? value
    : null;
}

/** The place written in an address query; anything malformed is left out. */
export function readSegmentationLocation(
  search: string | URLSearchParams,
): SegmentationLocation {
  const query =
    typeof search === "string" ? new URLSearchParams(search) : search;
  return {
    step: step(query.get("step")),
    batch: batchId(query.get("batch")),
    camera: camera(query.get("camera")),
  };
}

/** `path` with the place written in; its other query parameters stay. */
export function withSegmentationLocation(
  path: string,
  location: SegmentationLocation,
): string {
  const [pathname, search = ""] = path.split("?");
  const query = new URLSearchParams(search);
  const values: Array<[string, string | null]> = [
    ["step", location.step === null ? null : String(location.step)],
    ["batch", location.batch],
    ["camera", location.camera],
  ];
  for (const [key, value] of values) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  const text = query.toString();
  return text ? `${pathname}?${text}` : pathname;
}

/**
 * The review (step 3) of a batch. Without the dataset, the augment page reads
 * it from the batch.
 */
export function segmentationBatchHref(
  batch: string,
  datasetId?: string | null,
): string {
  return withSegmentationLocation(
    datasetId ? datasetWorkflowHref("/augment", datasetId) : "/augment",
    { step: 3, batch, camera: null },
  );
}

type SessionStore = Pick<Storage, "getItem" | "setItem">;

function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function storageKey(profileId: string, datasetId: string): string {
  return `datasetui.segmentation.location.v1:${profileId}:${datasetId}`;
}

/** The place this tab last had for the user and dataset (empty when unknown). */
export function readStoredSegmentationLocation(
  profileId: string,
  datasetId: string,
  store: SessionStore | null = sessionStore(),
): SegmentationLocation {
  try {
    const value: unknown = JSON.parse(
      store?.getItem(storageKey(profileId, datasetId)) ?? "null",
    );
    if (!value || typeof value !== "object") return EMPTY_SEGMENTATION_LOCATION;
    const stored = value as Record<string, unknown>;
    return {
      step: step(stored.step),
      batch: batchId(stored.batch),
      camera: camera(stored.camera),
    };
  } catch {
    return EMPTY_SEGMENTATION_LOCATION;
  }
}

export function writeStoredSegmentationLocation(
  profileId: string,
  datasetId: string,
  location: SegmentationLocation,
  store: SessionStore | null = sessionStore(),
): void {
  try {
    store?.setItem(storageKey(profileId, datasetId), JSON.stringify(location));
  } catch {
    /* Storage can be full or disabled; the address still keeps the place. */
  }
}

/** The address first, then this tab's memory, field by field. */
export function initialSegmentationLocation(
  address: SegmentationLocation,
  stored: SegmentationLocation,
): SegmentationLocation {
  return {
    step: address.step ?? stored.step,
    batch: address.batch ?? stored.batch,
    camera: address.camera ?? stored.camera,
  };
}

/**
 * The episodes of a batch an object share failed on or did not reach
 * ("멈추기", or the page was left), with the object, for "남은 영상에 다시
 * 반영". Kept here, not only on screen: the page that ran the share may be
 * gone by the time it stops.
 */
export type StoredShareRetry = {
  object: ConfirmedSegmentationObject;
  itemIds: string[];
  failures: string[];
};

function shareRetryKey(profileId: string, batchId: string): string {
  return `datasetui.segmentation.share-retry.v1:${profileId}:${batchId}`;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** What a share left undone on the batch in this tab (null when nothing is). */
export function readStoredShareRetry(
  profileId: string,
  batchId: string,
  store: Pick<Storage, "getItem"> | null = sessionStore(),
): StoredShareRetry | null {
  try {
    const value = JSON.parse(
      store?.getItem(shareRetryKey(profileId, batchId)) ?? "null",
    ) as Partial<StoredShareRetry> | null;
    const object = value?.object;
    if (
      !value ||
      !object ||
      typeof object.name !== "string" ||
      !Number.isInteger(object.object_id) ||
      !Array.isArray(object.prompts) ||
      !Array.isArray(object.corrections) ||
      !isStrings(value.itemIds) ||
      value.itemIds.length === 0 ||
      !isStrings(value.failures)
    )
      return null;
    return { object, itemIds: value.itemIds, failures: value.failures };
  } catch {
    return null;
  }
}

/** Tells every open workflow page that a batch's share leftovers changed. */
export const SHARE_RETRY_EVENT = "datasetui:share-retry-changed";

export type ShareRetryNotice = {
  profileId: string;
  batchId: string;
  retry: StoredShareRetry | null;
};

/**
 * A page showing the batch takes the leftovers up, also one opened again
 * before the share of a page left mid-way had stopped.
 */
export function announceShareRetry(notice: ShareRetryNotice): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent<ShareRetryNotice>(SHARE_RETRY_EVENT, { detail: notice }),
    );
}

/** Keep (or with null, forget) what a share left undone on the batch. */
export function writeStoredShareRetry(
  profileId: string,
  batchId: string,
  retry: StoredShareRetry | null,
  store: Pick<Storage, "setItem" | "removeItem"> | null = sessionStore(),
): void {
  try {
    const key = shareRetryKey(profileId, batchId);
    if (retry) store?.setItem(key, JSON.stringify(retry));
    else store?.removeItem(key);
  } catch {
    /* Storage can be full or disabled; the screen still shows the retry. */
  }
}
