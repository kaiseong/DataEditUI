"use client";

import type { Dispatch, SetStateAction } from "react";
import type { StoredShareRetry } from "@/lib/segmentation-location";
import type { Profile } from "@/lib/workbench-api";
import { keepShareRetry } from "./workflow-support";

/**
 * Step 3: the videos a share failed on or did not reach, and "남은 영상에 다시 반영".
 */
export function WorkflowShareRetry({
  shareRetry,
  busy,
  retryShare,
  currentProfile,
  setShareRetry,
}: {
  shareRetry: { batchId: string } & StoredShareRetry;
  busy: boolean;
  retryShare: () => Promise<void>;
  currentProfile: Profile | null;
  setShareRetry: Dispatch<
    SetStateAction<({ batchId: string } & StoredShareRetry) | null>
  >;
}) {
  return (
    <div className="workbench-live-message" role="alert">
      <p>
        {shareRetry.object.name}을(를) 영상 {shareRetry.itemIds.length}개에
        반영하지 못했습니다.
      </p>
      {shareRetry.failures.length > 0 && (
        <ul className="segmentation-share-failures">
          {shareRetry.failures.slice(0, 10).map((failure) => (
            <li key={failure}>{failure}</li>
          ))}
          {shareRetry.failures.length > 10 && (
            <li>외 {shareRetry.failures.length - 10}개</li>
          )}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          onClick={() => void retryShare()}
        >
          남은 영상에 다시 반영 ({shareRetry.itemIds.length}개)
        </button>
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          onClick={() => {
            if (currentProfile)
              keepShareRetry(currentProfile.id, shareRetry.batchId, null);
            setShareRetry(null);
          }}
        >
          닫기
        </button>
      </div>
    </div>
  );
}
