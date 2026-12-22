"use client";

import React, { useState, useMemo, useCallback } from "react";
import { useFlaggedEpisodes } from "@/context/flagged-episodes-context";
import { FlagAllBtn, FlagBtn } from "./flag-buttons";
import { AnalysisLoadError } from "./analysis-load-error";
import type {
  CrossEpisodeVarianceData,
  LowMovementEpisode,
  EpisodeLengthStats,
  EpisodeLengthInfo,
} from "@/app/[org]/[dataset]/[episode]/fetch-data";
import {
  ActionVelocitySection,
  FullscreenWrapper,
} from "@/components/action-insights-panel";
import { MAX_CROSS_EPISODE_SAMPLE } from "@/app/[org]/[dataset]/[episode]/fetch-data";
import { parseEpisodeRanges } from "@/lib/viewer-episodes";

// ─── Lowest-Movement Episodes ────────────────────────────────────

function LowMovementSection({ episodes }: { episodes: LowMovementEpisode[] }) {
  if (episodes.length === 0) return null;
  const maxMovement = Math.max(...episodes.map((e) => e.totalMovement), 1e-10);

  return (
    <div className="panel p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-slate-200">
          움직임이 가장 적은 에피소드
        </h3>
        <FlagAllBtn ids={episodes.map((e) => e.episodeIndex)} />
      </div>
      <p className="text-xs text-slate-400">
        데이터셋 표본에서 프레임당 평균 Action 변화가 가장 작은 에피소드입니다.
        값이 아주 작으면 로봇이 멈춰 있었거나 에피소드가 잘못 녹화되었을 수
        있습니다.
      </p>
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}
      >
        {episodes.map((ep) => (
          <div
            key={ep.episodeIndex}
            className="bg-[var(--surface-1)] rounded-md px-3 py-2 flex items-center gap-3"
          >
            <FlagBtn id={ep.episodeIndex} />
            <span className="text-xs text-slate-300 font-medium shrink-0">
              에피소드 {ep.episodeIndex}
            </span>
            <div className="flex-1 min-w-0">
              <div className="h-1.5 bg-[var(--track)] rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.max(2, (ep.totalMovement / maxMovement) * 100)}%`,
                    // red, yellow and green of the series palette
                    background:
                      ep.totalMovement / maxMovement < 0.15
                        ? "var(--chart-series-4)"
                        : ep.totalMovement / maxMovement < 0.4
                          ? "var(--chart-series-6)"
                          : "var(--chart-series-3)",
                  }}
                />
              </div>
            </div>
            <span className="text-xs text-slate-500 tabular-nums shrink-0">
              {ep.totalMovement.toFixed(2)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Episode Length Filter ────────────────────────────────────────

function EpisodeLengthFilter({ episodes }: { episodes: EpisodeLengthInfo[] }) {
  const { addMany } = useFlaggedEpisodes();
  const globalMin = useMemo(
    () => Math.min(...episodes.map((e) => e.lengthSeconds)),
    [episodes],
  );
  const globalMax = useMemo(
    () => Math.max(...episodes.map((e) => e.lengthSeconds)),
    [episodes],
  );

  const [rangeMin, setRangeMin] = useState(globalMin);
  const [rangeMax, setRangeMax] = useState(globalMax);

  const outsideIds = useMemo(
    () =>
      episodes
        .filter((e) => e.lengthSeconds < rangeMin || e.lengthSeconds > rangeMax)
        .map((e) => e.episodeIndex)
        .sort((a, b) => a - b),
    [episodes, rangeMin, rangeMax],
  );

  const rangeChanged = rangeMin > globalMin || rangeMax < globalMax;
  const step =
    Math.max(0.01, Math.round((globalMax - globalMin) * 0.001 * 100) / 100) ||
    0.01;

  return (
    <div className="panel p-5 space-y-4">
      <h3 className="text-sm font-semibold text-slate-200">
        길이 범위로 검토 표시
      </h3>

      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span className="tabular-nums">{rangeMin.toFixed(1)}s</span>
          <span className="tabular-nums">{rangeMax.toFixed(1)}s</span>
        </div>
        <div className="episode-length-range">
          <div className="absolute top-1/2 -translate-y-1/2 left-0 right-0 h-1 rounded-full bg-[var(--track)]" />
          <div
            className="absolute top-1/2 -translate-y-1/2 h-1 rounded-full bg-cyan-500"
            style={{
              left: `${((rangeMin - globalMin) / (globalMax - globalMin || 1)) * 100}%`,
              right: `${100 - ((rangeMax - globalMin) / (globalMax - globalMin || 1)) * 100}%`,
            }}
          />
          <input
            type="range"
            min={globalMin}
            max={globalMax}
            step={step}
            value={rangeMin}
            onChange={(e) =>
              setRangeMin(Math.min(Number(e.target.value), rangeMax))
            }
            aria-label="최소 길이 (초)"
          />
          <input
            type="range"
            min={globalMin}
            max={globalMax}
            step={step}
            value={rangeMax}
            onChange={(e) =>
              setRangeMax(Math.max(Number(e.target.value), rangeMin))
            }
            aria-label="최대 길이 (초)"
          />
        </div>
      </div>

      {rangeChanged && (
        <div className="flex items-center justify-between">
          <span className="text-xs text-slate-400">
            범위 밖 에피소드 {outsideIds.length}개
          </span>
          {outsideIds.length > 0 && (
            <button
              type="button"
              onClick={() => addMany(outsideIds)}
              className="workbench-button workbench-button--primary"
            >
              범위 밖 {outsideIds.length}개 검토 표시
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Episode number ranges ───────────────────────────────────────

// A library dataset's Flags belong to a user; with none selected the change
// is refused and nothing changes.
const FLAG_REFUSED_TEXT =
  "사용자를 선택하지 않아 검토 표시를 바꾸지 않았습니다. 라이브러리에서 사용자를 먼저 선택하세요.";

function EpisodeRangeFlags({ totalEpisodes }: { totalEpisodes: number }) {
  const { flagged, addMany, removeMany } = useFlaggedEpisodes();
  const [text, setText] = useState("");
  const [message, setMessage] = useState<{
    error: boolean;
    text: string;
  } | null>(null);

  const apply = (flag: boolean) => {
    const parsed = parseEpisodeRanges(text, totalEpisodes);
    if ("error" in parsed) {
      setMessage({ error: true, text: parsed.error });
      return;
    }
    const changed = parsed.episodes.filter(
      (episode) => flagged.has(episode) !== flag,
    ).length;
    if (!(flag ? addMany : removeMany)(parsed.episodes)) {
      setMessage({ error: true, text: FLAG_REFUSED_TEXT });
      return;
    }
    setMessage({
      error: false,
      text: `범위 ${parsed.episodes.length}개 중 ${changed}개 ${flag ? "검토 표시 추가" : "검토 표시 해제"}`,
    });
  };

  return (
    <div className="panel p-5 space-y-3">
      <h3 className="text-sm font-semibold text-slate-200">
        번호 범위로 검토 표시
      </h3>
      <p className="text-xs text-slate-400">
        쉼표나 공백으로 나눠 입력합니다. 예: 0-99, 150, 200~210 · 번호는 0–
        {totalEpisodes - 1}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") apply(true);
          }}
          aria-label="검토 표시를 바꿀 에피소드 번호와 범위"
          placeholder="0-99, 150"
          className="workbench-input min-w-[192px] flex-1"
        />
        <button
          type="button"
          onClick={() => apply(true)}
          className="workbench-button workbench-button--primary"
        >
          검토 표시 추가
        </button>
        <button
          type="button"
          onClick={() => apply(false)}
          className="workbench-button"
        >
          검토 표시 해제
        </button>
      </div>
      {message && (
        <p
          role={message.error ? "alert" : "status"}
          className={`text-xs ${message.error ? "text-red-300" : "text-slate-400"}`}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}

// ─── Main Filtering Panel ────────────────────────────────────────

interface FilteringPanelProps {
  repoId: string;
  totalEpisodes: number;
  /** LeRobot CLI delete commands; hidden for library datasets. */
  showCliCommands: boolean;
  crossEpisodeData: CrossEpisodeVarianceData | null;
  crossEpisodeLoading: boolean;
  /** Why the dataset sample could not be read; null when it was. */
  crossEpisodeError?: string | null;
  onRetryCrossEpisode?: () => void;
  episodeLengthStats: EpisodeLengthStats | null;
  /** Why the episode lengths could not be read; null when they were. */
  episodeLengthError?: string | null;
  onRetryEpisodeLengths?: () => void;
  flatChartData: Record<string, number>[];
  onViewFlaggedEpisodes?: () => void;
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

function FlaggedIdsCopyBar({
  repoId,
  showCliCommands,
  onViewEpisodes,
  onCleared,
}: {
  repoId: string;
  showCliCommands: boolean;
  onViewEpisodes?: () => void;
  /** The list as it was before 전체 해제. */
  onCleared: (previous: number[]) => void;
}) {
  const { flagged, count, clear } = useFlaggedEpisodes();
  const [copied, setCopied] = useState(false);

  const ids = useMemo(() => [...flagged].sort((a, b) => a - b), [flagged]);
  const idStr = ids.join(", ");

  const handleCopy = useCallback(() => {
    void copyText(idStr);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [idStr]);

  const handleClear = () => {
    if (
      !window.confirm(
        `검토 표시 ${count}개를 모두 해제할까요?\n직전 목록은 클립보드에 복사되고, 해제한 뒤에도 이 화면에서 되돌릴 수 있습니다.`,
      )
    )
      return;
    if (clear()) onCleared(ids);
  };

  if (count === 0) return null;

  return (
    <div className="rounded-lg border border-flag/30 bg-[var(--surface-0)] p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-flag">
          검토 표시한 에피소드
          <span className="text-xs text-slate-500 ml-2 font-normal">
            ({count})
          </span>
        </h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="episode-text-button text-xs text-slate-400 hover:text-slate-200 transition-colors flex items-center gap-1"
            title="에피소드 번호 복사"
          >
            {copied ? (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                className="text-green-400"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
            복사
          </button>
          <button
            type="button"
            onClick={handleClear}
            className="episode-text-button text-xs text-slate-500 hover:text-red-400 transition-colors"
          >
            전체 해제
          </button>
        </div>
      </div>
      <p className="text-xs text-slate-300 tabular-nums leading-relaxed max-h-20 overflow-y-auto">
        {idStr}
      </p>
      {onViewEpisodes && (
        <button
          type="button"
          onClick={onViewEpisodes}
          className="workbench-button w-full"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
            <line x1="4" y1="22" x2="4" y2="15" />
          </svg>
          검토 표시한 에피소드 보기
        </button>
      )}
      {showCliCommands && (
        <div className="bg-[var(--surface-1)] rounded-md px-3 py-2 border border-white/10 space-y-2.5">
          <p className="text-xs text-slate-400">
            <a
              href="https://github.com/huggingface/lerobot"
              target="_blank"
              rel="noopener noreferrer"
              className="text-cyan-300 underline"
            >
              LeRobot CLI
            </a>{" "}
            — 검토 표시한 에피소드 삭제:
          </p>
          <pre className="text-xs text-slate-300 bg-[var(--bg)] rounded-md px-2 py-1.5 overflow-x-auto select-all">{`# 에피소드 삭제 (원본 데이터셋을 바꿉니다)\nlerobot-edit-dataset \\\n    --repo_id ${repoId} \\\n    --operation.type delete_episodes \\\n    --operation.episode_indices "[${ids.join(", ")}]"`}</pre>
          <pre className="text-xs text-slate-300 bg-[var(--bg)] rounded-md px-2 py-1.5 overflow-x-auto select-all">{`# 에피소드를 지운 새 데이터셋으로 저장 (원본은 그대로)\nlerobot-edit-dataset \\\n    --repo_id ${repoId} \\\n    --new_repo_id ${repoId}_filtered \\\n    --operation.type delete_episodes \\\n    --operation.episode_indices "[${ids.join(", ")}]"`}</pre>
        </div>
      )}
    </div>
  );
}

/** The Flag list as it was before 전체 해제, to copy or put back. */
function ClearedFlagsNotice({
  previous,
  copied,
  onDismiss,
}: {
  previous: number[];
  /** Whether the list reached the clipboard; null while trying. */
  copied: boolean | null;
  onDismiss: () => void;
}) {
  const { addMany } = useFlaggedEpisodes();
  const idStr = previous.join(", ");
  return (
    <div className="panel p-4 space-y-2" role="status">
      <p className="text-xs text-slate-300">
        직전 검토 표시 {previous.length}개를 해제했습니다.
        {copied === true && " 목록을 클립보드에 복사했습니다."}
        {copied === false &&
          " 클립보드에 복사하지 못했습니다. 아래 목록을 직접 복사하세요."}
      </p>
      <p className="text-xs text-slate-400 tabular-nums leading-relaxed max-h-20 overflow-y-auto">
        {idStr}
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => void copyText(idStr)}
          className="episode-text-button text-xs text-slate-400 hover:text-slate-200 transition-colors"
        >
          다시 복사
        </button>
        <button
          type="button"
          onClick={() => {
            // A refused change keeps this list on screen to try again.
            if (addMany(previous)) onDismiss();
          }}
          className="episode-text-button text-xs text-cyan-300 hover:text-cyan-200 transition-colors"
        >
          되돌리기
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="episode-text-button text-xs text-slate-500 hover:text-slate-300 transition-colors"
        >
          닫기
        </button>
      </div>
    </div>
  );
}

function FilteringPanel({
  repoId,
  totalEpisodes,
  showCliCommands,
  crossEpisodeData,
  crossEpisodeLoading,
  crossEpisodeError = null,
  onRetryCrossEpisode,
  episodeLengthStats,
  episodeLengthError = null,
  onRetryEpisodeLengths,
  flatChartData,
  onViewFlaggedEpisodes,
}: FilteringPanelProps) {
  const [cleared, setCleared] = useState<{
    ids: number[];
    copied: boolean | null;
  } | null>(null);
  const handleCleared = (ids: number[]) => {
    setCleared({ ids, copied: null });
    void copyText(ids.join(", ")).then((copied) =>
      setCleared((current) =>
        current?.ids === ids ? { ...current, copied } : current,
      ),
    );
  };
  return (
    <div className="max-w-5xl mx-auto py-6 space-y-8">
      <div>
        <h2 className="text-xl font-bold text-slate-100">선별</h2>
        <p className="text-sm text-[var(--on-glass-2)] mt-1">
          {showCliCommands
            ? "지울 문제 에피소드를 찾아 검토 표시를 합니다. 검토 표시한 에피소드는 에피소드 목록에 보이고 CLI 명령으로 내보낼 수 있습니다."
            : "문제가 있는 에피소드에 검토 표시(Flag)를 답니다. 검토 표시는 서버에 저장되고 선별·가공 Recipe의 ‘Flag만’·‘Flag 제외’ 선택에 쓰입니다."}
        </p>
      </div>

      {cleared && (
        <ClearedFlagsNotice
          previous={cleared.ids}
          copied={cleared.copied}
          onDismiss={() => setCleared(null)}
        />
      )}

      <FlaggedIdsCopyBar
        repoId={repoId}
        showCliCommands={showCliCommands}
        onViewEpisodes={onViewFlaggedEpisodes}
        onCleared={handleCleared}
      />

      <EpisodeRangeFlags totalEpisodes={totalEpisodes} />

      {episodeLengthStats?.allEpisodeLengths && (
        <EpisodeLengthFilter episodes={episodeLengthStats.allEpisodeLengths} />
      )}
      {!episodeLengthStats && episodeLengthError && (
        <AnalysisLoadError
          label="에피소드 길이 통계"
          message={episodeLengthError}
          onRetry={onRetryEpisodeLengths}
        />
      )}
      {!crossEpisodeData && crossEpisodeError && !crossEpisodeLoading && (
        <AnalysisLoadError
          label="데이터셋 표본 통계"
          message={crossEpisodeError}
          onRetry={onRetryCrossEpisode}
        />
      )}

      {crossEpisodeLoading && (
        <div className="panel p-5">
          <div className="flex items-center gap-2 text-slate-400 text-sm py-4 justify-center">
            <svg
              className="animate-spin h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            데이터셋 표본(최대 {MAX_CROSS_EPISODE_SAMPLE}개 에피소드)을 불러오는
            중…
          </div>
        </div>
      )}

      {crossEpisodeData?.lowMovementEpisodes && (
        <LowMovementSection episodes={crossEpisodeData.lowMovementEpisodes} />
      )}

      <FullscreenWrapper>
        <ActionVelocitySection
          data={flatChartData}
          agg={crossEpisodeData?.aggVelocity}
          numEpisodes={crossEpisodeData?.numEpisodes}
          jerkyEpisodes={crossEpisodeData?.jerkyEpisodes}
        />
      </FullscreenWrapper>
    </div>
  );
}

export default FilteringPanel;
