"use client";

import {
  useRef,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  SegmentationPrompt,
  SegmentationTarget,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import {
  addCorrectionPoint,
  clampNormalized,
  MAX_PROMPT_POINTS,
  normalizeSegmentationBox,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { EditDraft, EditPrompt } from "./editor-support";
import type { Tool } from "./support";

/** Whether a press may place a point, start a Box or a brush stroke, or grab a point: the main button only. */
export function placesHint(event: { button: number }): boolean {
  return event.button === 0;
}

/**
 * Drawing on the frame: points, the Box drag, brush strokes and moving a
 * point of the object being edited.
 */
export function useEditorPointer({
  prompt,
  setMessage,
  editCurrentPrompt,
  brushRadius,
  editDraft,
  frameIndex,
  target,
  brushOperation,
  objectId,
  memberCandidate,
  robotObject,
  draft,
  editingObject,
  savingObject,
  workspace,
  memberRequired,
  dragPointRef,
  setMemberAttention,
  showMemberPicker,
  tool,
  setBoxPreview,
}: {
  prompt: SegmentationPrompt;
  setMessage: Dispatch<SetStateAction<string | null>>;
  editCurrentPrompt: EditPrompt;
  brushRadius: number;
  editDraft: EditDraft;
  frameIndex: number;
  target: SegmentationTarget;
  brushOperation: "add" | "erase";
  objectId: number;
  memberCandidate: string;
  robotObject: boolean;
  draft: SegmentationDraft;
  editingObject: boolean;
  savingObject: boolean;
  workspace: SegmentationWorkspace | null;
  memberRequired: boolean;
  dragPointRef: RefObject<number | null>;
  setMemberAttention: Dispatch<SetStateAction<number>>;
  /** Opens the tab that holds the member picker (Labeling). */
  showMemberPicker: () => void;
  tool: Tool;
  setBoxPreview: Dispatch<
    SetStateAction<[number, number, number, number] | null>
  >;
}) {
  /** Counts brush strokes and point drags: each one is one 되돌리기 step. */
  const strokeRef = useRef(0);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastBrushPointRef = useRef<{ x: number; y: number } | null>(null);

  function pointFromEvent(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clampNormalized((event.clientX - rect.left) / rect.width),
      y: clampNormalized((event.clientY - rect.top) / rect.height),
    };
  }

  function addPromptPoint(label: 0 | 1, x: number, y: number) {
    if (prompt.points.length >= MAX_PROMPT_POINTS) {
      setMessage(
        `한 프레임에서 객체 하나에 찍을 수 있는 점은 ${MAX_PROMPT_POINTS}개까지입니다. 필요 없는 점을 지우거나 Box·브러시를 쓰세요.`,
      );
      return;
    }
    editCurrentPrompt((current) => ({
      ...current,
      points: [
        ...current.points,
        { x: clampNormalized(x), y: clampNormalized(y), label },
      ],
    }));
  }

  function addBrushPoint(point: { x: number; y: number }) {
    const previous = lastBrushPointRef.current;
    if (
      previous &&
      Math.hypot(previous.x - point.x, previous.y - point.y) < brushRadius / 2
    ) {
      return;
    }
    lastBrushPointRef.current = point;
    editDraft(
      (current) =>
        addCorrectionPoint(
          current,
          frameIndex,
          target,
          brushRadius,
          point,
          brushOperation,
          objectId,
          memberCandidate || undefined,
        ),
      `stroke:${strokeRef.current}`,
    );
  }

  /** A point of the object being edited was grabbed to move it. */
  function grabPoint(index: number): boolean {
    if (
      robotObject ||
      draft.mode !== "object_selection" ||
      !editingObject ||
      savingObject ||
      !workspace ||
      workspace.stale ||
      memberRequired
    )
      return false;
    dragPointRef.current = index;
    strokeRef.current += 1;
    return true;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    dragPointRef.current = null;
    // Only the main button (a touch or a pen contact is one) draws: a right
    // press opens the browser's menu, a middle press scrolls.
    if (!placesHint(event)) return;
    if (robotObject) return; // the robot body object takes no clicks
    if (
      draft.mode !== "object_selection" ||
      !editingObject ||
      savingObject ||
      !workspace ||
      workspace.stale
    )
      return;
    if (memberRequired) {
      setMessage("먼저 보정할 후보를 선택하세요.");
      // the choice is on the Labeling tab; the picker brings itself into view
      showMemberPicker();
      setMemberAttention((value) => value + 1);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointFromEvent(event);
    if (tool === "box") {
      dragStartRef.current = point;
      setBoxPreview([point.x, point.y, 0, 0]);
    } else if (tool === "brush") {
      lastBrushPointRef.current = null;
      strokeRef.current += 1;
      addBrushPoint(point);
    } else {
      addPromptPoint(tool === "positive" ? 1 : 0, point.x, point.y);
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const point = pointFromEvent(event);
    const dragged = dragPointRef.current;
    if (dragged !== null) {
      editCurrentPrompt(
        (current) => ({
          ...current,
          points: current.points.map((item, index) =>
            index === dragged ? { ...item, x: point.x, y: point.y } : item,
          ),
        }),
        `drag:${strokeRef.current}`,
      );
      return;
    }
    if (tool === "box" && dragStartRef.current) {
      const start = dragStartRef.current;
      setBoxPreview([
        Math.min(start.x, point.x),
        Math.min(start.y, point.y),
        Math.abs(point.x - start.x),
        Math.abs(point.y - start.y),
      ]);
    } else if (tool === "brush") {
      addBrushPoint(point);
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragPointRef.current !== null) {
      dragPointRef.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    if (tool === "box" && dragStartRef.current) {
      const point = pointFromEvent(event);
      const start = dragStartRef.current;
      const completedBox: [number, number, number, number] = [
        Math.min(start.x, point.x),
        Math.min(start.y, point.y),
        Math.abs(point.x - start.x),
        Math.abs(point.y - start.y),
      ];
      if (completedBox[2] >= 0.001 && completedBox[3] >= 0.001) {
        const box = normalizeSegmentationBox(completedBox);
        editCurrentPrompt((current) => ({ ...current, box }));
      }
    }
    dragStartRef.current = null;
    lastBrushPointRef.current = null;
    setBoxPreview(null);
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return { grabPoint, handlePointerDown, handlePointerMove, handlePointerUp };
}
