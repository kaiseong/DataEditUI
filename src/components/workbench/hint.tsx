"use client";

import { useId, useState, type ReactNode } from "react";
import { LuInfo } from "react-icons/lu";

/** Room the open text keeps from the edges of what shows it. */
const EDGE = 8;
/** Where the closed text is laid out to read its width. */
const MEASURE = [
  ["display", "block"],
  ["visibility", "hidden"],
  ["left", "-10000px"],
  ["right", "auto"],
] as const;

/**
 * An explanation kept off the page until asked for: a small button whose text
 * shows on hover and keyboard focus (Escape hides it). Use it for the basis of
 * a number or a rule that matters only to some readers; what everyone must
 * read before acting stays on the page.
 */
export function Hint({
  label = "설명 보기",
  align = "start",
  children,
}: {
  /** What the button explains, for screen readers ("용량 추정 근거"). */
  label?: string;
  /** Which edge of the button the text lines up with. */
  align?: "start" | "end";
  children: ReactNode;
}) {
  const id = useId();
  const [side, setSide] = useState<"bottom" | "top">("bottom");
  // The text opens above when little room is left below, in the window or in
  // the nearest scrolling box (the last rows of a long list), or when a tall
  // text would run past the bottom and more room is left above.
  const place = (button: HTMLElement, height: number) => {
    let floor = window.innerHeight;
    let ceiling = 0;
    for (let box = button.parentElement; box; box = box.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(box).overflowY)) {
        const rect = box.getBoundingClientRect();
        floor = Math.min(floor, rect.bottom);
        ceiling = Math.max(ceiling, rect.top);
      }
    }
    const rect = button.getBoundingClientRect();
    const below = floor - rect.bottom;
    const above = rect.top - ceiling;
    setSide(
      below < 150 || (below < height + 2 * EDGE && above > below)
        ? "top"
        : "bottom",
    );
  };
  // The text stays inside the window, the page beside the rail and every box
  // that clips it: narrowed to that width, then moved off the edge it crosses.
  // It is measured off to the left (where it cannot widen the page) and may
  // open only once placed (data-fit), which is set before it leaves there:
  // going back closed would keep it laid out, unplaced, for its fade.
  const fit = (hint: HTMLElement) => {
    const text = hint.querySelector<HTMLElement>(".workbench-hint__text");
    if (!text) return 0;
    let left = 0;
    let right = document.documentElement.clientWidth;
    for (let box = hint.parentElement; box; box = box.parentElement) {
      if (
        box.tagName === "MAIN" ||
        /auto|scroll|hidden|clip/.test(getComputedStyle(box).overflowX)
      ) {
        const rect = box.getBoundingClientRect();
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
    }
    hint.style.setProperty(
      "--hint-room",
      `${Math.max(0, right - left - 2 * EDGE)}px`,
    );
    for (const [name, value] of MEASURE) text.style.setProperty(name, value);
    const { width, height } = text.getBoundingClientRect();
    const anchor = hint.getBoundingClientRect();
    const start =
      align === "end" ? anchor.right + EDGE - width : anchor.left - EDGE;
    const shift = Math.max(
      left + EDGE - start,
      Math.min(0, right - EDGE - (start + width)),
    );
    hint.style.setProperty("--hint-shift", `${shift}px`);
    hint.dataset.fit = "";
    for (const [name] of MEASURE) text.style.removeProperty(name);
    return height;
  };
  // Every opening (pointer or focus) is placed anew.
  const open = (button: HTMLElement) => {
    const height = button.parentElement ? fit(button.parentElement) : 0;
    place(button, height ?? 0);
  };
  return (
    <span className="workbench-hint" data-align={align} data-side={side}>
      <button
        type="button"
        className="workbench-hint__button"
        aria-label={label}
        aria-describedby={id}
        onPointerEnter={(event) => open(event.currentTarget)}
        onFocus={(event) => open(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.currentTarget.blur();
        }}
      >
        <LuInfo aria-hidden />
      </button>
      <span role="tooltip" id={id} className="workbench-hint__text">
        {children}
      </span>
    </span>
  );
}
