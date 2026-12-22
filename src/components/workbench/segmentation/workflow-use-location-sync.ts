"use client";

import { useEffect } from "react";
import type { ReadonlyURLSearchParams } from "next/navigation";
import {
  readSegmentationLocation,
  withSegmentationLocation,
  writeStoredSegmentationLocation,
} from "@/lib/segmentation-location";
import type { Profile } from "@/lib/workbench-api";
import type { SegmentationStep } from "./stepper";

/**
 * The step, open batch and camera tab go into the address (a reload or a
 * shared link returns here) and this tab's memory (the rail's links keep
 * only the dataset). Written once the place from the address was opened.
 */
export function useSegmentationLocationSync({
  placeRestored,
  currentProfile,
  datasetId,
  step,
  batchId,
  activeCamera,
  pathname,
  searchParams,
}: {
  placeRestored: boolean;
  currentProfile: Profile | null;
  datasetId: string;
  step: SegmentationStep;
  batchId: string | undefined;
  activeCamera: string;
  pathname: string;
  searchParams: ReadonlyURLSearchParams;
}) {
  useEffect(() => {
    if (!placeRestored || !currentProfile) return;
    const place = {
      step,
      batch: batchId ?? null,
      camera: activeCamera || null,
    };
    writeStoredSegmentationLocation(currentProfile.id, datasetId, place);
    const shown = readSegmentationLocation(searchParams.toString());
    if (
      shown.step === place.step &&
      shown.batch === place.batch &&
      shown.camera === place.camera
    )
      return;
    window.history.replaceState(
      null,
      "",
      withSegmentationLocation(`${pathname}?${searchParams}`, place),
    );
  }, [
    placeRestored,
    currentProfile,
    datasetId,
    step,
    batchId,
    activeCamera,
    pathname,
    searchParams,
  ]);
}
