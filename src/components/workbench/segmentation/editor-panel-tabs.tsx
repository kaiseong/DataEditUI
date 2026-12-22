"use client";

import type { Dispatch, SetStateAction } from "react";
import type { EditorPanel } from "./support";

type Props = {
  panel: EditorPanel;
  setPanel: Dispatch<SetStateAction<EditorPanel>>;
};

/** The Instruction / Labeling tabs of the object being edited. */
export function EditorPanelTabs({ panel, setPanel }: Props) {
  return (
    // Underline tabs, like the camera tabs: the choice is aria-selected.
    <div
      role="tablist"
      aria-label="분할 지시 방식"
      className="segmentation-editor-tabs"
    >
      {(["instruction", "labeling"] as const).map((tab) => (
        <button
          key={tab}
          role="tab"
          aria-selected={panel === tab}
          className="segmentation-camera-tab"
          onClick={() => setPanel(tab)}
        >
          {tab === "instruction" ? "Instruction" : "Labeling"}
        </button>
      ))}
    </div>
  );
}
