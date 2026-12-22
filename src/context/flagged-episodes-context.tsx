"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  getEpisodeFlags,
  updateEpisodeFlags,
  WorkbenchApiError,
  type EpisodeFlagChange,
  type EpisodeFlags,
} from "@/lib/workbench-api";

const SESSION_STORAGE_PREFIX = "flagged-episodes";
// The server takes at most this many changes in one request (EpisodeFlagPatch).
const MAX_FLAG_CHANGES_PER_REQUEST = 500;

/** Changes in request-sized parts, in order. */
export function flagChangeBatches(
  changes: EpisodeFlagChange[],
  size = MAX_FLAG_CHANGES_PER_REQUEST,
): EpisodeFlagChange[][] {
  const batches: EpisodeFlagChange[][] = [];
  for (let start = 0; start < changes.length; start += size) {
    batches.push(changes.slice(start, start + size));
  }
  return batches;
}

export type FlagSendResult<T> =
  | { failed: false; last: T | null; saved: number }
  | { failed: true; error: unknown; saved: number };

/**
 * Sends one change in request-sized parts, in order, and stops at the first
 * part that fails: the server then holds exactly the first `saved` changes,
 * and the rest are not sent.
 */
export async function sendFlagChanges<T>(
  changes: EpisodeFlagChange[],
  send: (batch: EpisodeFlagChange[]) => Promise<T>,
  size = MAX_FLAG_CHANGES_PER_REQUEST,
): Promise<FlagSendResult<T>> {
  let last: T | null = null;
  let saved = 0;
  for (const batch of flagChangeBatches(changes, size)) {
    try {
      last = await send(batch);
    } catch (error) {
      return { failed: true, error, saved };
    }
    saved += batch.length;
  }
  return { failed: false, last, saved };
}

/** Why a change was not (fully) saved; a change sent in parts says how much was. */
export function flagSaveErrorText(
  message: string,
  saved: number,
  total: number,
): string {
  if (saved <= 0)
    return `검토 표시를 저장하지 못해 누르기 전으로 되돌렸습니다 · ${message}`;
  return `${message} · 변경 ${total}개 중 앞의 ${saved}개만 저장되었고 나머지는 저장하지 않았습니다. 화면은 서버에 저장된 검토 표시로 다시 불러왔습니다.`;
}

type FlaggedEpisodesContextType = {
  flagged: Set<number>;
  count: number;
  has: (id: number) => boolean;
  /**
   * Each change returns false when it was refused (no user selected for a
   * library dataset) and nothing changed; true once it is applied on screen
   * and queued for saving.
   */
  toggle: (id: number) => boolean;
  addMany: (ids: number[]) => boolean;
  removeMany: (ids: number[]) => boolean;
  clear: () => boolean;
  persistent: boolean;
  loading: boolean;
  syncing: boolean;
  /** Why the Flags could not be read (or a user is needed). */
  error: string | null;
  /**
   * Why the last change was not saved; the marks on screen were put back
   * to the server's. Cleared by the next saved change.
   */
  saveError: string | null;
  dismissSaveError: () => void;
  profileRequired: boolean;
};

const FlaggedEpisodesContext = createContext<
  FlaggedEpisodesContextType | undefined
>(undefined);

export function useFlaggedEpisodes() {
  const context = useContext(FlaggedEpisodesContext);
  if (!context) {
    throw new Error(
      "useFlaggedEpisodes must be used within FlaggedEpisodesProvider",
    );
  }
  return context;
}

function sessionKey(scope: string) {
  return `${SESSION_STORAGE_PREFIX}:${scope}`;
}

function validEpisode(id: number, totalEpisodes?: number) {
  return (
    Number.isInteger(id) &&
    id >= 0 &&
    (totalEpisodes === undefined || id < totalEpisodes)
  );
}

