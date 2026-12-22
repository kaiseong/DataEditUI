"use client";

import { useState } from "react";
import { LuEye } from "react-icons/lu";
import { useHiddenList } from "@/context/viewer-preferences-context";

/** 「숨긴 영상 · N」: the hidden cameras, each shown again by a click in its
 *  menu (nothing when no camera is hidden). Above the video row, or in the
 *  3D panel's header when the videos stand beside it (there it takes no
 *  height from their box). */
export function HiddenVideosMenu({
  className,
  align = "left",
}: {
  className?: string;
  /** The button's edge the menu opens from. */
  align?: "left" | "right";
}) {
  const [hiddenVideos, setHiddenVideos] = useHiddenList("cameras");
  const [open, setOpen] = useState(false);
  if (!hiddenVideos.length) return null;
  return (
    <div className={className}>
      <button
        type="button"
        className="workbench-button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <LuEye size={16} /> 숨긴 영상 · {hiddenVideos.length}
      </button>
      {open && (
        // A solid menu: it opens over the camera frames.
        <div
          className={`absolute ${
            align === "right" ? "right-0" : "left-0"
          } mt-1.5 w-max panel-raised p-1.5 z-[var(--z-popover)]`}
        >
          <div className="mb-1 px-2 text-xs text-slate-500">다시 보이기</div>
          {hiddenVideos.map((filename) => (
            <button
              key={filename}
              type="button"
              className="flex min-h-8 w-full items-center px-2 rounded-md text-left text-sm text-slate-300 hover:text-slate-100 hover:bg-[var(--nav-hover)] transition-colors"
              onClick={() =>
                setHiddenVideos((prev) => prev.filter((v) => v !== filename))
              }
            >
              {filename}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
