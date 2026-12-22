import { describe, expect, test } from "bun:test";
import type { LanguageAtom } from "../../types/language.types";
import {
  annotationDraftStorageKey,
  isDirtyAfterSave,
  unsavedDraftEpisodes,
  mayApplyHydration,
  parseStoredAnnotationDraft,
  serializeAnnotationDraft,
  type AnnotationDraft,
} from "../annotationDraftLifecycle";

const atom = (content: string): LanguageAtom => ({
  role: "user",
  style: "subtask",
  timestamp: 0,
  content,
  camera: null,
  tool_calls: null,
});

const draft = (content: string): AnnotationDraft => ({
  atoms: [atom(content)],
  taskOverride: null,
});

describe("annotation draft lifecycle", () => {
  test("workbench keys isolate dataset generation and browser-wide profile", () => {
    const first = annotationDraftStorageKey(
      {
        datasetId: "dataset-1",
        datasetFingerprint: "sha-a",
        profileId: "profile-a",
      },
      4,
    );
    const changedDataset = annotationDraftStorageKey(
      {
        datasetId: "dataset-1",
        datasetFingerprint: "sha-b",
        profileId: "profile-a",
      },
      4,
    );
    const changedProfile = annotationDraftStorageKey(
      {
        datasetId: "dataset-1",
        datasetFingerprint: "sha-a",
        profileId: "profile-b",
      },
      4,
    );

    expect(first).not.toBe(changedDataset);
    expect(first).not.toBe(changedProfile);
    expect(
      annotationDraftStorageKey(
        { datasetId: "dataset-1", profileId: "profile-a" },
        4,
      ),
    ).toBeNull();
  });

  test("legacy keys isolate revision and source kind", () => {
    const main = annotationDraftStorageKey(
      { repoId: "org/data", revision: "main" },
      2,
    );
    const branch = annotationDraftStorageKey(
      { repoId: "org/data", revision: "experiment" },
      2,
    );
    const local = annotationDraftStorageKey(
      { localPath: "org/data", revision: "main" },
      2,
    );
    expect(main).not.toBe(branch);
    expect(main).not.toBe(local);
  });

  test("delayed hydration cannot replace edits made after the request began", () => {
    const started = draft("parquet seed");
    expect(mayApplyHydration(started, started)).toBe(true);
    expect(mayApplyHydration(draft("typed locally"), started)).toBe(false);
  });

  test("save completion remains dirty when current content differs from submitted", () => {
    const submitted = draft("submitted");
    expect(isDirtyAfterSave(submitted, submitted)).toBe(false);
    expect(isDirtyAfterSave(draft("edited while saving"), submitted)).toBe(
      true,
    );
  });

  test("stored drafts retain their saved baseline and parse legacy arrays", () => {
    const current = draft("draft");
    const savedSnapshot = serializeAnnotationDraft(draft("remote"));
    expect(
      parseStoredAnnotationDraft(JSON.stringify({ ...current, savedSnapshot })),
    ).toEqual({ ...current, savedSnapshot });
    expect(parseStoredAnnotationDraft(JSON.stringify(current.atoms))).toEqual({
      atoms: current.atoms,
      taskOverride: null,
    });
  });

  test("draft keys stay exactly as earlier versions wrote them", () => {
    expect(
      annotationDraftStorageKey(
        { datasetId: "d", datasetFingerprint: "f", profileId: "p" },
        7,
      ),
    ).toBe('lerobot-annotations:v3:["workbench","d","f","p",7]');
    expect(annotationDraftStorageKey({ repoId: "org/data" }, 2)).toBe(
      'lerobot-annotations:v3:["hub","org/data","main",2]',
    );
    expect(
      annotationDraftStorageKey({ localPath: "/x", revision: "r" }, 0),
    ).toBe('lerobot-annotations:v3:["local","/x","r",0]');
  });

  test("the episode list marks only this dataset's edited, unsaved drafts", () => {
    const ident = { datasetId: "d", datasetFingerprint: "f", profileId: "p" };
    const saved = serializeAnnotationDraft(draft("saved"));
    const entries = new Map<string, string>();
    const put = (key: string | null, value: unknown) =>
      entries.set(key as string, JSON.stringify(value));
    put(annotationDraftStorageKey(ident, 12), {
      ...draft("edited"),
      savedSnapshot: saved,
    });
    put(annotationDraftStorageKey(ident, 3), {
      ...draft("edited"),
      savedSnapshot: saved,
    });
    // Saved as it is: not a draft to warn about.
    put(annotationDraftStorageKey(ident, 4), {
      ...draft("saved"),
      savedSnapshot: saved,
    });
    // Older entry without the saved state: cannot tell, not marked.
    put(annotationDraftStorageKey(ident, 5), draft("old").atoms);
    // Another user, another revision, another dataset sharing the prefix.
    put(annotationDraftStorageKey({ ...ident, profileId: "q" }, 6), {
      ...draft("edited"),
      savedSnapshot: saved,
    });
    put(annotationDraftStorageKey({ ...ident, datasetFingerprint: "g" }, 7), {
      ...draft("edited"),
      savedSnapshot: saved,
    });
    put(annotationDraftStorageKey({ ...ident, datasetId: "d2" }, 8), {
      ...draft("edited"),
      savedSnapshot: saved,
    });
    entries.set(`${annotationDraftStorageKey(ident, 9)}x`, "{}");
    entries.set("other", "value");
    const keys = [...entries.keys()];
    const storage = {
      length: keys.length,
      key: (index: number) => keys[index] ?? null,
      getItem: (key: string) => entries.get(key) ?? null,
    };
    expect(unsavedDraftEpisodes(storage, ident)).toEqual([3, 12]);
    expect(
      unsavedDraftEpisodes(storage, { datasetId: "d", profileId: "p" }),
    ).toEqual([]);
  });
});
