"use client";

import { useEffect, useState } from "react";
import {
  getSegmentationActivity,
  getSegmentationCoverage,
  type SegmentationProfileActivity,
} from "@/lib/segmentation-api";
import type { Profile } from "@/lib/workbench-api";

/**
 * Coverage marks (step 2) and other users' work on this dataset are hints:
 * without them the controls still work, so a failure only leaves them out.
 * Read again when `setHintsRevision` bumps the revision.
 */
export function useWorkflowHints(
  currentProfile: Profile | null,
  datasetId: string,
) {
  // Episodes already in one of this profile's batches, per camera.
  const [coverage, setCoverage] = useState<Record<string, number[]>>({});
  // Other profiles with templates or batches for this dataset (read only).
  const [activity, setActivity] = useState<SegmentationProfileActivity[]>([]);
  const [hintsRevision, setHintsRevision] = useState(0);
  useEffect(() => {
    if (!currentProfile) return;
    let active = true;
    void getSegmentationCoverage(currentProfile.id, datasetId)
      .then((value) => {
        if (active) setCoverage(value.video_keys);
      })
      .catch(() => {
        if (active) setCoverage({});
      });
    void getSegmentationActivity(datasetId)
      .then((value) => {
        if (active) setActivity(value.profiles);
      })
      .catch(() => {
        if (active) setActivity([]);
      });
    return () => {
      active = false;
    };
  }, [currentProfile, datasetId, hintsRevision]);
  return { coverage, activity, setHintsRevision };
}
