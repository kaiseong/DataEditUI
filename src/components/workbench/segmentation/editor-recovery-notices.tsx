"use client";

import type { Dispatch, SetStateAction } from "react";
import type {
  ConfirmedSegmentationObject,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import type { StoredObjectEdit } from "@/lib/segmentation-unsaved";

type Props = {
  storedEdits: StoredObjectEdit[] | null;
  workspace: SegmentationWorkspace | null;
  objectList: ConfirmedSegmentationObject[];
  savingObject: boolean;
  resumeStoredEdit: (edit: StoredObjectEdit) => void;
  forgetStoredEdit: (id: number) => void;
  deletedObject: ConfirmedSegmentationObject | null;
  restoreDeletedObject: () => Promise<void>;
  setDeletedObject: Dispatch<
    SetStateAction<ConfirmedSegmentationObject | null>
  >;
};

/** Unsaved edits kept in this browser to resume, and the object just deleted to bring back. */
export function EditorRecoveryNotices({
  storedEdits,
  workspace,
  objectList,
  savingObject,
  resumeStoredEdit,
  forgetStoredEdit,
  deletedObject,
  restoreDeletedObject,
  setDeletedObject,
}: Props) {
  return (
    <>
      {!!storedEdits?.length && workspace && !workspace.stale && (
        <div className="segmentation-edit-notice" role="status">
          <strong>
            저장하지 않은 객체 편집이 이 브라우저에 임시 보관되어 있습니다.
          </strong>
          <ul className="segmentation-stored-edits">
            {storedEdits.map((edit) => (
              <li key={edit.object_id}>
                <span>
                  <b>{edit.name.trim() || `객체 ${edit.object_id}`}</b> (객체{" "}
                  {edit.object_id}) ·{" "}
                  {new Date(edit.saved_at).toLocaleString("ko-KR", {
                    month: "numeric",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  {edit.base_revision !== workspace.revision &&
                  objectList.some((o) => o.object_id === edit.object_id)
                    ? " · 그 뒤 서버의 객체가 다시 저장됨"
                    : ""}
                </span>
                <button
                  type="button"
                  className="workbench-button workbench-button--primary"
                  disabled={savingObject}
                  data-leaves-object-edit
                  onClick={() => resumeStoredEdit(edit)}
                >
                  이어서 편집
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={savingObject}
                  onClick={() => {
                    if (
                      window.confirm(
                        `임시 보관한 '${edit.name.trim() || `객체 ${edit.object_id}`}' 편집을 버릴까요? 서버에 저장된 객체는 그대로입니다.`,
                      )
                    )
                      forgetStoredEdit(edit.object_id);
                  }}
                >
                  버리기
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {deletedObject && (
        <div className="segmentation-edit-notice" role="status">
          <span>
            &apos;{deletedObject.name}&apos; 객체를 삭제했습니다. 삭제 전 객체는
            서버 이력에도 남아 있습니다.
          </span>
          <div className="segmentation-edit-notice__actions">
            <button
              type="button"
              className="workbench-button"
              disabled={
                savingObject ||
                !workspace ||
                workspace.stale ||
                objectList.some((o) => o.object_id === deletedObject.object_id)
              }
              title={
                objectList.some((o) => o.object_id === deletedObject.object_id)
                  ? `객체 ${deletedObject.object_id} 번호를 다른 객체가 쓰고 있어 되돌릴 수 없습니다.`
                  : undefined
              }
              onClick={() => void restoreDeletedObject()}
            >
              삭제 되돌리기
            </button>
            <button
              type="button"
              className="workbench-button"
              onClick={() => setDeletedObject(null)}
            >
              닫기
            </button>
          </div>
        </div>
      )}
    </>
  );
}
