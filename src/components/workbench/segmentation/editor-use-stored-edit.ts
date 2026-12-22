"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  SegmentationTarget,
  SegmentationWorkspace,
  SegmentationWorkspaceScope,
} from "@/lib/segmentation-api";
import type { SegmentationDraft } from "@/lib/segmentation-draft";
import {
  clearStoredObjectEdit,
  sweepStoredSegmentationWork,
  writeStoredObjectEdit,
  type StoredObjectEdit,
} from "@/lib/segmentation-unsaved";
import { STORE_EDIT_DELAY_MS } from "./editor-support";

/** Kept edits and results no longer read are swept once per page load. */
let storedWorkSwept = false;

/**
 * Keeps the editor's unsaved object edit in this browser (the effects), and
 * returns `forgetStoredEdit`, which drops an object's kept edit, and
 * `keepStoredEdit`, which keeps the open object's edit at once and offers it
 * for resuming (another object is opened without saving it).
 */
export function useEditorStoredEdit({
  workspaceScope,
  storedEdits,
  setStoredEdits,
  workspace,
  editingObject,
  dirty,
  objectId,
  objectName,
  target,
  draft,
}: {
  workspaceScope: SegmentationWorkspaceScope | null;
  storedEdits: StoredObjectEdit[] | null;
  setStoredEdits: Dispatch<SetStateAction<StoredObjectEdit[] | null>>;
  workspace: SegmentationWorkspace | null;
  editingObject: boolean;
  dirty: boolean;
  objectId: number;
  objectName: string;
  target: SegmentationTarget;
  draft: SegmentationDraft;
}) {
  // The unsaved edit of the object is kept in this browser a moment after
  // each change, and at once when the editor goes away or the page is hidden.
  const unmountingRef = useRef(false);
  useLayoutEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
    };
  }, []);
  const pendingEditWrite = useRef<(() => void) | null>(null);
  useEffect(() => {
    const flush = () => pendingEditWrite.current?.();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);
  useEffect(() => {
    if (storedWorkSwept) return;
    storedWorkSwept = true;
    sweepStoredSegmentationWork();
  }, []);
  useEffect(() => {
    if (
      !workspaceScope ||
      storedEdits === null ||
      !workspace ||
      workspace.stale
    )
      return;
    if (!editingObject || !dirty) {
      // Saved, cancelled or undone: nothing to keep (an edit still offered
      // for resuming stays until the user decides).
      if (!storedEdits.some((edit) => edit.object_id === objectId))
        clearStoredObjectEdit(workspaceScope, objectId);
      return;
    }
    const mine = (item: { object_id?: number }) =>
      (item.object_id ?? 1) === objectId;
    const write = () => {
      pendingEditWrite.current = null;
      writeStoredObjectEdit(workspaceScope, {
        object_id: objectId,
        name: objectName,
        target,
        prompts: draft.prompts.filter(mine),
        corrections: draft.corrections.filter(mine),
        base_revision: workspace.revision,
        saved_at: new Date().toISOString(),
      });
    };
    pendingEditWrite.current = write;
    const timer = window.setTimeout(write, STORE_EDIT_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      if (unmountingRef.current) pendingEditWrite.current?.();
      pendingEditWrite.current = null;
    };
  }, [
    workspaceScope,
    storedEdits,
    workspace,
    editingObject,
    dirty,
    objectId,
    objectName,
    target,
    draft,
  ]);

  /** Forget an object's unsaved edit (saved, or discarded by the user). */
  function forgetStoredEdit(id: number) {
    pendingEditWrite.current = null;
    if (workspaceScope) clearStoredObjectEdit(workspaceScope, id);
    setStoredEdits(
      (current) => current && current.filter((edit) => edit.object_id !== id),
    );
  }

  /**
   * Keep the open object's unsaved edit now and list it to resume (the user
   * goes on to another object without saving it).
   */
  function keepStoredEdit() {
    if (!workspaceScope || !workspace || workspace.stale) return;
    const mine = (item: { object_id?: number }) =>
      (item.object_id ?? 1) === objectId;
    const edit: StoredObjectEdit = {
      object_id: objectId,
      name: objectName,
      target,
      prompts: draft.prompts.filter(mine),
      corrections: draft.corrections.filter(mine),
      base_revision: workspace.revision,
      saved_at: new Date().toISOString(),
    };
    pendingEditWrite.current = null;
    writeStoredObjectEdit(workspaceScope, edit);
    setStoredEdits((current) => [
      ...(current ?? []).filter((other) => other.object_id !== objectId),
      edit,
    ]);
  }

  return { forgetStoredEdit, keepStoredEdit };
}
