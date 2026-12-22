"use client";

import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { NETWORK_ERROR_MESSAGE } from "@/lib/request-errors";
import {
  getSegmentationSelection,
  segmentationFrameUrl,
  type SegmentationScope,
  type SegmentationSelection,
} from "@/lib/segmentation-api";
import {
  FRAME_CACHE_LIMIT,
  FRAME_FETCH_DELAY_MS,
  FrameCache,
} from "./frame-cache";
import { errorText } from "./support";

type ShownFrame = {
  /** The episode camera (and token) the picture belongs to. */
  video: string;
  url: string;
  source: string;
  frame: number;
};

/**
 * The viewed episode/camera frame: a content-bound selection token (unless the
 * scope already carries one) and the decoded frame image as an object URL.
 * Once the token arrives the frame is kept inside the episode's length (a
 * frame chosen while it loaded stays). Nothing is requested until `enabled`
 * (a camera tab not opened yet).
 *
 * While the next frame loads the last one stays on screen (`frameLoading`
 * tells it is not the requested frame yet). Recent frames of the open video are
 * kept, so going back shows them at once; a frame not kept is requested only
 * once the frame number has stopped changing for a moment (slider drags).
 * Why the selection or a frame did not load goes to `onFailure`.
 */
export function useFrameSelection({
  datasetId,
  episodeIndex,
  videoKey,
  frameIndex,
  scope,
  setFrameIndex,
  setMessage,
  onFailure,
  enabled = true,
}: {
  datasetId: string;
  episodeIndex: number;
  videoKey: string;
  frameIndex: number;
  scope: SegmentationScope;
  setFrameIndex: Dispatch<SetStateAction<number>>;
  setMessage: (message: string | null) => void;
  onFailure: (text: string) => void;
  enabled?: boolean;
}) {
  const [selection, setSelection] = useState<SegmentationSelection | null>(
    null,
  );
  const [selectionLoading, setSelectionLoading] = useState(false);
  const [selectionAttempt, setSelectionAttempt] = useState(0);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [shown, setShown] = useState<ShownFrame | null>(null);
  const cacheRef = useRef<FrameCache | null>(null);
  cacheRef.current ??= new FrameCache(FRAME_CACHE_LIMIT, (url) =>
    URL.revokeObjectURL(url),
  );
  const shownSource = useRef("");
  const token = selection?.frame_token ?? scope.frame_token;
  const video = `${datasetId}|${episodeIndex}|${videoKey}|${token ?? ""}`;
  const frameUrl = segmentationFrameUrl(
    datasetId,
    episodeIndex,
    videoKey,
    frameIndex,
    token,
  );
  // A picture of another episode or camera is never shown for this one.
  const visible = shown?.video === video ? shown : null;
  shownSource.current = visible?.source ?? "";
  // The first request leaves the message alone: one given before a camera
  // tab was opened (e.g. its objects did not load) stays on screen.
  const askedRef = useRef(false);

  useEffect(() => {
    if (scope.frame_token || !enabled) return;
    const controller = new AbortController();
    setSelection(null);
    setSelectionLoading(true);
    setSelectionError(null);
    if (askedRef.current) setMessage(null);
    askedRef.current = true;
    void getSegmentationSelection(
      datasetId,
      episodeIndex,
      videoKey,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) {
          setSelection(value);
          setFrameIndex((current) =>
            Math.min(current, Math.max(0, value.length - 1)),
          );
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setSelectionError(errorText(error));
        onFailure(errorText(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setSelectionLoading(false);
      });
    return () => controller.abort();
  }, [
    datasetId,
    episodeIndex,
    videoKey,
    scope.frame_token,
    selectionAttempt,
    setFrameIndex,
    setMessage,
    onFailure,
    enabled,
  ]);

  // Frames kept for another video are dropped with it.
  useEffect(() => {
    const cache = cacheRef.current;
    return () => cache?.clear();
  }, [video]);

  useEffect(() => {
    setFrameError(null);
    if (!token || !enabled) return;
    const cache = cacheRef.current;
    const kept = cache?.get(frameUrl);
    if (kept) {
      setShown({ video, url: frameUrl, source: kept, frame: frameIndex });
      return;
    }
    const controller = new AbortController();
    // Nothing on screen yet: no reason to wait.
    const delay = shownSource.current ? FRAME_FETCH_DELAY_MS : 0;
    const timer = window.setTimeout(() => {
      void fetch(frameUrl, { signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error("프레임 로딩 실패");
          return response.blob();
        })
        .then((blob) => {
          if (controller.signal.aborted) return;
          const source = URL.createObjectURL(blob);
          cache?.put(frameUrl, source, [source, shownSource.current]);
          setShown({ video, url: frameUrl, source, frame: frameIndex });
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          // fetch fails with a TypeError when no answer came back.
          const text =
            error instanceof TypeError
              ? NETWORK_ERROR_MESSAGE
              : errorText(error);
          setFrameError(text);
          onFailure(text);
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    frameUrl,
    video,
    token,
    frameIndex,
    selectionAttempt,
    onFailure,
    enabled,
  ]);

  const loadError = selectionError ?? frameError;
  return {
    selection,
    selectionLoading,
    /** The picture on screen: the requested frame, or the last one while it loads. */
    frameSource: visible?.source ?? "",
    /** Which frame the picture on screen is (null when there is none). */
    shownFrame: visible?.frame ?? null,
    /** The requested frame is not on screen yet. */
    frameLoading: enabled && !!token && visible?.url !== frameUrl && !loadError,
    /** Why the selection or the frame could not be loaded (retry offered). */
    loadError,
    frameUrl,
    setSelectionAttempt,
  };
}
