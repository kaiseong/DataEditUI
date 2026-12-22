"use client";

import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import type { HeldLeave } from "./use-unsaved-edit-guard";

/**
 * Save and go on, go on (the edit stays in this browser), or stay; while a
 * save runs, only stay. It opens over the page, not inside its editor: the
 * editor may be a camera tab that is not shown. A save from here that fails
 * says why here for the same reason.
 */
export function LeaveDialog({
  held,
  camera,
  what,
  failure,
}: {
  held: HeldLeave | null;
  /** The editor's camera. */
  camera: string;
  /** Which episode, camera and object the unsaved edit belongs to. */
  what: string;
  /** Why the editor did not save (its message), shown after a failed save. */
  failure?: string | null;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const open = !!held;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  if (!held) return null;
  // In the workbench shell, which sets the type, word wrapping and button
  // sizes (the dialog is drawn over the page either way).
  const host = document.querySelector(".workbench-shell") ?? document.body;
  return createPortal(
    <dialog
      ref={dialogRef}
      className="profile-dialog segmentation-leave-dialog"
      aria-labelledby={titleId}
      data-keeps-object-edit
      onCancel={(event) => {
        event.preventDefault();
        held.stay();
      }}
    >
      <h2 id={titleId}>
        {held.waiting ? "객체 저장 중" : "저장하지 않은 객체 편집"}
      </h2>
      {!held.waiting && held.saveFailed && (
        <p role="alert" className="segmentation-leave-dialog__failure">
          {failure ? `저장하지 못했습니다: ${failure}` : "저장하지 않았습니다."}
        </p>
      )}
      {held.waiting ? (
        <p role="status">
          {camera}: 객체를 저장 중입니다. 저장이 끝나면 누른 동작을 이어서
          합니다.
        </p>
      ) : (
        <p>
          {what}: 편집 중인 객체를 아직 저장하지 않았습니다. 적용·승인은 저장된
          객체로 합니다. 저장하지 않고 계속해도 이 브라우저에 임시 보관되어, 이
          에피소드·카메라를 다시 열면 이어서 편집할지 묻습니다.
        </p>
      )}
      {!held.waiting && held.others.length > 0 && (
        <p>
          다른 카메라·에피소드에도 저장하지 않은 객체 편집이 있습니다:{" "}
          {held.others.join(", ")}.{" "}
          {held.saveAndGo ? "'저장하고 계속'은 위 객체만 저장합니다. " : ""}
          계속하면 나머지 편집은 저장하지 않은 채 이 브라우저에 임시 보관됩니다.
        </p>
      )}
      <div className="segmentation-leave-dialog__actions">
        {!held.waiting && held.saveAndGo && (
          <button
            type="button"
            className="workbench-button workbench-button--primary"
            onClick={held.saveAndGo}
          >
            저장하고 계속
          </button>
        )}
        {!held.waiting && (
          <button type="button" className="workbench-button" onClick={held.go}>
            저장하지 않고 계속
          </button>
        )}
        <button type="button" className="workbench-button" onClick={held.stay}>
          머물기
        </button>
      </div>
    </dialog>,
    host,
  );
}
