import type { LanguageAtom } from "../types/language.types";
import type { DatasetIdent } from "./annotationsClient";

const STORAGE_PREFIX = "lerobot-annotations:v3:";

export type AnnotationDraft = {
  atoms: LanguageAtom[];
  taskOverride: string | null;
};

export type StoredAnnotationDraft = AnnotationDraft & {
  savedSnapshot?: string;
};

export function serializeAnnotationDraft(draft: AnnotationDraft): string {
  return JSON.stringify(draft);
}

/** What a draft key names besides the episode, or null when it cannot. */
function annotationDraftScope(ident: DatasetIdent): string[] | null {
  if (ident.datasetId) {
    if (!ident.datasetFingerprint || !ident.profileId) return null;
    return [
      "workbench",
      ident.datasetId,
      ident.datasetFingerprint,
      ident.profileId,
    ];
  }

  const source = ident.localPath || ident.repoId;
  if (!source) return null;
  return [ident.localPath ? "local" : "hub", source, ident.revision || "main"];
}

export function annotationDraftStorageKey(
  ident: DatasetIdent,
  episodeId: number,
): string | null {
  const scope = annotationDraftScope(ident);
  return scope && `${STORAGE_PREFIX}${JSON.stringify([...scope, episodeId])}`;
}

/** True when a stored draft differs from what was last saved. */
export function isUnsavedStoredDraft(draft: StoredAnnotationDraft): boolean {
  // Without the saved state (older entries) it cannot be told: not flagged.
  return (
    draft.savedSnapshot !== undefined &&
    serializeAnnotationDraft({
      atoms: draft.atoms,
      taskOverride: draft.taskOverride,
    }) !== draft.savedSnapshot
  );
}

/**
 * Episodes of this dataset (and user) whose draft in this tab's storage was
 * edited and not saved, ascending.
 */
export function unsavedDraftEpisodes(
  storage: Pick<Storage, "length" | "key" | "getItem">,
  ident: DatasetIdent,
): number[] {
  const scope = annotationDraftScope(ident);
  if (!scope) return [];
  // The key is the scope array with the episode last: '…,"main",12]'.
  const prefix = `${STORAGE_PREFIX}${JSON.stringify(scope).slice(0, -1)},`;
  const episodes: number[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const match = /^(\d+)\]$/.exec(key.slice(prefix.length));
    const draft = match && parseStoredAnnotationDraft(storage.getItem(key));
    if (draft && isUnsavedStoredDraft(draft)) episodes.push(Number(match[1]));
  }
  return episodes.sort((a, b) => a - b);
}

/** Only hydrate if the editor still contains the value the request started from. */
export function mayApplyHydration(
  current: AnnotationDraft,
  hydrationStartedFrom: AnnotationDraft,
): boolean {
  return (
    serializeAnnotationDraft(current) ===
    serializeAnnotationDraft(hydrationStartedFrom)
  );
}

/** A completed save only cleans the exact content submitted by that save. */
export function isDirtyAfterSave(
  current: AnnotationDraft,
  submitted: AnnotationDraft,
): boolean {
  return (
    serializeAnnotationDraft(current) !== serializeAnnotationDraft(submitted)
  );
}

export function parseStoredAnnotationDraft(
  raw: string | null,
): StoredAnnotationDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LanguageAtom[] | StoredAnnotationDraft;
    if (Array.isArray(parsed)) {
      return { atoms: parsed, taskOverride: null };
    }
    if (!parsed || !Array.isArray(parsed.atoms)) return null;
    return {
      atoms: parsed.atoms,
      taskOverride: parsed.taskOverride ?? null,
      savedSnapshot:
        typeof parsed.savedSnapshot === "string"
          ? parsed.savedSnapshot
          : undefined,
    };
  } catch {
    return null;
  }
}
