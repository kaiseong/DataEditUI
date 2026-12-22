import type {
  SegmentationCorrection,
  SegmentationPrompt,
  SegmentationTarget,
  SegmentationWorkspaceScope,
} from "./segmentation-api";

/**
 * Work this browser keeps for the segmentation editor until the server has it:
 * the unsaved edit of an object (so a crash, a reload or leaving the page does
 * not lose it) and which episode result was shown last, and whether it was
 * approved (so a reload can show it again after asking the server). Nothing
 * here is sent anywhere; the server's data is never changed from it without
 * the user choosing to resume and save. No approval token is kept. Step 1
 * also keeps which version of each template it took, to tell its own unsaved
 * changes from a template changed elsewhere (see templateStanding).
 */

/** An object's unsaved edit on one episode camera. */
export type StoredObjectEdit = {
  object_id: number;
  name: string;
  target: SegmentationTarget;
  prompts: SegmentationPrompt[];
  corrections: SegmentationCorrection[];
  /** The workspace revision the edit started from. */
  base_revision: number;
  saved_at: string;
};

/** The last applied result of one episode camera and whether it was approved. */
export type StoredPreview = {
  preview_id: string;
  approved: boolean;
  saved_at: string;
};

/**
 * Entries older than this are no longer read; they are dropped when their
 * episode camera is written again, and swept (see sweepStoredSegmentationWork).
 */
export const STORED_EDIT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function localStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function keyPrefix(kind: "edit" | "preview") {
  return `datasetui.segmentation.${kind}.v1:`;
}

function scopeKey(kind: "edit" | "preview", scope: SegmentationWorkspaceScope) {
  return `${keyPrefix(kind)}${scope.profile_id}:${scope.dataset_id}:${scope.episode_index}:${scope.video_key}`;
}

function fresh(savedAt: unknown, now: number): boolean {
  const time = typeof savedAt === "string" ? Date.parse(savedAt) : NaN;
  return Number.isFinite(time) && now - time < STORED_EDIT_MAX_AGE_MS;
}

function isStoredEdit(value: unknown, now: number): value is StoredObjectEdit {
  const item = value as Partial<StoredObjectEdit> | null;
  return (
    !!item &&
    typeof item === "object" &&
    Number.isInteger(item.object_id) &&
    (item.object_id ?? 0) >= 1 &&
    (item.object_id ?? 0) <= 32 &&
    typeof item.name === "string" &&
    (item.target === "protect" || item.target === "replace") &&
    Array.isArray(item.prompts) &&
    Array.isArray(item.corrections) &&
    Number.isInteger(item.base_revision) &&
    fresh(item.saved_at, now)
  );
}