export const FlaggedEpisodesProvider: React.FC<{
  children: React.ReactNode;
  datasetId?: string;
  /**
   * The user a registered dataset's Flags are read and saved as: the one
   * stored when the viewer opened the dataset, kept until a reload even
   * after a failed save (another tab may have switched since).
   */
  profileId: string | null;
  storageScope?: string;
  totalEpisodes?: number;
}> = ({
  children,
  datasetId,
  profileId,
  storageScope = "viewer",
  totalEpisodes,
}) => {
  const [flagged, setFlagged] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [profileRequired, setProfileRequired] = useState(false);
  const flaggedRef = useRef(flagged);
  const profileIdRef = useRef<string | null>(null);
  const revisionRef = useRef(0);
  const mutationQueueRef = useRef(Promise.resolve());
  const pendingMutationsRef = useRef(0);

  const replaceFlags = useCallback((indices: number[]) => {
    const next = new Set(indices);
    flaggedRef.current = next;
    setFlagged(next);
  }, []);

  const applyServerFlags = useCallback(
    (response: EpisodeFlags) => {
      revisionRef.current = response.revision;
      replaceFlags(response.episode_indices);
    },
    [replaceFlags],
  );

  const loadPersistentFlags = useCallback(async () => {
    if (!datasetId) return;
    profileIdRef.current = profileId;
    if (!profileId) {
      revisionRef.current = 0;
      replaceFlags([]);
      setProfileRequired(true);
      setError("라이브러리에서 사용자를 먼저 선택하세요.");
      setLoading(false);
      return;
    }
    setProfileRequired(false);
    try {
      applyServerFlags(await getEpisodeFlags(datasetId, profileId));
      setError(null);
    } catch (requestError) {
      replaceFlags([]);
      if (
        requestError instanceof WorkbenchApiError &&
        requestError.status === 404
      ) {
        setProfileRequired(true);
      }
      setError(
        requestError instanceof Error
          ? `검토 표시를 불러오지 못했습니다 · ${requestError.message}`
          : "검토 표시를 불러오지 못했습니다.",
      );
    } finally {
      setLoading(false);
    }
  }, [applyServerFlags, datasetId, profileId, replaceFlags]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setSaveError(null);
    setProfileRequired(false);
    revisionRef.current = 0;
    mutationQueueRef.current = Promise.resolve();
    if (datasetId) {
      void loadPersistentFlags();
      return;
    }

    try {
      const raw = sessionStorage.getItem(sessionKey(storageScope));
      replaceFlags(raw ? (JSON.parse(raw) as number[]) : []);
    } catch {
      replaceFlags([]);
    }
    setLoading(false);
  }, [datasetId, loadPersistentFlags, replaceFlags, storageScope]);

  useEffect(() => {
    if (datasetId || loading) return;
    try {
      sessionStorage.setItem(
        sessionKey(storageScope),
        JSON.stringify([...flagged]),
      );
    } catch {
      // A private browser session may disable storage; flags still work in memory.
    }
  }, [datasetId, flagged, loading, storageScope]);

  const persistChanges = useCallback(
    (changes: EpisodeFlagChange[]) => {
      if (!datasetId || !changes.length) return;
      const profileId = profileIdRef.current;
      if (!profileId) {
        setProfileRequired(true);
        setError("라이브러리에서 사용자를 먼저 선택하세요.");
        return;
      }
      setSyncing(true);
      pendingMutationsRef.current += 1;

      const saveBatch = async (batch: EpisodeFlagChange[]) => {
        let response: EpisodeFlags;
        try {
          response = await updateEpisodeFlags(
            datasetId,
            profileId,
            revisionRef.current,
            batch,
          );
        } catch (requestError) {
          if (
            !(requestError instanceof WorkbenchApiError) ||
            requestError.status !== 409
          ) {
            throw requestError;
          }
          const latest = await getEpisodeFlags(datasetId, profileId);
          revisionRef.current = latest.revision;
          response = await updateEpisodeFlags(
            datasetId,
            profileId,
            latest.revision,
            batch,
          );
        }
        revisionRef.current = response.revision;
        return response;
      };
      const run = async () => {
        try {
          // Large range or clear-all changes go out in request-sized parts;
          // a part that fails stops the rest of this change.
          const result = await sendFlagChanges(changes, saveBatch);
          if (!result.failed) {
            // While later changes are still queued the screen keeps showing
            // them; the last answer is the server's whole list.
            if (result.last && pendingMutationsRef.current === 1) {
              applyServerFlags(result.last);
            }
            setError(null);
            setSaveError(null);
            return;
          }
          const message =
            result.error instanceof Error
              ? result.error.message
              : "검토 표시를 저장하지 못했습니다.";
          await loadPersistentFlags();
          // The reload shows what the server kept; the save error says why
          // it differs from what was pressed.
          setSaveError(
            flagSaveErrorText(message, result.saved, changes.length),
          );
        } finally {
          pendingMutationsRef.current -= 1;
          if (pendingMutationsRef.current === 0) setSyncing(false);
        }
      };
      mutationQueueRef.current = mutationQueueRef.current.then(run, run);
    },
    [applyServerFlags, datasetId, loadPersistentFlags],
  );

  const applyOptimisticChanges = useCallback(
    (changes: EpisodeFlagChange[]): boolean => {
      if (!changes.length) return true;
      if (datasetId && !profileIdRef.current) {
        setProfileRequired(true);
        setError("라이브러리에서 사용자를 먼저 선택하세요.");
        return false;
      }
      const next = new Set(flaggedRef.current);
      for (const change of changes) {
        if (change.flagged) next.add(change.episode_index);
        else next.delete(change.episode_index);
      }
      flaggedRef.current = next;
      setFlagged(next);
      persistChanges(changes);
      return true;
    },
    [datasetId, persistChanges],
  );

  const toggle = useCallback(
    (id: number) => {
      if (!validEpisode(id, totalEpisodes)) return false;
      return applyOptimisticChanges([
        { episode_index: id, flagged: !flaggedRef.current.has(id) },
      ]);
    },
    [applyOptimisticChanges, totalEpisodes],
  );

  const addMany = useCallback(
    (ids: number[]) => {
      const changes = [...new Set(ids)]
        .filter(
          (id) =>
            validEpisode(id, totalEpisodes) && !flaggedRef.current.has(id),
        )
        .map((id) => ({ episode_index: id, flagged: true }));
      return applyOptimisticChanges(changes);
    },
    [applyOptimisticChanges, totalEpisodes],
  );

  const removeMany = useCallback(
    (ids: number[]) => {
      const changes = [...new Set(ids)]
        .filter((id) => flaggedRef.current.has(id))
        .map((id) => ({ episode_index: id, flagged: false }));
      return applyOptimisticChanges(changes);
    },
    [applyOptimisticChanges],
  );

  const clear = useCallback(
    () =>
      applyOptimisticChanges(
        [...flaggedRef.current].map((id) => ({
          episode_index: id,
          flagged: false,
        })),
      ),
    [applyOptimisticChanges],
  );

  const has = useCallback((id: number) => flagged.has(id), [flagged]);

  const value = useMemo(
    () => ({
      flagged,
      count: flagged.size,
      has,
      toggle,
      addMany,
      removeMany,
      clear,
      persistent: Boolean(datasetId),
      loading,
      syncing,
      error,
      saveError,
      dismissSaveError: () => setSaveError(null),
      profileRequired,
    }),
    [
      addMany,
      clear,
      datasetId,
      removeMany,
      error,
      saveError,
      flagged,
      has,
      loading,
      profileRequired,
      syncing,
      toggle,
    ],
  );

  return (
    <FlaggedEpisodesContext.Provider value={value}>
      {children}
    </FlaggedEpisodesContext.Provider>
  );
};
