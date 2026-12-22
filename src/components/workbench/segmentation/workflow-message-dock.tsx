"use client";

import { useRef, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { LuCircleAlert, LuInfo, LuX } from "react-icons/lu";
import { useLineClearOfRows, useNoticeTimeout } from "./use-notice-placement";

/**
 * The lines kept in view at the bottom: the editor's (its host), then this
 * screen's. They stand above 저장·취소 and the frame's tools row where those
 * are on screen, and a notice closes by itself (a failure stays). While
 * step 1's object column stands beside the frame (`footHost`), this
 * screen's line shows in that column's foot instead, under the editor's.
 */
export function WorkflowMessageDock({
  setEditorMessageHost,
  footHost,
  message,
  shownFailure,
  setMessage,
}: {
  setEditorMessageHost: Dispatch<SetStateAction<HTMLElement | null>>;
  footHost: HTMLElement | null;
  message: string | null;
  shownFailure: string | null;
  setMessage: Dispatch<SetStateAction<string | null>>;
}) {
  const dockRef = useRef<HTMLDivElement>(null);
  useLineClearOfRows(dockRef);
  useNoticeTimeout(message, message === shownFailure, setMessage);
  // A failure and a notice are separate elements: a live region never
  // changes its role.
  const line = message && (
    <div
      key={message === shownFailure ? "failure" : "notice"}
      role={message === shownFailure ? "alert" : "status"}
      className="segmentation-message"
    >
      {message === shownFailure ? (
        <LuCircleAlert aria-hidden />
      ) : (
        <LuInfo aria-hidden />
      )}
      <p>{message}</p>
      <button
        type="button"
        className="icon-button"
        aria-label="안내 닫기"
        onClick={() => setMessage(null)}
      >
        <LuX aria-hidden />
      </button>
    </div>
  );
  return (
    <div
      ref={dockRef}
      className="segmentation-message-dock"
      data-keeps-object-edit
    >
      <div
        ref={setEditorMessageHost}
        className="segmentation-message-dock__editor"
      />
      {line && (footHost ? createPortal(line, footHost) : line)}
    </div>
  );
}
