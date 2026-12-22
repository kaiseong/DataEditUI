"use client";

import { useEffect, useState, type CSSProperties } from "react";
import type { SegmentationTarget } from "@/lib/segmentation-api";
import {
  labelAnchor,
  maskBounds,
  maskEdgePath,
  maskFillPath,
  maskFromRgba,
  type MaskBounds,
} from "@/lib/sample-mask-fill";

/** One object of the last sample: where its mask is and how it is drawn. */
export type SampleFill = {
  id: number;
  /** The sample's object-<id>.png (white = the object), same origin. */
  url: string;
  target: SegmentationTarget;
  name: string;
  /** The object open in the object column: outlined and named. */
  current: boolean;
};

/** One object's mask as read: its size, its box and its two paths. */
export type SampleShape = {
  width: number;
  height: number;
  bounds: MaskBounds;
  /** 1 where the pixel is the object (the badges keep off it). */
  mask: Uint8Array;
  fill: string;
  edge: string;
};

/** Fetch and decode one mask PNG (white = inside); null when it cannot be read. */
export async function readMask(
  url: string,
  signal?: AbortSignal,
): Promise<{ mask: Uint8Array; width: number; height: number } | null> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const bitmap = await createImageBitmap(await response.blob());
    try {
      const { width, height } = bitmap;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      const mask = maskFromRgba(
        context.getImageData(0, 0, width, height).data,
        width,
        height,
      );
      return { mask, width, height };
    } finally {
      bitmap.close();
    }
  } catch {
    // A mask that cannot be read draws nothing; nothing is reported.
    return null;
  }
}

/** Fetch and decode one mask; null when it cannot be read or is empty. */
async function loadShape(
  url: string,
  signal: AbortSignal,
): Promise<SampleShape | null> {
  const read = await readMask(url, signal);
  if (!read) return null;
  const { mask, width, height } = read;
  const bounds = maskBounds(mask, width, height);
  if (!bounds) return null;
  return {
    width,
    height,
    bounds,
    mask,
    fill: maskFillPath(mask, width, height),
    edge: maskEdgePath(mask, width, height),
  };
}

/**
 * The masks of the last sample's objects, by object id. Each one is fetched
 * and decoded once per sample; an object whose mask cannot be read or is empty
 * has no entry. The frame holds this, so switching the fills off and on asks
 * for nothing again.
 */
export function useSampleShapes(
  fills: SampleFill[],
): Record<number, SampleShape> {
  const [shapes, setShapes] = useState<Record<number, SampleShape>>({});
  // The sample is part of every address: a new sample is a new list.
  const sources = fills.map((item) => `${item.id} ${item.url}`).join("\n");
  useEffect(() => {
    if (!sources) return;
    const controller = new AbortController();
    void Promise.all(
      sources.split("\n").map(async (line) => {
        const [id, url] = line.split(" ");
        return [Number(id), await loadShape(url, controller.signal)] as const;
      }),
    ).then((loaded) => {
      if (controller.signal.aborted) return;
      const next: Record<number, SampleShape> = {};
      for (const [id, shape] of loaded) if (shape) next[id] = shape;
      setShapes(next);
    });
    return () => {
      controller.abort();
      setShapes({});
    };
  }, [sources]);
  return shapes;
}

/**
 * The last sample's objects over the frame: each one filled in its kind's
 * colour, the open one outlined and named. Sits in the frame's own box (so it
 * follows zoom and scroll), above the frame and under the hints, and takes no
 * pointer events. It is all a sample draws on the frame: a removed area is not
 * darkened.
 */
export function SampleFills({
  fills,
  shapes,
}: {
  fills: SampleFill[];
  shapes: Record<number, SampleShape>;
}) {
  const drawn = fills.flatMap((item) => {
    const shape = shapes[item.id];
    return shape ? [{ ...item, shape }] : [];
  });
  if (!drawn.length) return null;
  const open = drawn.find((item) => item.current);
  const anchor =
    open && labelAnchor(open.shape.bounds, open.shape.width, open.shape.height);
  return (
    <div className="segmentation-canvas-fills" aria-hidden>
      {drawn.map(({ id, target, shape }) => (
        <svg
          key={id}
          data-sample-fill={id}
          data-kind={target}
          viewBox={`0 0 ${shape.width} ${shape.height}`}
          preserveAspectRatio="none"
        >
          <path d={shape.fill} />
        </svg>
      ))}
      {open && anchor && (
        <>
          <svg
            data-sample-outline={open.id}
            data-kind={open.target}
            viewBox={`0 0 ${open.shape.width} ${open.shape.height}`}
            preserveAspectRatio="none"
          >
            {/* A dark halo under the line, like the candidates' outlines. */}
            <path d={open.shape.edge} vectorEffect="non-scaling-stroke" />
            <path d={open.shape.edge} vectorEffect="non-scaling-stroke" />
          </svg>
          <div
            className="segmentation-canvas-fill-label"
            style={
              {
                "--label-x": `${anchor.left}%`,
                "--label-y": `${anchor.top}%`,
              } as CSSProperties
            }
          >
            <span>
              <i className="segmentation-kind" data-kind={open.target} />
              {open.name}
            </span>
          </div>
        </>
      )}
    </div>
  );
}
