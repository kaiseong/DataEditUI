"use client";

import type { Dispatch, SetStateAction } from "react";
import type { ConfirmedSegmentationObject } from "@/lib/segmentation-api";
import { cameraLabel } from "@/lib/segmentation-draft";
import type { ApplyState } from "./shared-apply";
import { tabKeyTarget } from "./support";

/** Step 1: one tab per camera, with the objects it has. */
export function WorkflowCameraTabs({
  workflowCameras,
  activeCamera,
  setActiveCamera,
  cameraObjects,
  applyStates,
}: {
  workflowCameras: string[];
  activeCamera: string;
  setActiveCamera: Dispatch<SetStateAction<string>>;
  cameraObjects: Record<string, ConfirmedSegmentationObject[]>;
  applyStates: Record<string, ApplyState>;
}) {
  return (
    <div className="segmentation-camera-tabs" data-keeps-object-edit>
      {/* Arrow keys move between cameras; Tab leaves the list. */}
      <div
        className="segmentation-camera-tablist"
        role="tablist"
        aria-label="카메라"
        onKeyDown={(event) => {
          const next = tabKeyTarget(
            event.key,
            Math.max(0, workflowCameras.indexOf(activeCamera)),
            workflowCameras.length,
          );
          if (next === null) return;
          event.preventDefault();
          const key = workflowCameras[next];
          setActiveCamera(key);
          document.getElementById(`camera-tab-${key}`)?.focus();
        }}
      >
        {workflowCameras.map((key) => (
          <button
            key={key}
            id={`camera-tab-${key}`}
            type="button"
            role="tab"
            aria-selected={activeCamera === key}
            aria-controls={`camera-panel-${key}`}
            tabIndex={activeCamera === key ? 0 : -1}
            className="segmentation-camera-tab"
            onClick={() => setActiveCamera(key)}
          >
            {cameraLabel(key)}
            <small>
              {cameraObjects[key]?.length
                ? `객체 ${cameraObjects[key].length}개`
                : applyStates[key]?.configured
                  ? "객체 있음"
                  : "객체 없음"}
            </small>
          </button>
        ))}
      </div>
      <span className="segmentation-camera-legend">
        <i data-kind="protect" aria-hidden />
        남길 객체
        <i data-kind="replace" aria-hidden />
        제거할 객체
      </span>
    </div>
  );
}
