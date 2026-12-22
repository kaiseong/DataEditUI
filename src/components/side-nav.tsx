"use client";

import Link from "next/link";
import React, { useId, useMemo, useState } from "react";
import { useFlaggedEpisodes } from "@/context/flagged-episodes-context";
import { episodeJumpTarget, isPlainLeftClick } from "@/lib/viewer-episodes";

import type { DatasetDisplayInfo } from "@/app/[org]/[dataset]/[episode]/fetch-data";

interface SidebarProps {
  datasetInfo: DatasetDisplayInfo;
  /** Every episode of the dataset, for the number field. */
  episodes: number[];
  /** Episodes with an unsaved annotation draft in this tab. */
  draftEpisodes?: ReadonlySet<number>;
  paginatedEpisodes: number[];
  episodeId: number;
  totalPages: number;
  currentPage: number;
  prevPage: () => void;
  nextPage: () => void;
  showFlaggedOnly: boolean;
  onShowFlaggedOnlyChange: (v: boolean) => void;
  onEpisodeSelect?: (ep: number) => void;
  /** Opens an episode on this page; other clicks follow the link. */
  onEpisodeNavigate?: (ep: number) => void;
}

const NO_DRAFTS: ReadonlySet<number> = new Set();

const Sidebar: React.FC<SidebarProps> = ({
  datasetInfo,
  episodes,
  draftEpisodes = NO_DRAFTS,
  paginatedEpisodes,
  episodeId,
  totalPages,
  currentPage,
  prevPage,
  nextPage,
  showFlaggedOnly,
  onShowFlaggedOnlyChange,
  onEpisodeSelect,
  onEpisodeNavigate,
}) => {
  const [mobileVisible, setMobileVisible] = useState(false);
  const { flagged, count, toggle } = useFlaggedEpisodes();
  const [jumpText, setJumpText] = useState("");
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpId = useId();
  const openEpisode = onEpisodeSelect ?? onEpisodeNavigate;

  const displayEpisodes = useMemo(() => {
    if (!showFlaggedOnly || count === 0) return paginatedEpisodes;
    return [...flagged].sort((a, b) => a - b);
  }, [paginatedEpisodes, showFlaggedOnly, flagged, count]);

  return (
    <div
      className={`episode-sidebar flex z-10 shrink-0 ${mobileVisible ? "is-open" : ""}`}
    >
      {/* A frosted pane (episode-viewer.css): the frost stays put while the
          list inside scrolls. */}
      <div
        className={`episode-sidebar__pane shrink-0 flex-col ${
          mobileVisible ? "flex" : "hidden"
        } md:flex`}
      >
        <nav className="p-4 break-words" aria-label="에피소드 탐색">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-[var(--on-glass-2)] tabular">
            <dt>프레임</dt>
            <dd className="text-[var(--on-glass)]">
              {datasetInfo.total_frames.toLocaleString()}
            </dd>
            <dt>에피소드</dt>
            <dd className="text-[var(--on-glass)]">
              {datasetInfo.total_episodes.toLocaleString()}
            </dd>
            <dt>FPS</dt>
            <dd className="text-[var(--on-glass)]">{datasetInfo.fps}</dd>
          </dl>

          <div className="mt-5 flex items-center justify-between gap-2">
            <p className="text-xs text-[var(--on-glass-2)]">에피소드 목록</p>
            {count > 0 && (
              <button
                type="button"
                onClick={() => onShowFlaggedOnlyChange(!showFlaggedOnly)}
                aria-pressed={showFlaggedOnly}
                title="검토 표시한 에피소드만 보기"
                className={`inline-flex min-h-6 items-center rounded-md border px-2 text-xs transition-colors ${
                  showFlaggedOnly
                    ? "border-flag bg-[var(--surface-0)] text-flag shadow-[0_0_0_1px_var(--surface-0)]"
                    : "border-[var(--border-input)] text-[var(--on-glass-2)] hover:text-[var(--on-glass)]"
                }`}
              >
                ⚑ 검토 표시 · {count}
              </button>
            )}
          </div>

          {showFlaggedOnly && count > 0 && (
            <p className="mt-1 text-xs text-[var(--on-glass-2)]">
              ↑/↓ 키는 검토 표시한 에피소드 사이를 이동합니다.
            </p>
          )}

          {openEpisode && episodes.length > 0 && (
            <form
              className="mt-3 flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const target = episodeJumpTarget(jumpText, episodes);
                if ("error" in target) {
                  setJumpError(target.error);
                  return;
                }
                setJumpError(null);
                setJumpText("");
                setMobileVisible(false);
                openEpisode(target.episode);
              }}
            >
              <label htmlFor={jumpId} className="sr-only">
                에피소드 번호로 이동
              </label>
              <input
                id={jumpId}
                value={jumpText}
                onChange={(event) => {
                  setJumpText(event.target.value);
                  setJumpError(null);
                }}
                inputMode="numeric"
                placeholder={`번호로 이동 (${episodes[0]}–${episodes[episodes.length - 1]})`}
                aria-invalid={Boolean(jumpError)}
                aria-describedby={jumpError ? `${jumpId}-error` : undefined}
                className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-input)] bg-[var(--field)] px-2 text-xs tabular text-ink placeholder:text-[var(--text-faint)]"
              />
              <button type="submit" className="workbench-button shrink-0">
                이동
              </button>
            </form>
          )}
          {jumpError && (
            <p
              id={`${jumpId}-error`}
              role="alert"
              className="mt-1 text-xs text-red-300"
            >
              {jumpError}
            </p>
          )}

          <ul className="mt-3 space-y-px">
            {displayEpisodes.map((episode) => {
              const active = episode === episodeId;
              // 32px rows; the open episode in the selected recipe.
              const itemClass = `group flex min-h-8 items-center justify-between gap-2 rounded-md px-2 text-sm tabular transition-colors ${
                active
                  ? "bg-[var(--surface-2)] text-ink shadow-[inset_0_0_0_1px_var(--accent)] forced-colors:outline forced-colors:outline-1 forced-colors:-outline-offset-1"
                  : "text-[var(--on-glass-2)] hover:bg-[var(--nav-hover)] hover:text-[var(--on-glass)]"
              }`;
              return (
                <li key={episode}>
                  {onEpisodeSelect ? (
                    <div className={itemClass}>
                      <button
                        onClick={() => {
                          setMobileVisible(false);
                          onEpisodeSelect(episode);
                        }}
                        className="flex flex-1 items-center self-stretch text-left"
                      >
                        에피소드 {episode}
                        {draftEpisodes.has(episode) && <DraftMarker />}
                      </button>
                      <button
                        onClick={() => toggle(episode)}
                        className={`inline-grid size-6 shrink-0 place-items-center rounded-md text-xs leading-none transition-colors ${
                          flagged.has(episode)
                            ? "text-flag hover:opacity-80"
                            : "text-[var(--text-muted)] hover:text-flag"
                        }`}
                        title={
                          flagged.has(episode) ? "검토 표시 해제" : "검토 표시"
                        }
                        aria-pressed={flagged.has(episode)}
                        aria-label={`에피소드 ${episode} 검토 표시 ${flagged.has(episode) ? "해제" : "추가"}`}
                      >
                        ⚑
                      </button>
                    </div>
                  ) : (
                    <div className={itemClass}>
                      <Link
                        href={`./episode_${episode}`}
                        // The viewer takes a plain click over (it only changes
                        // the address) and any other click is a browser
                        // navigation: prefetched route data is never used.
                        prefetch={false}
                        onClick={(event) => {
                          setMobileVisible(false);
                          if (onEpisodeNavigate && isPlainLeftClick(event)) {
                            event.preventDefault();
                            onEpisodeNavigate(episode);
                          }
                        }}
                        className="flex flex-1 items-center self-stretch text-left"
                      >
                        에피소드 {episode}
                        {draftEpisodes.has(episode) && <DraftMarker />}
                      </Link>
                      <button
                        onClick={() => toggle(episode)}
                        className={`inline-grid size-6 shrink-0 place-items-center rounded-md text-xs leading-none transition-colors ${
                          flagged.has(episode)
                            ? "text-flag hover:opacity-80"
                            : "text-[var(--text-muted)] hover:text-flag"
                        }`}
                        title={
                          flagged.has(episode) ? "검토 표시 해제" : "검토 표시"
                        }
                        aria-pressed={flagged.has(episode)}
                        aria-label={`에피소드 ${episode} 검토 표시 ${flagged.has(episode) ? "해제" : "추가"}`}
                      >
                        ⚑
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {!showFlaggedOnly && totalPages > 1 && (
            <div className="mt-3 flex items-center gap-2 text-xs text-[var(--on-glass-2)]">
              <button
                onClick={prevPage}
                className="workbench-button"
                disabled={currentPage === 1}
              >
                ‹ 이전
              </button>
              <span className="tabular">
                {currentPage} / {totalPages}
              </span>
              <button
                onClick={nextPage}
                className="workbench-button ml-auto"
                disabled={currentPage === totalPages}
              >
                다음 ›
              </button>
            </div>
          )}
        </nav>
      </div>

      <button
        className="episode-sidebar-toggle mx-1 flex items-center opacity-75 hover:opacity-100 md:hidden"
        onClick={() => setMobileVisible((prev) => !prev)}
        title="에피소드 목록"
        aria-label={mobileVisible ? "에피소드 목록 닫기" : "에피소드 목록 열기"}
        aria-expanded={mobileVisible}
      >
        <div className="h-10 w-1 rounded-full bg-[var(--scrollbar-thumb)]" />
      </button>
    </div>
  );
};

/**
 * An episode whose annotation edits are only in this tab, not saved. Muted
 * text in a dashed box, not amber or orange: those would read as the Flag
 * (⚑, --flag) on the same row.
 */
function DraftMarker() {
  return (
    <span
      className="ml-1.5 rounded-md px-1 text-xs font-medium"
      style={{
        color: "var(--text-muted)",
        border:
          "1px dashed color-mix(in srgb, var(--text-muted) 60%, transparent)",
      }}
      title="저장하지 않은 주석 초안이 이 탭에만 있습니다. 탭을 닫으면 사라집니다."
    >
      초안
    </span>
  );
}

export default Sidebar;
