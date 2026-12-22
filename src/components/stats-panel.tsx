"use client";

import type {
  DatasetDisplayInfo,
  EpisodeLengthStats,
  CameraInfo,
} from "@/app/[org]/[dataset]/[episode]/fetch-data";
import { AnalysisLoadError } from "./analysis-load-error";

interface StatsPanelProps {
  datasetInfo: DatasetDisplayInfo;
  episodeLengthStats: EpisodeLengthStats | null;
  loading: boolean;
  /** Why the episode lengths could not be read; null when they were. */
  error?: string | null;
  onRetry?: () => void;
}

function formatTotalTime(totalFrames: number, fps: number): string {
  const totalSec = totalFrames / fps;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  return `${minutes}분`;
}

/** SVG bar chart for the episode-length histogram */
function EpisodeLengthHistogram({
  data,
}: {
  data: { binLabel: string; count: number }[];
}) {
  if (data.length === 0) return null;
  const maxCount = Math.max(...data.map((d) => d.count));
  if (maxCount === 0) return null;

  const totalWidth = 560;
  const gap = Math.max(1, Math.min(3, Math.floor(60 / data.length)));
  const barWidth = Math.max(
    4,
    Math.floor((totalWidth - gap * data.length) / data.length),
  );
  const chartHeight = 150;
  const labelHeight = 30;
  const topPad = 16;
  const svgWidth = data.length * (barWidth + gap);
  const labelStep = Math.max(1, Math.ceil(data.length / 10));

  return (
    <div className="overflow-x-auto">
      <svg
        width={svgWidth}
        height={topPad + chartHeight + labelHeight}
        className="block"
        aria-label="에피소드 길이 분포 히스토그램"
      >
        {data.map((bin, i) => {
          const barH = Math.max(1, (bin.count / maxCount) * chartHeight);
          const x = i * (barWidth + gap);
          const y = topPad + chartHeight - barH;
          return (
            <g key={i}>
              <title>{`${bin.binLabel}s: 에피소드 ${bin.count}개`}</title>
              <rect
                x={x}
                y={y}
                width={barWidth}
                height={barH}
                className="fill-accent/80 hover:fill-accent transition-colors"
                rx={Math.min(2, barWidth / 4)}
              />
              {bin.count > 0 && barWidth >= 8 && (
                <text
                  x={x + barWidth / 2}
                  y={y - 3}
                  textAnchor="middle"
                  className="fill-slate-400"
                  fontSize={Math.min(12, barWidth - 1)}
                >
                  {bin.count}
                </text>
              )}
            </g>
          );
        })}
        {data.map((bin, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === data.length - 1;
          if (!isFirst && !isLast && idx % labelStep !== 0) return null;
          const label = bin.binLabel.split("–")[0];
          return (
            <text
              key={idx}
              x={idx * (barWidth + gap) + barWidth / 2}
              y={topPad + chartHeight + 14}
              textAnchor="middle"
              className="fill-slate-400"
              fontSize={12}
            >
              {label}s
            </text>
          );
        })}
      </svg>
    </div>
  );
}

function Card({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="panel p-4">
      <p className="text-xs text-slate-400">{label}</p>
      <p className="text-xl font-bold tabular-nums mt-1">{value}</p>
    </div>
  );
}

