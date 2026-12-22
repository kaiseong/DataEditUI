"use client";

import { useEffect, useState } from "react";
import {
  getSegmentationReuseWarnings,
  type SegmentationTemplate,
} from "@/lib/segmentation-api";
import type { Profile } from "@/lib/workbench-api";

/**
 * Warnings the batch would carry (objects that only the representative
 * episode gets), read before "생성" rather than after. `cameraSelection` is
 * the chosen cameras as JSON text.
 */
export function useReuseWarnings(
  templateId: string,
  templateRevision: SegmentationTemplate["updated_at"] | undefined,
  currentProfile: Profile | null,
  cameraSelection: string,
  sameSetup: boolean,
) {
  // Warnings the batch would carry, shown before it is made.
  const [reuseWarnings, setReuseWarnings] = useState<string[]>([]);
  useEffect(() => {
    setReuseWarnings([]);
    const videoKeys = JSON.parse(cameraSelection) as string[];
    if (!templateId || !currentProfile || !videoKeys.length) return;
    const controller = new AbortController();
    void getSegmentationReuseWarnings(
      templateId,
      currentProfile.id,
      videoKeys,
      sameSetup,
      controller.signal,
    )
      .then((answer) => {
        if (!controller.signal.aborted) setReuseWarnings(answer.warnings);
      })
      // A hint only: the batch carries the same warnings once made.
      .catch(() => undefined);
    return () => controller.abort();
  }, [
    templateId,
    templateRevision,
    currentProfile,
    cameraSelection,
    sameSetup,
  ]);
  return reuseWarnings;
}
