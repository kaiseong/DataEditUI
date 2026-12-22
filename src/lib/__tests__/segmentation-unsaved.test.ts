import { describe, expect, test } from "bun:test";
import {
  STORED_EDIT_MAX_AGE_MS,
  clearStoredObjectEdit,
  clearStoredPreview,
  keepTemplateBase,
  readStoredObjectEdits,
  readStoredPreview,
  sweepStoredSegmentationWork,
  templateCamerasSignature,
  templateStanding,
  writeStoredObjectEdit,
  writeStoredPreview,
  writeTemplateBase,
  type StoredObjectEdit,
} from "../segmentation-unsaved";

function memoryStore() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const scope = {
  profile_id: "p",
  dataset_id: "d",
  episode_index: 3,
  video_key: "observation.images.front",
};
const now = Date.parse("2026-11-14T09:00:00Z");
const edit = (objectId: number, savedAt = "2026-11-14T08:59:00Z") =>
  ({
    object_id: objectId,
    name: `객체 ${objectId}`,
    target: "protect",
    prompts: [
      {
        object_id: objectId,
        frame_index: 5,
        target: "protect",
        text: "",
        points: [{ x: 0.2, y: 0.3, label: 1 }],
        box: null,
      },
    ],
    corrections: [],
    base_revision: 2,
    saved_at: savedAt,
  }) satisfies StoredObjectEdit;

describe("unsaved object edits in the browser", () => {
  test("keeps one edit per object of the episode camera", () => {
    const store = memoryStore();
    writeStoredObjectEdit(scope, edit(1), store, now);
    writeStoredObjectEdit(scope, edit(2, "2026-11-14T08:59:30Z"), store, now);
    writeStoredObjectEdit(scope, { ...edit(1), name: "플러그" }, store, now);
    const kept = readStoredObjectEdits(scope, store, now);
    expect(kept.map((item) => [item.object_id, item.name])).toEqual([
      [2, "객체 2"],
      [1, "플러그"],
    ]);
    // Another episode or camera has its own.
    expect(
      readStoredObjectEdits({ ...scope, episode_index: 4 }, store, now),
    ).toEqual([]);
  });

  test("forgetting an object leaves the others; the last one removes the key", () => {
    const store = memoryStore();
    writeStoredObjectEdit(scope, edit(1), store, now);
    writeStoredObjectEdit(scope, edit(2), store, now);
    clearStoredObjectEdit(scope, 1, store, now);
    expect(
      readStoredObjectEdits(scope, store, now).map((item) => item.object_id),
    ).toEqual([2]);
    clearStoredObjectEdit(scope, 2, store, now);
    expect(store.values.size).toBe(0);
  });

  test("ignores old, malformed or unreadable entries", () => {
    const store = memoryStore();
    const old = new Date(now - STORED_EDIT_MAX_AGE_MS - 1000).toISOString();
    writeStoredObjectEdit(scope, edit(1, old), store, now);
    writeStoredObjectEdit(
      scope,
      { ...edit(2), object_id: 99 } as StoredObjectEdit,
      store,
      now,
    );
    expect(readStoredObjectEdits(scope, store, now)).toEqual([]);
    const broken = {
      getItem: () => "{not json",
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(readStoredObjectEdits(scope, broken, now)).toEqual([]);
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => undefined,
    };
    expect(readStoredObjectEdits(scope, failing, now)).toEqual([]);
    expect(() =>
      writeStoredObjectEdit(scope, edit(1), failing, now),
    ).not.toThrow();
    expect(readStoredObjectEdits(scope, null, now)).toEqual([]);
  });

  test("writing or forgetting one edit drops the episode camera's expired ones", () => {
    const store = memoryStore();
    const key = "datasetui.segmentation.edit.v1:p:d:3:observation.images.front";
    const kept = () =>
      (JSON.parse(store.values.get(key) ?? "[]") as StoredObjectEdit[]).map(
        (item) => item.object_id,
      );
    const old = new Date(now - STORED_EDIT_MAX_AGE_MS - 1000).toISOString();
    store.values.set(key, JSON.stringify([edit(1, old)]));
    writeStoredObjectEdit(scope, edit(2), store, now);
    expect(kept()).toEqual([2]);
    // Fresh ones stay when another object is written or forgotten.
    writeStoredObjectEdit(scope, edit(3), store, now);
    store.values.set(
      key,
      JSON.stringify([edit(2), edit(3), edit(4, old), null]),
    );
    clearStoredObjectEdit(scope, 2, store, now);
    expect(kept()).toEqual([3]);
  });
});

