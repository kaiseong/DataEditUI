"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { LuCheck, LuLoaderCircle } from "react-icons/lu";
import {
  cameraLabel,
  clampEdgeMargin,
  MAX_EDGE_MARGIN_PX,
} from "@/lib/segmentation-draft";
import type { ApplyState, SharedRender } from "./shared-apply";

/**
 * Step 1's "선택 에피소드 전체 적용": the edge margin, the apply and approve
 * controls, and each camera's result host. The preview is drawn on black; the
 * dataset's background is chosen in step 3.
 */
export function WorkflowSharedApply({
  sharedRender,
  setSharedRender,
  workflowCameras,
  applyStates,
  applyCameras,
  applying,
  configuredCameras,
  allApproved,
  approvableCameras,
  approveReadyCameras,
  applyMessage,
  applyHostRef,
}: {
  sharedRender: SharedRender;
  setSharedRender: Dispatch<SetStateAction<SharedRender>>;
  workflowCameras: string[];
  applyStates: Record<string, ApplyState>;
  applyCameras: (keys: readonly string[]) => Promise<void>;
  applying: boolean;
  configuredCameras: string[];
  allApproved: boolean;
  approvableCameras: string[];
  approveReadyCameras: () => Promise<void>;
  applyMessage: string | null;
  applyHostRef: (videoKey: string) => (node: HTMLElement | null) => void;
}) {
  // Which button started the run: only it says 처리 중 (a camera's run does
  // not make 전체 look busy, nor 전체 each camera).
  const [allPressed, setAllPressed] = useState(false);
  return (
    <section
      className="segmentation-shared-apply"
      aria-label="선택 에피소드 전체 적용"
    >
      {/* One row: title, margin, cameras and the primary, then approval. */}
      <div className="segmentation-shared-apply__row">
        <h3>선택 에피소드 전체 적용</h3>
        <div className="segmentation-fields segmentation-fields--inline">
          <label title="남길 객체는 이만큼 더 넓게 남기고 제거할 객체는 더 넓게 지웁니다. 겹치면 제거가 우선이며 객체 자체는 깎지 않습니다.">
            경계 여유 (px)
            <input
              type="number"
              min={0}
              max={MAX_EDGE_MARGIN_PX}
              step={1}
              value={sharedRender.edge_margin_px}
              onChange={(event) =>
                setSharedRender((current) => ({
                  ...current,
                  edge_margin_px: clampEdgeMargin(event.target.valueAsNumber),
                }))
              }
            />
          </label>
        </div>
        <div className="segmentation-shared-apply-actions">
          <div
            className="segmentation-apply-cameras"
            role="group"
            aria-label="적용할 카메라"
          >
            {workflowCameras.map((key) => {
              const state = applyStates[key];
              return (
                <button
                  key={key}
                  type="button"
                  className="workbench-button"
                  disabled={!state?.configured || state.running}
                  aria-busy={state?.running || undefined}
                  title={
                    state?.configured
                      ? `${key}만 적용`
                      : `${key}: 저장한 객체가 없습니다`
                  }
                  onClick={() => {
                    setAllPressed(false);
                    void applyCameras([key]);
                  }}
                >
                  {state?.running && !allPressed ? (
                    <>
                      <LuLoaderCircle className="animate-spin" aria-hidden />
                      처리 중…
                    </>
                  ) : (
                    cameraLabel(key)
                  )}
                </button>
              );
            })}
            <button
              type="button"
              className="workbench-button workbench-button--primary"
              disabled={applying || configuredCameras.length === 0}
              aria-busy={(applying && allPressed) || undefined}
              onClick={() => {
                setAllPressed(true);
                void applyCameras(workflowCameras);
              }}
            >
              {applying && allPressed ? (
                <>
                  <LuLoaderCircle className="animate-spin" aria-hidden />
                  처리 중…
                </>
              ) : (
                `전체 · 카메라 ${configuredCameras.length}개`
              )}
            </button>
          </div>
          {allApproved ? (
            // Done is a state, not a button that cannot be pressed.
            <span className="segmentation-approved-chip" role="status">
              <LuCheck aria-hidden /> 모두 승인됨
            </span>
          ) : (
            <button
              type="button"
              className="workbench-button"
              disabled={approvableCameras.length === 0}
              onClick={() => void approveReadyCameras()}
            >
              {approvableCameras.length
                ? `결과 승인 · 카메라 ${approvableCameras.length}개`
                : "결과 승인"}
            </button>
          )}
        </div>
      </div>
      {applyMessage && (
        <p className="workbench-live-message" role="status">
          {applyMessage}
        </p>
      )}
      {workflowCameras.map((key) => (
        <div
          key={key}
          ref={applyHostRef(key)}
          className="segmentation-shared-apply-result"
        />
      ))}
    </section>
  );
}
