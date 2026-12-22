"use client";

import { type RefObject, useLayoutEffect } from "react";

/**
 * Where the frame column's own part ends (its frame tools row and the
 * column's padding under it), measured from the top of the object column,
 * or null when the tools row is not there yet.
 */
export function frameColumnEnd(
  toolsBottom: number | null,
  inspectorTop: number,
  paddingBottom: number,
): number | null {
  if (toolsBottom === null) return null;
  return Math.max(0, Math.round(toolsBottom - inspectorTop + paddingBottom));
}

/**
 * Side by side, the object column's scroll box ends where the frame column's
 * tools row does (--seg-frame-end on the object column). What the frame
 * column shows below that (a sample result) makes the page longer, not the
 * object column's box: 저장·취소 at its foot stay where they were, in the
 * window. The stacked layout does not read the value.
 */
export function useFrameColumnEnd(
  canvas: RefObject<HTMLElement | null>,
  inspector: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const column = canvas.current;
    const objects = inspector.current;
    if (!column || !objects || typeof ResizeObserver === "undefined") return;
    const publish = () => {
      const tools = column.querySelector<HTMLElement>(
        ":scope > .segmentation-canvas-tools",
      );
      const end = frameColumnEnd(
        tools ? tools.getBoundingClientRect().bottom : null,
        objects.getBoundingClientRect().top,
        parseFloat(getComputedStyle(column).paddingBottom) || 0,
      );
      if (end === null) objects.style.removeProperty("--seg-frame-end");
      else objects.style.setProperty("--seg-frame-end", `${end}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(column);
    observer.observe(objects);
    for (const child of Array.from(column.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [canvas, inspector]);
}
