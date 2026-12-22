"use client";

import { useEffect, useRef } from "react";
import { sameRobotRef } from "@/lib/segmentation-robot";
import {
  getSegmentationWorkspaceImpact,
  type ConfirmedSegmentationObject,
  type RobotBodyRef,
  type SegmentationPreviewResult,
  type SegmentationWorkspace,
  type SegmentationWorkspaceScope,
} from "@/lib/segmentation-api";
import {
  hasSegmentationGuidance,
  robotBodyPrompt,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { isTerminalJob, type Job } from "@/lib/workbench-api";
import type { EditRender, PersistObjects } from "./editor-support";
import { isRobotBodyObject } from "./object-chips";
import type { ApplyHandle, SharedApply } from "./shared-apply";

/**
 * The workflow's shared apply panel: takes its output settings, registers
 * this camera's apply/approve/robot object actions with it and reports the
 * camera's state. Returns whether an apply is running.
 */
export function useEditorSharedApply({
  sharedApply,
  draft,
  editRender,
  workspace,
  workspaceScope,
  savingObject,
  dirty,
  objectList,
  persistObjects,
  savedRobotRef,
  newObjectId,
  generatePreview,
  approvePreview,
  videoKey,
  confirmed,
  previewJob,
  preview,
  approvalToken,
}: {
  sharedApply: SharedApply | undefined;
  draft: SegmentationDraft;
  editRender: EditRender;
  workspace: SegmentationWorkspace | null;
  workspaceScope: SegmentationWorkspaceScope | null;
  savingObject: boolean;
  dirty: boolean;
  objectList: ConfirmedSegmentationObject[];
  persistObjects: PersistObjects;
  savedRobotRef: RobotBodyRef | null;
  newObjectId: number | undefined;
  generatePreview: () => Promise<void>;
  approvePreview: () => Promise<void>;
  videoKey: string;
  confirmed: SegmentationDraft;
  previewJob: Job | null;
  preview: SegmentationPreviewResult | null;
  approvalToken: string | null;
}) {
  const sharedRender = sharedApply?.render;
  useEffect(() => {
    if (
      !sharedRender ||
      (draft.render_mode === sharedRender.render_mode &&
        (draft.background_base64 ?? "") === sharedRender.background_base64 &&
        (draft.edge_margin_px ?? 0) === sharedRender.edge_margin_px)
    )
      return;
    editRender((current) => ({ ...current, ...sharedRender }));
  }, [
    sharedRender,
    draft.render_mode,
    draft.background_base64,
    draft.edge_margin_px,
    editRender,
  ]);

  const applyActions = useRef<ApplyHandle>({
    apply: async () => {},
    approve: async () => {},
    setRobotObject: async () => false,
    robotRelease: async () => 0,
  });
  /**
   * The objects to save for the robot body switch: "same" when this camera
   * already has them, null when they cannot be saved now (no workspace, an
   * edit in progress, no free object id).
   */
  function robotObjects(
    ref: RobotBodyRef | null,
  ): ConfirmedSegmentationObject[] | "same" | null {
    if (!workspace || workspace.stale || savingObject || dirty) return null;
    const existing = objectList.find(isRobotBodyObject);
    if (!ref) {
      if (!existing) return "same";
      return objectList.filter((item) => item.object_id !== existing.object_id);
    }
    if (existing && sameRobotRef(savedRobotRef, ref)) return "same";
    const id = existing?.object_id ?? newObjectId;
    if (id === undefined) return null;
    const item: ConfirmedSegmentationObject = {
      object_id: id,
      name: existing?.name ?? "로봇 몸체",
      target: "protect",
      prompts: [robotBodyPrompt(id, ref)],
      corrections: [],
    };
    return [...objectList.filter((o) => o.object_id !== id), item];
  }
  /** The dataset-level robot body switch saves or removes this camera's robot object. */
  async function setRobotObjectInWorkspace(
    ref: RobotBodyRef | null,
    releaseAgreed = false,
  ): Promise<boolean> {
    const objects = robotObjects(ref);
    if (objects === "same") return true;
    if (!objects) return false;
    return persistObjects(objects, false, false, releaseAgreed);
  }
  /** What that save would release here, asked of the server without saving. */
  async function robotReleaseInWorkspace(
    ref: RobotBodyRef | null,
  ): Promise<number> {
    const objects = robotObjects(ref);
    if (objects === "same" || !objects || !workspace || !workspaceScope)
      return 0;
    const impact = await getSegmentationWorkspaceImpact(
      workspaceScope,
      workspace,
      objects,
      preview?.preview_id,
    );
    // Read like workspaceImpactText: a missing count is none.
    return (impact.approved_items || 0) + (impact.approved_previews || 0);
  }
  useEffect(() => {
    applyActions.current = {
      apply: generatePreview,
      approve: approvePreview,
      setRobotObject: setRobotObjectInWorkspace,
      robotRelease: robotReleaseInWorkspace,
    };
  });
  const registerApply = sharedApply?.register;
  useEffect(() => {
    if (!registerApply) return;
    registerApply(videoKey, {
      apply: () => applyActions.current.apply(),
      approve: () => applyActions.current.approve(),
      setRobotObject: (ref, releaseAgreed) =>
        applyActions.current.setRobotObject(ref, releaseAgreed),
      robotRelease: (ref) => applyActions.current.robotRelease(ref),
    });
    return () => registerApply(videoKey, null);
  }, [registerApply, videoKey]);

  const reportApply = sharedApply?.onState;
  const applyConfigured = hasSegmentationGuidance(confirmed);
  const applyRunning = !!previewJob && !isTerminalJob(previewJob.status);
  const workspaceReady = !!workspace && !workspace.stale;
  useEffect(() => {
    reportApply?.(videoKey, {
      configured: applyConfigured,
      running: applyRunning,
      preview,
      approved: !!approvalToken,
      workspaceReady,
      // A save in flight counts as editing: the robot bar neither counts nor
      // saves this camera until it ends, then reads the new state.
      editing: dirty || savingObject,
      robotObject: savedRobotRef,
    });
  }, [
    savingObject,
    reportApply,
    videoKey,
    applyConfigured,
    applyRunning,
    preview,
    approvalToken,
    workspaceReady,
    dirty,
    savedRobotRef,
  ]);

  return applyRunning;
}
