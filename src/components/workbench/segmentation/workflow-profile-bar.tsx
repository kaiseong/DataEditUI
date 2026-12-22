"use client";

import { LuInfo } from "react-icons/lu";
import type { SegmentationProfileActivity } from "@/lib/segmentation-api";
import type { Profile } from "@/lib/workbench-api";

/** Who works here: the strip's right half, on the ground. */
export function WorkflowProfileBar({
  currentProfile,
  openProfileDialog,
}: {
  currentProfile: Profile | null;
  openProfileDialog: () => void;
}) {
  return (
    <div className="segmentation-profile-bar">
      <span title={`현재 사용자: ${currentProfile?.name ?? "선택 안 됨"}`}>
        현재 사용자: <strong>{currentProfile?.name ?? "선택 안 됨"}</strong>
      </span>
      <button
        type="button"
        className="workbench-button"
        onClick={openProfileDialog}
      >
        사용자 변경
      </button>
    </div>
  );
}

/** Other users' work on this dataset, as an info notice under the strip. */
export function WorkflowOtherProfiles({
  otherProfiles,
}: {
  otherProfiles: SegmentationProfileActivity[];
}) {
  if (otherProfiles.length === 0) return null;
  return (
    <p className="segmentation-notice" role="note">
      <LuInfo aria-hidden />
      <span>
        다른 사용자의 작업:{" "}
        {otherProfiles
          .map(
            (entry) =>
              `${entry.profile_name} (템플릿 ${entry.templates} · 묶음 ${entry.batches})`,
          )
          .join(", ")}
        . 이어서 하려면 사용자를 바꾸세요.
      </span>
    </p>
  );
}
