"use client";

import { useEffect, useState, type ReactNode } from "react";
import { tabKeyTarget } from "./support";

const TABS = [
  { key: "export", label: "데이터셋 만들기" },
  { key: "keep", label: "YOLO로 전체 적용" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

const STORE_KEY = "datasetui:segmentation-side-tab";

function storedTab(): TabKey | null {
  try {
    const value = window.sessionStorage.getItem(STORE_KEY);
    return TABS.some((tab) => tab.key === value) ? (value as TabKey) : null;
  } catch {
    return null;
  }
}

/**
 * Step 3's side column: what to do with the approved videos. Making the
 * dataset and training a YOLO model on them are separate tasks, one tab each;
 * the hidden one stays mounted (a running training keeps being followed).
 */
export function WorkflowSideTabs({
  exportPanel,
  keepPanel,
}: {
  exportPanel: ReactNode;
  /** Null without a user profile: the export card alone, no tabs. */
  keepPanel: ReactNode | null;
}) {
  const [tab, setTab] = useState<TabKey>("export");
  // The choice survives a reload of the tab (read after hydration).
  useEffect(() => {
    const stored = storedTab();
    if (stored) setTab(stored);
  }, []);
  function choose(next: TabKey) {
    setTab(next);
    try {
      window.sessionStorage.setItem(STORE_KEY, next);
    } catch {
      // Without storage the choice lasts until the page reloads.
    }
  }

  if (!keepPanel)
    return <div className="segmentation-review-side">{exportPanel}</div>;
  const panels: Record<TabKey, ReactNode> = {
    export: exportPanel,
    keep: keepPanel,
  };
  return (
    <div className="segmentation-review-side">
      <div
        className="segmentation-side-tablist"
        role="tablist"
        aria-label="승인한 영상으로 할 일"
        onKeyDown={(event) => {
          const next = tabKeyTarget(
            event.key,
            TABS.findIndex((item) => item.key === tab),
            TABS.length,
          );
          if (next === null) return;
          event.preventDefault();
          choose(TABS[next].key);
          document.getElementById(`side-tab-${TABS[next].key}`)?.focus();
        }}
      >
        {TABS.map((item) => (
          <button
            key={item.key}
            id={`side-tab-${item.key}`}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            aria-controls={`side-panel-${item.key}`}
            tabIndex={tab === item.key ? 0 : -1}
            className="segmentation-camera-tab"
            onClick={() => choose(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {TABS.map((item) => (
        <div
          key={item.key}
          id={`side-panel-${item.key}`}
          role="tabpanel"
          aria-labelledby={`side-tab-${item.key}`}
          hidden={tab !== item.key}
        >
          {panels[item.key]}
        </div>
      ))}
    </div>
  );
}
