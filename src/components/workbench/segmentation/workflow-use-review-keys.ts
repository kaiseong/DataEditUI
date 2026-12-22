"use client";

import { useEffect, useRef } from "react";
import { rectOnScreen, reviewShortcut } from "@/lib/segmentation-review";
import type { SegmentationStep } from "./stepper";

/**
 * Step 3's review list: [ and ] open the previous and next row through the
 * latest `openAdjacent` while the review editor is on screen, and the open
 * row is scrolled into the list's view.
 * Returns the list's ref.
 */
export function useReviewListKeys(
  openAdjacent: (step: 1 | -1) => void,
  step: SegmentationStep,
  reviewItemId: string | undefined,
) {
  const reviewList = useRef<HTMLDivElement>(null);
  const openAdjacentRef = useRef(openAdjacent);
  useEffect(() => {
    openAdjacentRef.current = openAdjacent;
  });
  useEffect(() => {
    if (step !== 3 || !reviewItemId) return;
    function onKey(event: KeyboardEvent) {
      const action = reviewShortcut(event);
      if (action !== "previous" && action !== "next") return;
      // The review editor scrolled away: the move would happen off screen.
      const editor = document.querySelector("[data-review-editor]");
      if (
        editor &&
        !rectOnScreen(editor.getBoundingClientRect(), {
          width: window.innerWidth,
          height: window.innerHeight,
        })
      )
        return;
      event.preventDefault();
      openAdjacentRef.current(action === "next" ? 1 : -1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, reviewItemId]);
  // The open row is highlighted and scrolled into the list's view.
  useEffect(() => {
    const list = reviewList.current;
    const row = reviewItemId
      ? list?.querySelector<HTMLElement>(`[data-item-id="${reviewItemId}"]`)
      : null;
    if (!list || !row) return;
    const offset =
      row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset > list.clientHeight - row.offsetHeight)
      list.scrollTop += offset - list.clientHeight / 3;
  }, [reviewItemId]);
  return reviewList;
}
