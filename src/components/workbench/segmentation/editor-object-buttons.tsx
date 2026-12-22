"use client";

import type { Dispatch, ReactNode, SetStateAction } from "react";
import type {
  ConfirmedSegmentationObject,
  SegmentationTarget,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import {
  workspaceUsageText,
  type SegmentationDraft,
  type workspaceUsage,
  type workspaceUsageLevel,
} from "@/lib/segmentation-draft";
import type { EditHistory } from "./edit-history";
import { DISCARD_EDIT, type PersistObjects } from "./editor-support";
import type { WorkspaceConflict } from "./support";

type Props = {
  /** The folded 고급 fields at the end of the totals line (none for the robot body). */
  advanced: ReactNode;
  saveConflict: WorkspaceConflict | null;
  savingObject: boolean;
  reloadSavedObjects: () => Promise<void>;
  usageLevel: ReturnType<typeof workspaceUsageLevel>;
  usage: ReturnType<typeof workspaceUsage>;
  editable: boolean;
  forgetStoredEdit: (id: number) => void;
  objectId: number;
  history: EditHistory<SegmentationDraft>;
  stepHistory: (direction: "undo" | "redo") => void;
  objectList: ConfirmedSegmentationObject[];
  persistObjects: PersistObjects;
  setDeletedObject: Dispatch<
    SetStateAction<ConfirmedSegmentationObject | null>
  >;
  copyableObject: ConfirmedSegmentationObject | undefined;
  workspace: SegmentationWorkspace | null;
  newObjectId: number | undefined;
  duplicateSavedObject: (source: ConfirmedSegmentationObject) => void;
  /** An object is open: the row acts on it (none is shown without one). */
  editingObject: boolean;
};

/**
 * A refused save, the camera's usage against the limits, and the object's
 * buttons other than 저장 and 취소 (those stand at the column's foot:
 * `EditorSaveBar`).
 */
export function EditorObjectButtons({
  advanced,
  saveConflict,
  savingObject,
  reloadSavedObjects,
  usageLevel,
  usage,
  editable,
  forgetStoredEdit,
  objectId,
  history,
  stepHistory,
  objectList,
  persistObjects,
  setDeletedObject,
  copyableObject,
  workspace,
  newObjectId,
  duplicateSavedObject,
  editingObject,
}: Props) {
  return (
    <>
      {saveConflict && (
        <div role="alert" className="segmentation-edit-notice" data-tone="warn">
          <strong>
            {saveConflict === "revision"
              ? "다른 화면(또는 다른 탭)에서 이 에피소드·카메라의 객체가 먼저 저장되어 저장하지 못했습니다."
              : "편집하는 동안 원본 메타정보(meta/info.json)가 바뀌어 저장하지 못했습니다."}
          </strong>{" "}
          편집 중인 객체는 그대로 있습니다. 최신 객체를 불러온 뒤 다시
          저장하세요.
          <div className="segmentation-edit-notice__actions">
            <button
              type="button"
              className="workbench-button workbench-button--primary"
              disabled={savingObject}
              onClick={() => void reloadSavedObjects()}
            >
              내 편집 유지하고 최신 불러오기
            </button>
          </div>
        </div>
      )}
      <div className="segmentation-usage-row">
        <p
          className="segmentation-usage"
          data-level={usageLevel}
          title="서버가 받는 한도입니다. 지시는 객체·프레임마다(Instruction·점·Box), 보정은 객체·프레임의 브러시 굵기·포함/제외마다 하나입니다. 적용(미리보기·일괄 작업)할 때는 브러시만 있는 객체마다 지시가 하나씩 더해집니다."
        >
          이 카메라 객체 합계 · {workspaceUsageText(usage)}
          {usageLevel === "over"
            ? " · 한도를 넘어 저장할 수 없습니다"
            : usageLevel === "apply"
              ? " · 저장은 되지만 적용할 때 지시 한도를 넘습니다(브러시만 있는 객체마다 지시 1개 추가)"
              : usageLevel === "near"
                ? " · 한도에 가깝습니다"
                : ""}
        </p>
        {advanced}
      </div>
      {editingObject && (
        <div className="segmentation-object-actions">
          <button
            type="button"
            className="workbench-button"
            disabled={!editable || history.past.length === 0}
            title="Ctrl+Z · 편집 중인 객체의 마지막 변경(브러시는 한 획)을 되돌립니다"
            onClick={() => stepHistory("undo")}
          >
            되돌리기
          </button>
          <button
            type="button"
            className="workbench-button"
            disabled={!editable || history.future.length === 0}
            title="Ctrl+Shift+Z 또는 Ctrl+Y"
            onClick={() => stepHistory("redo")}
          >
            다시 실행
          </button>
          {/* 객체 복제, then 객체 삭제 at the row's end. */}
          {(copyableObject ||
            objectList.some((item) => item.object_id === objectId)) && (
            <span className="segmentation-object-actions__end">
              {copyableObject && (
                <button
                  type="button"
                  className="workbench-button"
                  disabled={
                    savingObject ||
                    !workspace ||
                    workspace.stale ||
                    newObjectId === undefined
                  }
                  title="저장된 이 객체의 남김/제거·Instruction·힌트를 새 객체로 복사합니다. 원래 객체는 그대로입니다."
                  data-leaves-object-edit="duplicate"
                  onClick={() => duplicateSavedObject(copyableObject)}
                >
                  객체 복제
                </button>
              )}
              {objectList.some((item) => item.object_id === objectId) && (
                <button
                  className="workbench-button workbench-button--danger"
                  disabled={savingObject}
                  onClick={() => {
                    const item = objectList.find(
                      (item) => item.object_id === objectId,
                    );
                    if (
                      item &&
                      window.confirm(
                        `${item.name} 객체를 삭제할까요? 현재 편집 내용도 버려집니다. 삭제 직후에는 되돌릴 수 있습니다.`,
                      )
                    ) {
                      void persistObjects(
                        objectList.filter(
                          (item) => item.object_id !== objectId,
                        ),
                        true,
                      ).then((deleted) => {
                        if (!deleted) return;
                        forgetStoredEdit(item.object_id);
                        setDeletedObject(item);
                      });
                    }
                  }}
                >
                  객체 삭제
                </button>
              )}
            </span>
          )}
        </div>
      )}
      <button
        type="button"
        className="segmentation-link-button"
        disabled={savingObject}
        onClick={() => void reloadSavedObjects()}
      >
        서버에 저장된 객체 다시 불러오기 (편집 중인 객체는 유지)
      </button>
    </>
  );
}

type SaveBarProps = {
  /** Not in object selection: the bar is out of use like the form above. */
  inert?: boolean;
  savingObject: boolean;
  editable: boolean;
  objectName: string;
  fixedWithoutBox: boolean;
  robotObject: boolean;
  saveObject: () => Promise<boolean>;
  dirty: boolean;
  forgetStoredEdit: (id: number) => void;
  objectId: number;
  setDraft: Dispatch<SetStateAction<SegmentationDraft>>;
  confirmed: SegmentationDraft;
  editingObject: boolean;
  setEditingObject: Dispatch<SetStateAction<boolean>>;
  setObjectTargets: Dispatch<
    SetStateAction<Record<number, SegmentationTarget>>
  >;
};

/**
 * 저장 and 취소 at the foot of the object column: what is chosen above them
 * (candidates, points) is saved without scrolling back, however long the
 * list is.
 */
export function EditorSaveBar({
  inert = false,
  savingObject,
  editable,
  objectName,
  fixedWithoutBox,
  robotObject,
  saveObject,
  dirty,
  forgetStoredEdit,
  objectId,
  setDraft,
  confirmed,
  editingObject,
  setEditingObject,
  setObjectTargets,
}: SaveBarProps) {
  return (
    <div className="segmentation-save-bar" inert={inert || undefined}>
      <button
        className="workbench-button workbench-button--primary"
        disabled={
          !editable || !objectName.trim() || fixedWithoutBox || robotObject
        }
        onClick={() => void saveObject()}
      >
        {savingObject ? "저장 중…" : "저장"}
      </button>
      <button
        className="workbench-button"
        disabled={savingObject || !editingObject}
        onClick={() => {
          if (dirty) {
            if (!window.confirm(DISCARD_EDIT)) return;
            forgetStoredEdit(objectId);
          }
          setDraft(confirmed);
          setEditingObject(false);
          setObjectTargets({});
        }}
      >
        취소
      </button>
    </div>
  );
}
