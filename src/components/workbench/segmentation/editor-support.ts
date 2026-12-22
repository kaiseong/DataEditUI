import {
  rebindSegmentationWorkspace,
  type ConfirmedSegmentationObject,
  type SegmentationPreviewResult,
  type SegmentationTarget,
  type SegmentationWorkspace,
  type SegmentationWorkspaceScope,
} from "@/lib/segmentation-api";
import type { SegmentationDraft, updatePrompt } from "@/lib/segmentation-draft";
import {
  readStoredObjectEdits,
  type StoredObjectEdit,
} from "@/lib/segmentation-unsaved";
import type { RebindCheck } from "./object-chips";
import { errorText } from "./support";

/** The editor's `editDraft`: an edit of the object being edited. */
export type EditDraft = (
  update: (current: SegmentationDraft) => SegmentationDraft,
  group?: string | null,
) => void;

/** The editor's `editRender`: a change of the output settings. */
export type EditRender = (
  update: (current: SegmentationDraft) => SegmentationDraft,
) => void;

/** The editor's `editCurrentPrompt` and `editInstruction`. */
export type EditPrompt = (
  update: Parameters<typeof updatePrompt>[3],
  group?: string | null,
) => void;

/** The editor's `persistObjects`: save the objects; false when not saved. */
export type PersistObjects = (
  objects: ConfirmedSegmentationObject[],
  startNext?: boolean,
  allowStale?: boolean,
  /** The person already agreed to the approvals this releases: not asked again. */
  releaseAgreed?: boolean,
) => Promise<boolean>;

/** The result whose masks the next apply can reuse, and what made them. */
export type CacheSource = {
  preview: SegmentationPreviewResult;
  signature: string;
};

/** The last applied result, kept on screen after `preview` is cleared. */
export type LastApplied = {
  preview: SegmentationPreviewResult;
  renderMode: SegmentationDraft["render_mode"];
};

export const DISCARD_EDIT =
  "편집 중인 객체의 저장하지 않은 변경을 버릴까요? 이 브라우저에 임시 보관한 편집도 지웁니다.";
/**
 * Step 1 shows an approval the server still holds for a restored result. It
 * is no token: outside the workflow, export needs a new approval.
 */
export const RESTORED_APPROVAL = "restored-approval";
/** An unsaved object edit is kept in the browser this long after a change. */
export const STORE_EDIT_DELAY_MS = 300;

/**
 * Whether a new object (not among the objects in effect, `inEffect` false)
 * was edited apart from its hints: a name or a kind other than the ones it
 * opened with ("객체 N" or the name carried from another episode; 남길 객체).
 * Such a change is an unsaved edit like a point.
 */
export function newObjectEdited(
  inEffect: boolean,
  objectId: number,
  name: string,
  target: SegmentationTarget,
  carriedName?: string,
): boolean {
  if (inEffect) return false;
  const opened = [`객체 ${objectId}`, carriedName];
  return target !== "protect" || !opened.includes(name.trim());
}

/** Unsaved edits kept in this browser that the server does not hold as such. */
export function unsavedStoredEdits(
  scope: SegmentationWorkspaceScope,
  saved: ConfirmedSegmentationObject[],
): StoredObjectEdit[] {
  const byId = new Map(saved.map((item) => [item.object_id, item]));
  return readStoredObjectEdits(scope).filter((edit) => {
    const item = byId.get(edit.object_id);
    return (
      !item ||
      item.name !== edit.name ||
      JSON.stringify(item.prompts) !== JSON.stringify(edit.prompts) ||
      JSON.stringify(item.corrections) !== JSON.stringify(edit.corrections)
    );
  });
}

/** Whether a stale workspace's objects can be kept on the current source. */
export function askRebind(
  scope: SegmentationWorkspaceScope,
  workspace: SegmentationWorkspace,
): Promise<RebindCheck> {
  return rebindSegmentationWorkspace(scope, workspace, false).then(
    (answer) => ({ compatible: answer.compatible, reason: answer.reason }),
    (error) => ({ compatible: false, reason: errorText(error) }),
  );
}
