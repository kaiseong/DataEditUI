"use client";

import {
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  ConfirmedSegmentationObject,
  SegmentationSampleResult,
  SegmentationTarget,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import {
  candidateGuidanceSignature,
  draftHasObject,
  duplicateObject,
  importedObjectPrompt,
  objectHintFrames,
  withObjectEdit,
  withSavedConfirmedMasks,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { StoredObjectEdit } from "@/lib/segmentation-unsaved";
import { isRepeatedSavePress } from "@/lib/segmentation-save-guard";
import { getJob } from "@/lib/workbench-api";
import { DISCARD_EDIT, type PersistObjects } from "./editor-support";
import type { ImportableObject } from "./object-chips";
import { isReplayingLeave } from "./use-unsaved-edit-guard";
import {
  errorText,
  keepSampleResult,
  keptSampleResult,
  showFailure,
  type EditorPanel,
} from "./support";
import { doneNotice } from "./use-notice-placement";

/**
 * Opening and saving the object being edited, and the ways an object comes
 * to be edited: a kept browser edit, a deleted object, another camera's
 * object, a copy of a saved one.
 */
export function useEditorObjectActions({
  workspace,
  savingObject,
  confirmed,
  draft,
  dirty,
  objectId,
  objectName,
  target,
  objectList,
  newObjectId,
  frameIndex,
  robotObject,
  keepObject,
  deletedObject,
  setDeletedObject,
  setStoredEdits,
  setPanel,
  setMessage,
  setShownFailure,
  persistObjects,
  forgetStoredEdit,
  keepStoredEdit,
  onObjectSaved,
  setCandidateSample,
  setChosenMember,
  setDraft,
  setObjectId,
  setObjectName,
  setObjectTargets,
  setEditingObject,
  candidateGeneration,
  setFrameIndex,
  mountedRef,
}: {
  workspace: SegmentationWorkspace | null;
  savingObject: boolean;
  confirmed: SegmentationDraft;
  draft: SegmentationDraft;
  dirty: boolean;
  objectId: number;
  objectName: string;
  target: SegmentationTarget;
  objectList: ConfirmedSegmentationObject[];
  newObjectId: number | undefined;
  frameIndex: number;
  robotObject: boolean;
  keepObject: boolean;
  deletedObject: ConfirmedSegmentationObject | null;
  setDeletedObject: Dispatch<
    SetStateAction<ConfirmedSegmentationObject | null>
  >;
  setStoredEdits: Dispatch<SetStateAction<StoredObjectEdit[] | null>>;
  setPanel: Dispatch<SetStateAction<EditorPanel>>;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
  persistObjects: PersistObjects;
  forgetStoredEdit: (id: number) => void;
  keepStoredEdit: () => void;
  onObjectSaved?: (object: ConfirmedSegmentationObject) => void;
  setCandidateSample: Dispatch<SetStateAction<SegmentationSampleResult | null>>;
  setChosenMember: Dispatch<SetStateAction<string>>;
  setDraft: Dispatch<SetStateAction<SegmentationDraft>>;
  setObjectId: Dispatch<SetStateAction<number>>;
  setObjectName: Dispatch<SetStateAction<string>>;
  setObjectTargets: Dispatch<
    SetStateAction<Record<number, SegmentationTarget>>
  >;
  setEditingObject: Dispatch<SetStateAction<boolean>>;
  candidateGeneration: RefObject<number>;
  setFrameIndex: Dispatch<SetStateAction<number>>;
  mountedRef: RefObject<boolean>;
}) {
  const saveRunning = useRef(false);
  // The empty object a save of a new object opened, and when.
  const nextOpened = useRef<{ id: number; at: number } | null>(null);
  function resumeStoredEdit(edit: StoredObjectEdit) {
    if (!workspace || workspace.stale || savingObject) return;
    const saved = objectList.find((o) => o.object_id === edit.object_id);
    // A mask confirmed for this object since the edit was left behind goes
    // into the edit, as a confirm does with the edit that is open.
    const resumed = withSavedConfirmedMasks(
      withObjectEdit(confirmed, edit, edit.object_id),
      saved,
      edit.object_id,
    );
    const item: ConfirmedSegmentationObject = {
      object_id: edit.object_id,
      name: edit.name,
      target: edit.target,
      prompts: resumed.draft.prompts.filter(
        (p) => (p.object_id ?? 1) === edit.object_id,
      ),
      corrections: edit.corrections,
    };
    if (!beginObject(edit.object_id, item, resumed.draft)) return;
    setStoredEdits(
      (current) =>
        current &&
        current.filter((other) => other.object_id !== edit.object_id),
    );
    const kept = resumed.frames.length
      ? ` 그 사이 확정한 마스크(${resumed.frames.map((f) => `프레임 ${f}`).join(", ")})는 이 편집에도 넣어 저장해도 남습니다. 그 프레임에서 고른 후보 대신 확정 마스크를 씁니다.`
      : "";
    setMessage(
      (edit.base_revision !== workspace.revision && saved
        ? `이 편집을 시작한 뒤 서버의 객체가 다시 저장되었습니다. 저장하면 서버의 '${saved.name}'을(를) 이 편집으로 바꿉니다.`
        : "임시 보관한 편집을 이어서 엽니다. 저장해야 서버에 반영됩니다.") +
        kept,
    );
  }

  /** A deleted object comes back as it was saved (a new workspace revision). */
  async function restoreDeletedObject() {
    const item = deletedObject;
    if (!item || objectList.some((o) => o.object_id === item.object_id)) return;
    if (dirty && !window.confirm(DISCARD_EDIT)) return;
    if (await persistObjects([...objectList, item])) {
      setDeletedObject(null);
      setMessage(doneNotice(`'${item.name}' 객체를 되살렸습니다.`));
    }
  }

  /** Another camera's Instruction object, as a new object of this camera. */
  function importObject(source: ImportableObject) {
    const id = newObjectId;
    if (id === undefined || !workspace || workspace.stale || savingObject)
      return;
    const prompt = importedObjectPrompt(source.object, id, frameIndex);
    if (!prompt) return;
    const item: ConfirmedSegmentationObject = {
      object_id: id,
      name: source.object.name,
      target: source.object.target,
      prompts: [prompt],
      corrections: [],
    };
    if (!beginObject(id, item, withObjectEdit(confirmed, item, id))) return;
    setPanel("instruction");
    setMessage(
      `'${source.label}'을(를) 새 객체 ${id}로 가져왔습니다. Instruction "${prompt.text}"로 이 카메라에서 후보를 찾은 뒤 저장하세요.`,
    );
  }

  /**
   * A copy of the saved object `source` as a new object: added only, on 저장.
   * Its chosen candidates and confirmed masks stay with the original.
   */
  function duplicateSavedObject(source: ConfirmedSegmentationObject) {
    const id = newObjectId;
    if (id === undefined) {
      setMessage("객체는 카메라마다 32개까지입니다.");
      return;
    }
    if (!workspace || workspace.stale || savingObject) return;
    const item = duplicateObject(source, id);
    if (!item || !beginObject(id, item, withObjectEdit(confirmed, item, id)))
      return;
    setMessage(
      item.prompts.some((p) => p.text)
        ? `'${source.name}'을(를) 새 객체 ${id}로 복제했습니다. 고른 후보와 확정 마스크는 복제하지 않으니 이 객체의 후보를 다시 찾아 고른 뒤 저장하세요.`
        : `'${source.name}'을(를) 새 객체 ${id}로 복제했습니다. 확정 마스크는 복제하지 않습니다. 고친 뒤 저장해야 추가됩니다.`,
    );
  }

  /** Save the object being edited; false when it was not saved. */
  async function saveObject(): Promise<boolean> {
    // One save at a time: a second press while one runs is ignored (also
    // one that comes before the button shows it is saving).
    if (saveRunning.current) return false;
    const isNew = !objectList.some((o) => o.object_id === objectId);
    // The second press of a double click that the save's opened next
    // object would refuse ("add hints") over the save's notice: ignored.
    if (
      isRepeatedSavePress({
        isNew,
        dirty,
        openedBySaveAt:
          nextOpened.current?.id === objectId ? nextOpened.current.at : null,
        now: performance.now(),
      })
    )
      return false;
    saveRunning.current = true;
    try {
      return await saveOpenObject(isNew);
    } finally {
      saveRunning.current = false;
    }
  }

  async function saveOpenObject(isNew: boolean): Promise<boolean> {
    if (robotObject) {
      setMessage(
        keepObject
          ? "YOLO 보존 모델 객체는 수정할 수 없습니다. 틀린 곳은 남길·제거할 객체를 더해 고치세요."
          : "로봇 몸체 객체는 위의 '로봇 몸체 마스크 포함' 체크박스에서 관리합니다.",
      );
      return false;
    }
    const anchored = draft.prompts.some(
      (p) => (p.object_id ?? 1) === objectId && !!p.anchor_sha256,
    );
    if (
      !anchored &&
      draft.prompts.some(
        (p) =>
          (p.object_id ?? 1) === objectId &&
          p.text &&
          !p.selected_candidates?.length,
      )
    ) {
      setMessage("Instruction 후보를 찾고 저장할 후보를 선택하세요.");
      return false;
    }
    if (!draftHasObject(draft, objectId)) {
      setMessage("객체에 Instruction·Point·Box·Brush 지시를 추가하세요.");
      return false;
    }
    const item: ConfirmedSegmentationObject = {
      object_id: objectId,
      name: objectName.trim(),
      target,
      prompts: draft.prompts
        .filter((p) => (p.object_id ?? 1) === objectId)
        .map((p) => ({ ...p, object_id: objectId }))
        .sort((a, b) => Number(!!b.text) - Number(!!a.text)),
      corrections: draft.corrections
        .filter((p) => (p.object_id ?? 1) === objectId)
        .map((p) => ({ ...p, object_id: objectId })),
    };
    // Editing an existing object stays on it; only a newly added object moves
    // on to a fresh "객체 N" so the saved name is never shown as replaced.
    const nextId = newObjectAfter(objectList, objectId);
    const saved = await persistObjects(
      [...objectList.filter((o) => o.object_id !== objectId), item],
      isNew,
    );
    if (saved) {
      if (isNew && nextId !== undefined)
        nextOpened.current = { id: nextId, at: performance.now() };
      forgetStoredEdit(objectId);
      onObjectSaved?.(item);
    }
    return saved;
  }

  /**
   * Open object `id` for editing (`opened`: the draft to open it with, e.g. a
   * resumed browser copy). False when the user kept the current edit.
   */
  function beginObject(
    id: number,
    item?: ConfirmedSegmentationObject,
    opened: SegmentationDraft = confirmed,
  ): boolean {
    if (dirty) {
      // Held by the editor's guard, then "저장하지 않고 계속": the edit stays
      // in this browser to resume (the dialog says so). A path the guard
      // does not hold still asks here.
      if (isReplayingLeave()) keepStoredEdit();
      else {
        if (!window.confirm(DISCARD_EDIT)) return false;
        forgetStoredEdit(objectId);
      }
    }
    setCandidateSample(null);
    setChosenMember("");
    setDraft(opened);
    setObjectId(id);
    setObjectName(item?.name ?? `객체 ${id}`);
    setObjectTargets({ [id]: item?.target ?? "protect" });
    setEditingObject(true);
    const semantic = item?.prompts.find((p) => p.text);
    const reference = semantic?.selected_candidates?.[0];
    const generation = ++candidateGeneration.current;
    if (reference && semantic) {
      setFrameIndex(semantic.frame_index);
      const showSample = (result: SegmentationSampleResult) =>
        setCandidateSample({
          ...result,
          selection_signature: candidateGuidanceSignature(
            opened,
            id,
            semantic.frame_index,
          ),
        });
      // A finished sample never changes: one seen in this page is reused.
      const kept = keptSampleResult(reference.sample_id);
      if (kept) showSample(kept);
      else
        void getJob(reference.sample_id)
          .then((job) => {
            if (
              !mountedRef.current ||
              generation !== candidateGeneration.current
            )
              return;
            if (
              job.status === "succeeded" &&
              job.result?.result_type === "segmentation.sample"
            ) {
              const result = job.result as unknown as SegmentationSampleResult;
              keepSampleResult(result);
              showSample(result);
            }
          })
          .catch((error) => {
            if (mountedRef.current)
              showFailure(errorText(error), setMessage, setShownFailure);
          });
    } else if (item) {
      // Go to where the object's hints are, unless this frame has one.
      const frames = objectHintFrames(item).get(id) ?? [];
      if (frames.length && !frames.includes(frameIndex))
        setFrameIndex(frames[0]);
    }
    return true;
  }

  return {
    resumeStoredEdit,
    restoreDeletedObject,
    importObject,
    duplicateSavedObject,
    saveObject,
    beginObject,
  };
}

/** The object a save of new object `id` opens next (the first free id). */
function newObjectAfter(
  objects: readonly ConfirmedSegmentationObject[],
  id: number,
): number | undefined {
  return Array.from({ length: 32 }, (_, i) => i + 1).find(
    (next) => next !== id && !objects.some((o) => o.object_id === next),
  );
}
