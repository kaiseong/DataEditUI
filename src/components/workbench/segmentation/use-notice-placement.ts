"use client";

import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";

/** A success notice closes by itself after this long. */
export const NOTICE_MS = 6000;

/** The texts shown as success notices (the newest; a short list). */
const DONE_KEPT = 32;
const doneTexts = new Set<string>();

/**
 * Marks `text` as a success notice ("저장했습니다"): shown on a notice line it
 * closes by itself. Every other notice (a refusal, what to do next, a partial
 * result) and every failure stays until the person closes it.
 */
export function doneNotice(text: string): string {
  doneTexts.delete(text);
  doneTexts.add(text);
  for (const kept of doneTexts) {
    if (doneTexts.size <= DONE_KEPT) break;
    doneTexts.delete(kept);
  }
  return text;
}

/** Whether `message` is a success notice (see doneNotice). */
export function isDoneNotice(message: string | null): boolean {
  return !!message && doneTexts.has(message);
}

/**
 * A success notice closes by itself after NOTICE_MS; any other notice and a
 * failure stay until the person closes them.
 */
export function useNoticeTimeout(
  message: string | null,
  failure: boolean,
  setMessage: Dispatch<SetStateAction<string | null>>,
) {
  const closes = !failure && isDoneNotice(message);
  useEffect(() => {
    if (!message || !closes) return;
    const timer = window.setTimeout(
      () => setMessage((current) => (current === message ? null : current)),
      NOTICE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [message, closes, setMessage]);
}

/**
 * What the lines keep clear of: 저장·취소, the frame's tools row and step
 * 2's 「마스크 N개 생성」 row (a refusal there wraps tall on a phone).
 */
export const KEPT_CLEAR =
  ".segmentation-save-bar, .segmentation-canvas-tools, .segmentation-save-row";
/** The lines' own distance from the window's foot. */
export const LINE_BOTTOM = 12;
/** Space left between a line and a row it keeps clear of. */
export const LINE_GAP = 8;

/**
 * How far above the window's foot a line `height` tall stands (CSS bottom)
 * so that it lies over none of `rows` (their top and bottom in the window,
 * `view` tall): LINE_BOTTOM where it covers none, else just above the
 * highest row it would cover there.
 */
export function lineBottom(
  view: number,
  height: number,
  rows: readonly { top: number; bottom: number }[],
): number {
  let bottom = LINE_BOTTOM;
  // Moving up can bring the line over another row (a stacked page): again.
  for (let round = 0; round <= rows.length; round += 1) {
    const top = view - bottom - height;
    const covered = rows.filter(
      (row) => row.bottom > top - LINE_GAP && row.top < view - bottom,
    );
    const next = Math.max(
      bottom,
      ...covered.map((row) => Math.ceil(view - row.top + LINE_GAP)),
    );
    if (next === bottom) break;
    bottom = next;
  }
  return bottom;
}

/**
 * Keep a line that sticks to the window's foot (`line`) off 저장·취소 and
 * the frame's tools row: where they are on screen it stands above them.
 */
export function useLineClearOfRows(
  line: RefObject<HTMLElement | null>,
  /** Whether the line is rendered now (it is measured from then on). */
  shown = true,
) {
  useLayoutEffect(() => {
    if (!shown) return;
    const element = line.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const place = () => {
      frame = 0;
      const height = element.offsetHeight;
      if (!height) return;
      const view = window.innerHeight;
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>(KEPT_CLEAR),
      )
        .map((row) => row.getBoundingClientRect())
        .filter((box) => box.height > 0 && box.bottom > 0 && box.top < view);
      const bottom = lineBottom(view, height, rows);
      element.style.bottom = bottom === LINE_BOTTOM ? "" : `${bottom}px`;
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(place);
    };
    place();
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    observer.observe(document.documentElement);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [line, shown]);
}

/**
 * Whether the editor shows its object column beside the frame (the wide
 * layout): its scroll box (`scrollBox`, the object column's) is then laid
 * over the column (position absolute); stacked under the frame it flows
 * with the page. A hidden camera tab is read again once it is shown.
 */
export function useSideBySide(
  scrollBox: RefObject<HTMLElement | null>,
): boolean {
  const [side, setSide] = useState(false);
  useLayoutEffect(() => {
    const box = scrollBox.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const check = () =>
      setSide(
        box.getClientRects().length > 0 &&
          getComputedStyle(box).position === "absolute",
      );
    check();
    const observer = new ResizeObserver(check);
    observer.observe(box);
    observer.observe(document.documentElement);
    window.addEventListener("resize", check);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [scrollBox]);
  return side;
}