function readEdits(
  scope: SegmentationWorkspaceScope,
  store: Store | null,
): StoredObjectEdit[] {
  try {
    const value: unknown = JSON.parse(
      store?.getItem(scopeKey("edit", scope)) ?? "[]",
    );
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function writeEdits(
  scope: SegmentationWorkspaceScope,
  edits: StoredObjectEdit[],
  store: Store | null,
) {
  try {
    if (edits.length)
      store?.setItem(scopeKey("edit", scope), JSON.stringify(edits));
    else store?.removeItem(scopeKey("edit", scope));
  } catch {
    /* Storage can be full or disabled: the editor still works without it. */
  }
}

/** Unsaved object edits kept for this episode camera (newest first). */
export function readStoredObjectEdits(
  scope: SegmentationWorkspaceScope,
  store: Store | null = localStore(),
  now = Date.now(),
): StoredObjectEdit[] {
  return readEdits(scope, store)
    .filter((item) => isStoredEdit(item, now))
    .sort((a, b) => b.saved_at.localeCompare(a.saved_at));
}

/**
 * Keep (or replace) the unsaved edit of `edit.object_id`. The other objects'
 * edits stay unless they are too old to be read (or unreadable).
 */
export function writeStoredObjectEdit(
  scope: SegmentationWorkspaceScope,
  edit: StoredObjectEdit,
  store: Store | null = localStore(),
  now = Date.now(),
): void {
  writeEdits(
    scope,
    [
      ...readEdits(scope, store).filter(
        (item) => isStoredEdit(item, now) && item.object_id !== edit.object_id,
      ),
      edit,
    ],
    store,
  );
}

/**
 * Forget the unsaved edit of one object (saved, or discarded by the user),
 * and any too old to be read.
 */
export function clearStoredObjectEdit(
  scope: SegmentationWorkspaceScope,
  objectId: number,
  store: Store | null = localStore(),
  now = Date.now(),
): void {
  const edits = readEdits(scope, store);
  const kept = edits.filter(
    (item) => isStoredEdit(item, now) && item.object_id !== objectId,
  );
  if (kept.length !== edits.length) writeEdits(scope, kept, store);
}

/** A kept last result as stored, or null when unreadable or too old. */
function previewFrom(raw: string | null, now: number): StoredPreview | null {
  try {
    const value = JSON.parse(raw ?? "null") as Partial<StoredPreview> | null;
    if (
      !value ||
      typeof value.preview_id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(value.preview_id) ||
      !fresh(value.saved_at, now)
    )
      return null;
    return {
      preview_id: value.preview_id,
      approved: value.approved === true,
      saved_at: value.saved_at as string,
    };
  } catch {
    return null;
  }
}

export function readStoredPreview(
  scope: SegmentationWorkspaceScope,
  store: Store | null = localStore(),
  now = Date.now(),
): StoredPreview | null {
  try {
    return previewFrom(store?.getItem(scopeKey("preview", scope)) ?? null, now);
  } catch {
    return null;
  }
}

/**
 * Remove the kept edits and last results of every episode camera that holds
 * nothing readable any more (all older than STORED_EDIT_MAX_AGE_MS, or
 * unreadable), so episodes left long ago do not pile up in this browser. An
 * episode camera with anything still fresh is left as it is. Returns how many
 * were removed.
 */
export function sweepStoredSegmentationWork(
  store: Pick<
    Storage,
    "length" | "key" | "getItem" | "removeItem"
  > | null = localStore(),
  now = Date.now(),
): number {
  const expired: string[] = [];
  try {
    for (let index = 0; index < (store?.length ?? 0); index += 1) {
      const key = store?.key(index);
      if (!key) continue;
      if (key.startsWith(keyPrefix("edit"))) {
        let value: unknown = null;
        try {
          value = JSON.parse(store?.getItem(key) ?? "null");
        } catch {
          /* Unreadable: never read either. */
        }
        if (
          !Array.isArray(value) ||
          !value.some((item) => isStoredEdit(item, now))
        )
          expired.push(key);
      } else if (
        key.startsWith(keyPrefix("preview")) &&
        !previewFrom(store?.getItem(key) ?? null, now)
      )
        expired.push(key);
    }
    for (const key of expired) store?.removeItem(key);
  } catch {
    /* Storage can be disabled: nothing kept, nothing to sweep. */
  }
  return expired.length;
}

export function writeStoredPreview(
  scope: SegmentationWorkspaceScope,
  preview: Omit<StoredPreview, "saved_at">,
  store: Store | null = localStore(),
  now = new Date(),
): void {
  try {
    store?.setItem(
      scopeKey("preview", scope),
      JSON.stringify({ ...preview, saved_at: now.toISOString() }),
    );
  } catch {
    /* Without storage a reload simply does not show the last result. */
  }
}

export function clearStoredPreview(
  scope: SegmentationWorkspaceScope,
  store: Store | null = localStore(),
): void {
  try {
    store?.removeItem(scopeKey("preview", scope));
  } catch {
    /* Nothing kept, nothing to forget. */
  }
}

/**
 * A short text standing for a template's cameras (as the server returns
 * them): equal cameras, equal text. A 53-bit hash (cyrb53), not a security
 * check: it only tells whether the cameras changed.
 */
export function templateCamerasSignature(cameras: unknown): string {
  const text = JSON.stringify(cameras) ?? "";
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${text.length}:${hash.toString(36)}`;
}

function templateBaseKey(profileId: string, templateId: string) {
  return `datasetui.segmentation.template-base.v1:${profileId}:${templateId}`;
}

/**
 * The template version step 1 of this browser took (its cameras' signature):
 * the one kept from an earlier open, save or share, else `signature`, which
 * is kept from now on. Without storage, `signature` itself.
 */
export function keepTemplateBase(
  profileId: string,
  templateId: string,
  signature: string,
  store: Store | null = localStore(),
): string {
  try {
    const key = templateBaseKey(profileId, templateId);
    const kept = store?.getItem(key);
    if (kept) return kept;
    store?.setItem(key, signature);
  } catch {
    /* Storage can be full or disabled: the page still knows this visit's. */
  }
  return signature;
}

/** Step 1 saved the template: what it saved is the version it took. */
export function writeTemplateBase(
  profileId: string,
  templateId: string,
  signature: string,
  store: Store | null = localStore(),
): void {
  try {
    store?.setItem(templateBaseKey(profileId, templateId), signature);
  } catch {
    /* Storage can be full or disabled: the page still knows this visit's. */
  }
}

/**
 * How step 1 stands against the template it has open. `matches` is the
 * server's compare of step 1 with the saved template (null while unknown);
 * `base` and `current` sign the template's cameras when step 1 took it and
 * now.
 * - "same": saving step 1 would leave the template as it is.
 * - "unsaved": step 1 changed; the template is still the one step 1 took.
 * - "updated": the template was saved since by something else (a step 3
 *   "공통 설정에도 반영"), which step 1 may not show (its editors show the
 *   episode's own saved work): saving step 1 could undo that change, and the
 *   difference is not called an unsaved change of step 1.
 * - "unknown": no answer yet.
 */
export type TemplateStanding = "same" | "unsaved" | "updated" | "unknown";

export function templateStanding(
  matches: boolean | null,
  base: string | null | undefined,
  current: string | null | undefined,
): TemplateStanding {
  if (matches === true) return "same";
  if (base && current && base !== current) return "updated";
  return matches === false ? "unsaved" : "unknown";
}