function StatsPanel({
  datasetInfo,
  episodeLengthStats,
  loading,
  error = null,
  onRetry,
}: StatsPanelProps) {
  const els = episodeLengthStats;

  return (
    <div className="max-w-4xl mx-auto py-6 space-y-8">
      <div>
        <h2 className="text-xl text-slate-100">
          <span className="font-bold">데이터셋 통계:</span>{" "}
          <span className="font-normal text-[var(--on-glass-2)]">
            {datasetInfo.displayName ?? datasetInfo.repoId}
          </span>
        </h2>
        <p className="mt-2 text-sm text-[var(--on-glass-2)]">
          전체 데이터셋 메타데이터 ·{" "}
          {datasetInfo.total_episodes.toLocaleString()} 에피소드 /{" "}
          {datasetInfo.total_frames.toLocaleString()} 프레임. 에피소드 보기의
          선택 구간은 적용되지 않습니다.
        </p>
      </div>

      {/* Overview cards */}
      <div className="grid grid-cols-3 gap-4">
        <Card
          label="로봇 종류"
          value={datasetInfo.robot_type ?? "알 수 없음"}
        />
        <Card label="데이터셋 버전" value={datasetInfo.codebase_version} />
        <Card label="Task 수" value={datasetInfo.total_tasks} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card
          label="전체 프레임"
          value={datasetInfo.total_frames.toLocaleString()}
        />
        <Card
          label="전체 에피소드"
          value={datasetInfo.total_episodes.toLocaleString()}
        />
        <Card label="FPS" value={datasetInfo.fps} />
        <Card
          label="전체 녹화 시간"
          value={formatTotalTime(datasetInfo.total_frames, datasetInfo.fps)}
        />
      </div>

      {/* Camera resolutions */}
      {datasetInfo.cameras.length > 0 && (
        <div className="panel p-5">
          <h3 className="text-sm font-semibold text-slate-200 mb-3">
            카메라 해상도
          </h3>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {datasetInfo.cameras.map((cam: CameraInfo) => (
              <div
                key={cam.name}
                className="bg-[var(--surface-1)] rounded-md p-3"
              >
                <p
                  className="text-xs text-slate-400 mb-1 truncate"
                  title={cam.name}
                >
                  {cam.name}
                </p>
                <p className="text-base font-bold tabular-nums">
                  {cam.width}×{cam.height}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Loading spinner for async stats */}
      {loading && (
        <div className="flex items-center gap-2 text-[var(--on-glass-2)] text-sm py-4">
          <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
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
          에피소드 통계를 계산하는 중…
        </div>
      )}

      {error && !loading && (
        <AnalysisLoadError
          label="에피소드 길이 통계"
          message={error}
          onRetry={onRetry}
        />
      )}
      {!els && !error && datasetInfo.codebase_version !== "v3.0" && (
        <p className="text-sm text-[var(--on-glass-2)]">
          에피소드 길이 통계 없음 · v3.0 데이터셋의 에피소드 메타데이터에서만
          계산합니다.
        </p>
      )}

      {/* Episode length section */}
      {els && (
        <>
          <div className="panel p-5">
            <h3 className="text-sm font-semibold text-slate-200 mb-4">
              에피소드 길이
            </h3>
            <p className="mb-4 text-sm text-slate-400">
              읽은 에피소드 메타데이터{" "}
              {els.allEpisodeLengths.length.toLocaleString()} /{" "}
              {datasetInfo.total_episodes.toLocaleString()} 에피소드 기준
            </p>
            <div className="grid grid-cols-3 md:grid-cols-5 gap-4 mb-4">
              <Card
                label="가장 짧음"
                value={`${els.shortestEpisodes[0]?.lengthSeconds ?? "–"}s`}
              />
              <Card
                label="가장 김"
                value={`${els.longestEpisodes[0]?.lengthSeconds ?? "–"}s`}
              />
              <Card label="평균" value={`${els.meanEpisodeLength}s`} />
              <Card label="중앙값" value={`${els.medianEpisodeLength}s`} />
              <Card label="표준편차" value={`${els.stdEpisodeLength}s`} />
            </div>
          </div>

          {els.episodeLengthHistogram.length > 0 && (
            <div className="panel p-5">
              <h3 className="text-sm font-semibold text-slate-200 mb-4">
                에피소드 길이 분포
                <span className="text-xs text-slate-500 ml-2 font-normal">
                  구간 {els.episodeLengthHistogram.length}개
                </span>
              </h3>
              <EpisodeLengthHistogram data={els.episodeLengthHistogram} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default StatsPanel;