describe("sweeping what nothing reads", () => {
  function sweepable(values: Map<string, string>) {
    return {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
    };
  }

  test("removes episode cameras with nothing fresh, keeps the rest", () => {
    const store = memoryStore();
    const old = new Date(now - STORED_EDIT_MAX_AGE_MS - 1000).toISOString();
    const previewId = "0f5c2a8e-1d2b-4c3d-8e9f-0a1b2c3d4e5f";
    const left = { ...scope, episode_index: 1 };
    const mixed = { ...scope, episode_index: 2 };
    writeStoredObjectEdit(left, edit(1, old), store, Date.parse(old));
    writeStoredObjectEdit(mixed, edit(1, old), store, Date.parse(old));
    writeStoredObjectEdit(mixed, edit(2), store, Date.parse(old));
    writeStoredObjectEdit(scope, edit(1), store, now);
    writeStoredPreview(
      left,
      { preview_id: previewId, approved: true },
      store,
      new Date(old),
    );
    writeStoredPreview(
      scope,
      { preview_id: previewId, approved: false },
      store,
      new Date(now),
    );
    store.values.set(
      "datasetui.segmentation.edit.v1:p:d:9:observation.images.front",
      "{not json",
    );
    keepTemplateBase("p", "t", "signature", store);
    store.values.set("datasetui.theme", "dark");
    const kept = [...store.values.keys()].filter(
      (key) =>
        !key.includes(":p:d:1:") &&
        !key.startsWith("datasetui.segmentation.edit.v1:p:d:9:"),
    );

    expect(sweepStoredSegmentationWork(sweepable(store.values), now)).toBe(3);
    expect([...store.values.keys()].sort()).toEqual(kept.sort());
    // What stays can still be read.
    expect(
      readStoredObjectEdits(mixed, store, now).map((item) => item.object_id),
    ).toEqual([2]);
    expect(readStoredPreview(scope, store, now)?.preview_id).toBe(previewId);
    expect(sweepStoredSegmentationWork(sweepable(store.values), now)).toBe(0);
  });

  test("does nothing without storage", () => {
    expect(sweepStoredSegmentationWork(null, now)).toBe(0);
    const failing = {
      get length(): number {
        throw new Error("blocked");
      },
      key: () => null,
      getItem: () => null,
      removeItem: () => undefined,
    };
    expect(sweepStoredSegmentationWork(failing, now)).toBe(0);
  });
});

describe("last shown result", () => {
  test("remembers the preview and its approval, never a token", () => {
    const store = memoryStore();
    const previewId = "0f5c2a8e-1d2b-4c3d-8e9f-0a1b2c3d4e5f";
    writeStoredPreview(
      scope,
      { preview_id: previewId, approved: true },
      store,
      new Date(now),
    );
    expect(readStoredPreview(scope, store, now)).toEqual({
      preview_id: previewId,
      approved: true,
      saved_at: new Date(now).toISOString(),
    });
    expect([...store.values.values()].join()).not.toContain("token");
    expect(
      readStoredPreview(scope, store, now + STORED_EDIT_MAX_AGE_MS + 1),
    ).toBeNull();
    clearStoredPreview(scope, store);
    expect(readStoredPreview(scope, store, now)).toBeNull();
  });

  test("refuses a stored id that is not a preview id", () => {
    const store = memoryStore();
    writeStoredPreview(
      scope,
      { preview_id: "../../etc", approved: false },
      store,
      new Date(now),
    );
    expect(readStoredPreview(scope, store, now)).toBeNull();
  });
});

describe("the template version step 1 took", () => {
  const cameras = [
    {
      video_key: "observation.images.front",
      prompts: [{ object_id: 1, text: "cable", frame_index: 0 }],
    },
  ];
  // A step 3 share saved the template with the corrected object.
  const shared = [
    {
      ...cameras[0],
      prompts: [{ object_id: 1, text: "black cable", frame_index: 0 }],
    },
  ];

  test("signs equal cameras alike and changed cameras apart", () => {
    const signature = templateCamerasSignature(cameras);
    expect(templateCamerasSignature(structuredClone(cameras))).toBe(signature);
    expect(templateCamerasSignature(shared)).not.toBe(signature);
    expect(templateCamerasSignature([])).not.toBe(signature);
  });

  test("a share after step 1 took the template is not an unsaved step 1 change", () => {
    const base = templateCamerasSignature(cameras);
    const now = templateCamerasSignature(shared);
    // Step 1 still shows the template it took.
    expect(templateStanding(true, base, base)).toBe("same");
    expect(templateStanding(false, base, base)).toBe("unsaved");
    expect(templateStanding(null, base, base)).toBe("unknown");
    // The template moved on: step 1 lacks that change, whatever it holds.
    expect(templateStanding(false, base, now)).toBe("updated");
    expect(templateStanding(null, base, now)).toBe("updated");
    // Step 1 that already shows it would save the template unchanged.
    expect(templateStanding(true, base, now)).toBe("same");
    // No version known (a new template): only the compare speaks.
    expect(templateStanding(false, null, now)).toBe("unsaved");
  });

  test("the version taken survives a reload until step 1 saves again", () => {
    const store = memoryStore();
    const before = templateCamerasSignature(cameras);
    const after = templateCamerasSignature(shared);
    // Opened (or shared from) first: that version is kept.
    expect(keepTemplateBase("p", "t", before, store)).toBe(before);
    // Opened again after the share: still the version step 1 took.
    expect(keepTemplateBase("p", "t", after, store)).toBe(before);
    // Each user and template has its own.
    expect(keepTemplateBase("p", "other", after, store)).toBe(after);
    expect(keepTemplateBase("q", "t", after, store)).toBe(after);
    // Saving step 1 makes the saved version the one taken.
    writeTemplateBase("p", "t", after, store);
    expect(keepTemplateBase("p", "t", before, store)).toBe(after);
    // Without storage, the version of this visit.
    const failing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => undefined,
    };
    expect(keepTemplateBase("p", "t", after, failing)).toBe(after);
    expect(() => writeTemplateBase("p", "t", after, failing)).not.toThrow();
    expect(keepTemplateBase("p", "t", after, null)).toBe(after);
  });
});
