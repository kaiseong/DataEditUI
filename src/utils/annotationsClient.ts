/**
 * Where the Annotations tab keeps its atoms.
 *
 * In the workbench (a registered dataset opened by a profile) they are saved per
 * episode as that profile's draft through the workbench API. Anywhere else the
 * tab has no server to write to and edits stay in the browser tab
 * (sessionStorage, see annotations-context).
 */

import type { LanguageAtom } from "../types/language.types";
import {
  getDataset,
  getEpisodeAnnotations,
  replaceEpisodeAnnotations,
  type EpisodeAnnotations,
} from "../lib/workbench-api";

export interface DatasetIdent {
  repoId?: string | null;
  localPath?: string | null;
  revision?: string | null;
  datasetId?: string | null;
  datasetFingerprint?: string | null;
  profileId?: string | null;
}

export async function resolveDatasetFingerprint(
  ident: DatasetIdent,
): Promise<DatasetIdent> {
  if (!ident.datasetId) return ident;
  const dataset = await getDataset(ident.datasetId);
  return { ...ident, datasetFingerprint: dataset.fingerprint };
}

function isWorkbenchIdent(
  ident: DatasetIdent,
): ident is DatasetIdent & { datasetId: string; profileId: string } {
  return !!ident.datasetId && !!ident.profileId;
}

export function isAnnotationPersistenceEnabled(ident: DatasetIdent): boolean {
  return isWorkbenchIdent(ident);
}

export async function fetchEpisodeAnnotationState(
  episodeId: number,
  ident: DatasetIdent,
): Promise<EpisodeAnnotations | null> {
  if (!isWorkbenchIdent(ident)) return null;
  return getEpisodeAnnotations(ident.datasetId, ident.profileId, episodeId);
}

export async function saveEpisodeAtoms(
  episodeId: number,
  ident: DatasetIdent,
  atoms: LanguageAtom[],
  expectedRevision = 0,
  taskOverride: string | null = null,
): Promise<{ state?: EpisodeAnnotations }> {
  if (!isWorkbenchIdent(ident)) return {};
  const state = await replaceEpisodeAnnotations(
    ident.datasetId,
    ident.profileId,
    episodeId,
    expectedRevision,
    taskOverride,
    atoms,
  );
  return { state };
}
