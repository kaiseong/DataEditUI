"use client";

import { useEffect, useState } from "react";
import {
  readStoredShareRetry,
  SHARE_RETRY_EVENT,
  type ShareRetryNotice,
  type StoredShareRetry,
} from "@/lib/segmentation-location";

/** What a share left undone on the open batch, and its setter (to dismiss it). */
export function useShareRetry(
  batchId: string | undefined,
  openProfileId: string | undefined,
) {
  // Episodes an object could not be shared to (failed or not reached), for
  // the open batch; kept in the tab too (see keepShareRetry).
  const [shareRetry, setShareRetry] = useState<
    ({ batchId: string } & StoredShareRetry) | null
  >(null);
  // What a share left undone on the open batch: kept from before (the page
  // was left mid-share, or reloaded), and told when a share of it ends.
  useEffect(() => {
    if (!batchId || !openProfileId) {
      setShareRetry(null);
      return;
    }
    const show = (retry: StoredShareRetry | null) =>
      setShareRetry(retry && { batchId, ...retry });
    show(readStoredShareRetry(openProfileId, batchId));
    const onNotice = (event: Event) => {
      const notice = (event as CustomEvent<ShareRetryNotice>).detail;
      if (notice.profileId === openProfileId && notice.batchId === batchId)
        show(notice.retry);
    };
    window.addEventListener(SHARE_RETRY_EVENT, onNotice);
    return () => window.removeEventListener(SHARE_RETRY_EVENT, onNotice);
  }, [batchId, openProfileId]);
  return [shareRetry, setShareRetry] as const;
}
