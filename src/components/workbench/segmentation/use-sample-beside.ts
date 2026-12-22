"use client";

import { type RefObject, useLayoutEffect, useState } from "react";

/** The frame column needs this much free width beside the frame's well to show
 * the frame sample's picture there. */
export const SAMPLE_BESIDE_MIN = 240;
/** Beside the frame the picture must keep at least this share of the frame
 * picture's width: a smaller one (a 326px mask beside an 816px frame) says less
 * than the full-size picture below the frame. */
export const SAMPLE_BESIDE_MIN_SHARE = 0.6;
/** Between the frame's well and the picture's (var(--space-3)). */
export const SAMPLE_BESIDE_GAP = 12;
/** A well's padding on each side (data-media-well: var(--space-2)). */
const WELL_PAD = 8;
/** The view buttons' row under the picture and the gap above it, until the
 * row is on screen and measured (one row of 32px buttons). */
export const SAMPLE_CONTROLS_GUESS = 40;

/**
 * Where the frame sample's picture goes: beside the frame when the frame column
 * has at least SAMPLE_BESIDE_MIN of free width beside the frame's well and the
 * picture keeps SAMPLE_BESIDE_MIN_SHARE of the frame picture's width, else
 * below the frame (null). Beside, `width` is the picture's own width: the frame
 * picture's when the free width allows, never wider than the free width (less
 * the gap and the well's padding), and low enough that the picture's well and
 * its buttons under it end where the frame's well does (the frame's tools row
 * runs under both).
 *
 * free: the column's content width right of the frame's well; frameWidth and
 * frameHeight: the frame picture's displayed size (the well without its
 * padding); controls: the buttons' row under the picture with its gap.
 */
export function samplePlacement(
  free: number,
  frameWidth: number,
  frameHeight: number,
  controls: number = SAMPLE_CONTROLS_GUESS,
): { width: number } | null {
  if (free < SAMPLE_BESIDE_MIN || frameWidth <= 0 || frameHeight <= 0)
    return null;
  const byFree = free - SAMPLE_BESIDE_GAP - 2 * WELL_PAD;
  const byHeight = ((frameHeight - controls) * frameWidth) / frameHeight;
  const width = Math.max(0, Math.floor(Math.min(frameWidth, byFree, byHeight)));
  return width >= SAMPLE_BESIDE_MIN_SHARE * frameWidth ? { width } : null;
}

/** The view a new sample opens on: its mask beside the frame (the frame
 * already shows the picture and the fill), its composite below it. */
export function defaultSampleView(beside: boolean): string {
  return beside ? "mask.png" : "composite.png";
}

/** The picture's box beside the frame, in the frame column's coordinates. */
export type SampleBeside = {
  top: number;
  left: number;
  /** The box: from the gap after the frame's well to the column's edge. */
  width: number;
  /** The frame's well height: the two wells' tops and feet line up. */
  height: number;
  /** The picture's own width (samplePlacement). */
  picture: number;
};

function same(a: SampleBeside | null, b: SampleBeside | null) {
  if (!a || !b) return a === b;
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.height === b.height &&
    a.picture === b.picture
  );
}

/**
 * Measures the frame column while a sample is on screen and says where its
 * picture goes (null: below the frame). The column's own boxes are watched (a
 * ResizeObserver, as use-frame-column-end.ts does): the window, the layout and
 * the frame's size move it; the frame's zoom does not (the well keeps its
 * size).
 */
export function useSampleBeside(
  canvas: RefObject<HTMLElement | null>,
  controls: RefObject<HTMLElement | null>,
  active: boolean,
): SampleBeside | null {
  const [place, setPlace] = useState<SampleBeside | null>(null);
  const shown = place !== null;
  useLayoutEffect(() => {
    const column = canvas.current;
    if (!active || !column || typeof ResizeObserver === "undefined") {
      setPlace(null);
      return;
    }
    const measure = () => {
      const well = column.querySelector<HTMLElement>(
        ":scope > .segmentation-frame-well",
      );
      if (!well) {
        setPlace(null);
        return;
      }
      const box = column.getBoundingClientRect();
      const frame = well.getBoundingClientRect();
      const style = getComputedStyle(column);
      // The column's content edge: inside its border and right padding.
      const contentRight =
        box.left +
        column.clientLeft +
        column.clientWidth -
        (parseFloat(style.paddingRight) || 0);
      const free = Math.floor(contentRight - frame.right);
      const row = controls.current;
      const placement = samplePlacement(
        free,
        frame.width - 2 * WELL_PAD,
        frame.height - 2 * WELL_PAD,
        row ? row.offsetHeight + WELL_PAD : SAMPLE_CONTROLS_GUESS,
      );
      const next: SampleBeside | null = placement && {
        // Not rounded: the frame's well can stand on a fraction of a pixel,
        // and the two pictures' tops must match exactly.
        top: frame.top - box.top - column.clientTop,
        left: frame.right - box.left - column.clientLeft + SAMPLE_BESIDE_GAP,
        width: free - SAMPLE_BESIDE_GAP,
        height: frame.height,
        picture: placement.width,
      };
      setPlace((current) => (same(current, next) ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    for (const child of Array.from(column.children)) observer.observe(child);
    if (controls.current) observer.observe(controls.current);
    return () => observer.disconnect();
  }, [canvas, controls, active, shown]);
  return place;
}
