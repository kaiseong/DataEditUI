"use client";

import { useFlaggedEpisodes } from "@/context/flagged-episodes-context";

/**
 * 검토 표시 (Flag) controls of the analysis panels. One colour on every
 * screen: --flag (text-flag) when flagged, --text-muted when not.
 */
export function FlagIcon({
  size,
  filled = false,
}: {
  size: number;
  filled?: boolean;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
      <line x1="4" y1="22" x2="4" y2="15" />
    </svg>
  );
}

export function FlagBtn({ id }: { id: number }) {
  const { has, toggle } = useFlaggedEpisodes();
  const flagged = has(id);
  return (
    <button
      type="button"
      onClick={() => toggle(id)}
      aria-pressed={flagged}
      aria-label={`에피소드 ${id} 검토 표시 ${flagged ? "해제" : "추가"}`}
      title={flagged ? "검토 표시 해제" : "검토 표시 (Eval 배정 아님)"}
      className={`inline-grid size-6 shrink-0 place-items-center rounded-md transition-colors ${
        flagged
          ? "text-flag hover:opacity-80"
          : "text-[var(--text-muted)] hover:text-flag"
      }`}
    >
      <FlagIcon size={12} filled={flagged} />
    </button>
  );
}

export function FlagAllBtn({ ids, label }: { ids: number[]; label?: string }) {
  const { addMany } = useFlaggedEpisodes();
  return (
    <button
      type="button"
      onClick={() => addMany(ids)}
      className="episode-text-button text-xs text-[var(--text-muted)] hover:text-flag transition-colors flex items-center gap-1"
    >
      <FlagIcon size={10} />
      {label ?? "모두 검토 표시"}
    </button>
  );
}
