"use client";

import React, { useMemo, useState, useEffect } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import { FlagAllBtn, FlagBtn } from "./flag-buttons";
import { AnalysisLoadError } from "./analysis-load-error";
import { CHART_CONFIG, CHART_SERIES_COLORS } from "@/utils/constants";
import { episodePointScope } from "@/app/[org]/[dataset]/[episode]/analysis-data";
import { MAX_CROSS_EPISODE_SAMPLE } from "@/app/[org]/[dataset]/[episode]/fetch-data";
import type {
  CrossEpisodeVarianceData,
  AggVelocityStat,
  AggAutocorrelation,
  SpeedDistEntry,
  JerkyEpisode,
  AggAlignment,
} from "@/app/[org]/[dataset]/[episode]/fetch-data";

const FullscreenCtx = React.createContext(false);
const useIsFullscreen = () => React.useContext(FullscreenCtx);

function InfoToggle({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-grid size-6 shrink-0 place-items-center rounded-full text-slate-500 hover:text-slate-300 transition-colors"
        title={open ? "설명 숨기기" : "설명 보기"}
        aria-label={open ? "설명 숨기기" : "설명 보기"}
        aria-expanded={open}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
      </button>
      {open && <div className="mt-1">{children}</div>}
    </>
  );
}

function FullscreenWrapper({ children }: { children: React.ReactNode }) {
  const [fs, setFs] = useState(false);

  useEffect(() => {
    if (!fs) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFs(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [fs]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setFs((v) => !v)}
        className="icon-button absolute top-3 right-3 z-10"
        title={fs ? "전체 화면 닫기" : "전체 화면"}
        aria-label={fs ? "전체 화면 닫기" : "전체 화면"}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {fs ? (
            <>
              <polyline points="4 14 10 14 10 20" />
              <polyline points="20 10 14 10 14 4" />
              <line x1="14" y1="10" x2="21" y2="3" />
              <line x1="3" y1="21" x2="10" y2="14" />
            </>
          ) : (
            <>
              <polyline points="15 3 21 3 21 9" />
              <polyline points="9 21 3 21 3 15" />
              <line x1="21" y1="3" x2="14" y2="10" />
              <line x1="3" y1="21" x2="10" y2="14" />
            </>
          )}
        </svg>
      </button>
      {fs ? (
        <div className="fixed inset-0 z-50 bg-[var(--bg)] overflow-auto p-6">
          <button
            type="button"
            onClick={() => setFs(false)}
            className="icon-button fixed top-4 right-4 z-50"
            title="전체 화면 닫기 (Esc)"
            aria-label="전체 화면 닫기"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="4 14 10 14 10 20" />
              <polyline points="20 10 14 10 14 4" />
              <line x1="14" y1="10" x2="21" y2="3" />
              <line x1="3" y1="21" x2="10" y2="14" />
            </svg>
          </button>
          <div className="max-w-7xl mx-auto">
            <FullscreenCtx.Provider value={true}>
              {children}
            </FullscreenCtx.Provider>
          </div>
        </div>
      ) : (
        children
      )}
    </div>
  );
}

const COLORS = CHART_SERIES_COLORS;
/** The hover dot of a line, ringed in the card colour (not white). */
const ACTIVE_DOT = { stroke: "var(--surface-0)" };

function shortName(key: string): string {
  const parts = key.split(CHART_CONFIG.SERIES_NAME_DELIMITER);
  return parts.length > 1 ? parts[parts.length - 1] : key;
}

function getActionKeys(row: Record<string, number>): string[] {
  return Object.keys(row)
    .filter((k) => k.startsWith("action") && k !== "timestamp")
    .sort();
}

function getStateKeys(row: Record<string, number>): string[] {
  return Object.keys(row)
    .filter(
      (k) =>
        k.includes("state") && k !== "timestamp" && !k.startsWith("action"),
    )
    .sort();
}

// ─── Autocorrelation ─────────────────────────────────────────────

function computeAutocorrelation(values: number[], maxLag: number): number[] {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const centered = values.map((v) => v - mean);
  const variance = centered.reduce((a, v) => a + v * v, 0);
  if (variance === 0) return Array(maxLag).fill(0);

  const result: number[] = [];
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    for (let t = 0; t < n - lag; t++) sum += centered[t] * centered[t + lag];
    result.push(sum / variance);
  }
  return result;
}

function findDecorrelationLag(acf: number[], threshold = 0.5): number | null {
  const idx = acf.findIndex((v) => v < threshold);
  return idx >= 0 ? idx + 1 : null;
}

function AutocorrelationSection({
  data,
  fps,
  agg,
  numEpisodes,
  episodeSampled = false,
}: {
  data: Record<string, number>[];
  fps: number;
  agg?: AggAutocorrelation | null;
  numEpisodes?: number;
  episodeSampled?: boolean;
}) {
  const isFs = useIsFullscreen();
  const actionKeys = useMemo(
    () => (data.length > 0 ? getActionKeys(data[0]) : []),
    [data],
  );
  const maxLag = useMemo(
    () => Math.min(Math.floor(data.length / 2), 100),
    [data],
  );

  const fallback = useMemo(() => {
    if (agg) return null;
    if (actionKeys.length === 0 || maxLag < 2)
      return { chartData: [], suggestedChunk: null, shortKeys: [] as string[] };

    const acfs = actionKeys.map((key) => {
      const values = data.map((row) => row[key] ?? 0);
      return computeAutocorrelation(values, maxLag);
    });

    const rows = Array.from({ length: maxLag }, (_, lag) => {
      const row: Record<string, number> = {
        lag: lag + 1,
        time: (lag + 1) / fps,
      };
      actionKeys.forEach((key, ki) => {
        row[shortName(key)] = acfs[ki][lag];
      });
      return row;
    });

    const lags = acfs
      .map((acf) => findDecorrelationLag(acf, 0.5))
      .filter(Boolean) as number[];
    const suggested =
      lags.length > 0
        ? lags.sort((a, b) => a - b)[Math.floor(lags.length / 2)]
        : null;

    return {
      chartData: rows,
      suggestedChunk: suggested,
      shortKeys: actionKeys.map(shortName),
    };
  }, [data, actionKeys, maxLag, fps, agg]);

  const { chartData, suggestedChunk, shortKeys } = agg ??
    fallback ?? { chartData: [], suggestedChunk: null, shortKeys: [] };
  const isAgg = !!agg;
  const numEpisodesLabel = isAgg
    ? ` (${numEpisodes} 표본 에피소드)`
    : ` (현재 에피소드 전체 · ${data.length} 표시 점)`;
  // Aggregate episodes are sampled independently and may have different strides.
  const sampledSteps = isAgg || episodeSampled;
  const stepUnit = sampledSteps ? "표시 점 간격" : "프레임";

  const yDomain = useMemo(() => {
    if (chartData.length === 0 || shortKeys.length === 0)
      return [-0.2, 1] as [number, number];
    let min = Infinity;
    for (const row of chartData)
      for (const k of shortKeys) {
        const v = row[k];
        if (typeof v === "number" && v < min) min = v;
      }
    const lo = Math.floor(Math.min(min, 0) * 10) / 10;
    return [lo, 1] as [number, number];
  }, [chartData, shortKeys]);

  if (shortKeys.length === 0)
    return (
      <p className="text-[var(--on-glass-2)] italic">Action 열이 없습니다.</p>
    );

  return (
    <div className="panel p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-200">
            동작 자기상관
            <span className="text-xs text-slate-500 ml-2 font-normal">
              {numEpisodesLabel}
            </span>
          </h3>
          <InfoToggle>
            <p className="text-xs text-slate-400">
              Action 차원마다 지연이 커질수록 자기 자신과 얼마나 닮아 있는지
              보여 줍니다. 자기상관이 0.5 아래로 떨어지는 지점이{" "}
              <span className="text-cyan-300 font-medium">
                자연스러운 action chunk 경계
              </span>
              입니다. 이보다 먼 Action은 사실상 서로 무관해서, 그만큼 길게
              open-loop로 실행해도 얻는 것이 줄어듭니다.
              <br />
              <span className="text-slate-500">
                근거: chunk 길이는 시스템 안정성 상수에 로그로 비례해야 한다는
                이론 결과 (
                <a
                  href="https://arxiv.org/abs/2507.09061"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Zhang et al., 2025
                </a>
                , Theorem 1).
              </span>
            </p>
          </InfoToggle>
        </div>
      </div>

      {suggestedChunk && (
        <div className="flex items-center gap-3 bg-cyan-400/10 border border-cyan-400/30 rounded-md px-4 py-2.5">
          <span className="text-cyan-300 font-bold text-xl tabular-nums">
            {suggestedChunk}
          </span>
          <div>
            <p className="text-sm text-cyan-200 font-medium">
              제안 구간 길이: {suggestedChunk} {stepUnit}
              {!sampledSteps ? ` (${(suggestedChunk / fps).toFixed(2)}s)` : ""}
            </p>
            <p className="text-xs text-slate-400">
              Action 차원별로 자기상관이 0.5 아래로 떨어지는 지연의 중앙값
            </p>
            {sampledSteps && (
              <p className="text-xs text-slate-400">
                표본 간격은 원본 프레임 간격과 다를 수 있어 초로 환산하지
                않습니다.
              </p>
            )}
          </div>
        </div>
      )}

      <div className={isFs ? "h-[500px]" : "h-64"}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            key={isAgg ? "agg" : "ep"}
            data={chartData}
            margin={{ top: 8, right: 16, left: 0, bottom: 16 }}
          >
            <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
            <XAxis
              dataKey="lag"
              stroke="var(--chart-axis)"
              label={{
                value: `지연 (${stepUnit})`,
                position: "insideBottom",
                offset: -8,
                fill: "var(--chart-axis)",
                fontSize: 12,
              }}
            />
            <YAxis
              stroke="var(--chart-axis)"
              domain={yDomain}
              tickFormatter={(v) => Number(v.toFixed(2)).toString()}
            />
            <Tooltip
              cursor={{ stroke: "var(--chart-axis)" }}
              contentStyle={{
                background: "var(--chart-tooltip-bg)",
                border: "1px solid var(--chart-tooltip-border)",
                color: "var(--text-primary)",
                borderRadius: 8,
              }}
              labelFormatter={(v) =>
                `지연 ${v} ${stepUnit}${!sampledSteps ? ` (${(Number(v) / fps).toFixed(2)}s)` : ""}`
              }
              formatter={(v: number) => v.toFixed(3)}
            />
            <Line
              activeDot={ACTIVE_DOT}
              dataKey={() => 0.5}
              stroke="var(--chart-reference)"
              strokeDasharray="6 4"
              dot={false}
              name="기준 0.5"
              legendType="none"
              isAnimationActive={false}
            />
            {shortKeys.map((name, i) => (
              <Line
                activeDot={ACTIVE_DOT}
                key={name}
                dataKey={name}
                stroke={COLORS[i % COLORS.length]}
                dot={false}
                strokeWidth={1.5}
                legendType="none"
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* Custom legend */}
      <div className="flex flex-wrap gap-x-4 gap-y-1 px-1">
        {shortKeys.map((name, i) => (
          <div key={name} className="flex items-center gap-1.5">
            <span
              className="w-3 h-[3px] rounded-full shrink-0"
              style={{ background: COLORS[i % COLORS.length] }}
            />
            <span className="text-xs text-slate-400">{name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── Action Velocity ─────────────────────────────────────────────

function ActionVelocitySection({
  data,
  agg,
  numEpisodes,
  jerkyEpisodes,
}: {
  data: Record<string, number>[];
  agg?: AggVelocityStat[];
  numEpisodes?: number;
  jerkyEpisodes?: JerkyEpisode[];
}) {
  const actionKeys = useMemo(
    () => (data.length > 0 ? getActionKeys(data[0]) : []),
    [data],
  );

  const fallbackStats = useMemo(() => {
    if (agg && agg.length > 0) return null;
    if (actionKeys.length === 0 || data.length < 2) return [];

    const ACTIVITY_THRESHOLD = 0.001; // 0.1% of motor range
    const DISCRETE_THRESHOLD = 4; // ≤ this many unique values → discrete
    return actionKeys.map((key) => {
      const values = data.map((row) => row[key] ?? 0);
      const motorMin = Math.min(...values);
      const motorMax = Math.max(...values);
      const motorRange = motorMax - motorMin || 1;
      const uniqueVals = new Set(values);
      const nUnique = uniqueVals.size;
      const discrete = nUnique <= DISCRETE_THRESHOLD;
      const deltas = values.slice(1).map((v, i) => v - values[i]);
      if (deltas.length === 0)
        return {
          name: shortName(key),
          std: 0,
          maxAbs: 0,
          bins: new Array(30).fill(0),
          lo: 0,
          hi: 0,
          motorRange,
          discrete,
        };

      // Activity score: p95 of |Δa|
      const absDeltas = deltas.map(Math.abs).sort((a, b) => a - b);
      const p95 = absDeltas[Math.floor(absDeltas.length * 0.95)];
      const inactive = p95 < motorRange * ACTIVITY_THRESHOLD;

      const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
      const rawStd = Math.sqrt(
        deltas.reduce((a, d) => a + (d - mean) ** 2, 0) / deltas.length,
      );
      const std = rawStd / motorRange;
      const maxAbsRaw = Math.max(...absDeltas);
      const maxAbs = maxAbsRaw / motorRange;

      const binCount = 30;
      const lo = Math.min(...deltas) / motorRange;
      const hi = Math.max(...deltas) / motorRange;
      const range = hi - lo || 1;
      const binW = range / binCount;
      const bins: number[] = new Array(binCount).fill(0);
      for (const d of deltas) {
        const normD = d / motorRange;
        let b = Math.floor((normD - lo) / binW);
        if (b >= binCount) b = binCount - 1;
        bins[b]++;
      }
      return {
        name: shortName(key),
        std,
        maxAbs,
        bins,
        lo,
        hi,
        motorRange,
        inactive,
        discrete,
      };
    });
  }, [data, actionKeys, agg]);

  const stats = useMemo(
    () => (agg && agg.length > 0 ? agg : (fallbackStats ?? [])),
    [agg, fallbackStats],
  );
  const isAgg = agg && agg.length > 0;

  const maxBinCount = useMemo(
    () => (stats.length > 0 ? Math.max(...stats.flatMap((s) => s.bins)) : 0),
    [stats],
  );
  const maxStd = useMemo(() => {
    const active = stats.filter((s) => !s.inactive && !s.discrete);
    return active.length > 0 ? Math.max(...active.map((s) => s.std)) : 1;
  }, [stats]);

  const insight = useMemo(() => {
    if (stats.length === 0) return null;
    const active = stats.filter((s) => !s.inactive && !s.discrete);
    const excluded = stats.filter((s) => s.inactive || s.discrete);
    const smooth = active.filter((s) => s.std / maxStd < 0.4);
    const moderate = active.filter(
      (s) => s.std / maxStd >= 0.4 && s.std / maxStd < 0.7,
    );
    const jerky = active.filter((s) => s.std / maxStd >= 0.7);
    const isGripper = (n: string) => /grip/i.test(n);
    const jerkyNonGripper = jerky.filter((s) => !isGripper(s.name));
    const jerkyGripper = jerky.filter((s) => isGripper(s.name));

    let verdict: { label: string; color: string; tip: string };
    if (active.length === 0) {
      verdict = {
        label: "판정 불가",
        color: "text-zinc-400",
        tip: "모든 차원이 움직이지 않거나 이산값이라 평가할 차원이 없습니다.",
      };
    } else {
      const smoothRatio = smooth.length / active.length;
      if (smoothRatio >= 0.6 && jerkyNonGripper.length === 0)
        verdict = {
          label: "부드러움",
          color: "text-green-400",
          tip: "Action이 고르게 변합니다. action chunk를 길게 잡아도 잘 맞을 것입니다.",
        };
      else if (jerkyNonGripper.length <= 2 && smoothRatio >= 0.3)
        verdict = {
          label: "보통",
          color: "text-yellow-400",
          tip: "일부 차원에 급한 변화가 있습니다. chunk 길이를 중간 정도로 잡아 보세요.",
        };
      else
        verdict = {
          label: "거침",
          color: "text-red-400",
          tip: "여러 차원이 거칩니다. action chunk를 짧게 잡고 튀는 에피소드를 걸러 내는 것을 고려하세요.",
        };
    }

    const names = (dims: { name: string }[]) =>
      dims.map((s) => s.name).join(", ");
    const lines: string[] = [];
    if (smooth.length > 0)
      lines.push(`부드러움 ${smooth.length}개 (${names(smooth)})`);
    if (moderate.length > 0)
      lines.push(`보통 ${moderate.length}개 (${names(moderate)})`);
    if (jerkyNonGripper.length > 0)
      lines.push(
        `거침 ${jerkyNonGripper.length}개 (${names(jerkyNonGripper)})`,
      );
    if (jerkyGripper.length > 0)
      lines.push(
        `그리퍼 ${jerkyGripper.length}개 거침 — 열기/닫기 두 값이라 예상된 결과`,
      );
    if (excluded.length > 0) {
      const discreteOnly = excluded.filter((s) => s.discrete);
      const inactiveOnly = excluded.filter((s) => s.inactive && !s.discrete);
      const parts: string[] = [];
      if (discreteOnly.length > 0)
        parts.push(`이산값 ${discreteOnly.length}개 (${names(discreteOnly)})`);
      if (inactiveOnly.length > 0)
        parts.push(
          `움직임 없음 ${inactiveOnly.length}개 (${names(inactiveOnly)})`,
        );
      lines.push(`${parts.join("; ")} — 판정에서 제외`);
    }

    return { verdict, lines, tip: verdict.tip };
  }, [stats, maxStd]);

  if (stats.length === 0)
    return (
      <p className="text-slate-500 italic">
        속도 분석에 쓸 Action 데이터가 없습니다.
      </p>
    );

  return (
    <div className="panel p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-200">
            동작 속도 (Δa) — 부드러움 지표
            <span className="text-xs text-slate-500 ml-2 font-normal">
              {isAgg
                ? `(표본 에피소드 ${numEpisodes}개)`
                : `(현재 에피소드 전체 · ${data.length} 표시 점)`}
            </span>
          </h3>
          <InfoToggle>
            <p className="text-xs text-slate-400">
              차원마다 한 프레임 사이의 Action 변화량(Δa = a<sub>t+1</sub> − a
              <sub>t</sub>) 분포를 보여 줍니다.{" "}
              <span className="text-green-400">0 근처에 좁게 모인 분포</span>는
              부드럽고 예측 가능한 제어라는 뜻이라, 시스템이 안정적이고 action
              chunk를 길게 잡아도 좋을 가능성이 큽니다.{" "}
              <span className="text-red-400">
                꼬리가 두껍거나 표준편차가 크면
              </span>{" "}
              시연이 거칠다는 뜻이라 chunk를 짧게 잡고 노이즈 주입을 고려할
              만합니다.
              <br />
              <span className="text-slate-500">
                <a
                  href="https://arxiv.org/abs/2507.09061"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Zhang et al. (2025)
                </a>
                의 Lipschitz 상수 L<sub>π</sub>와 부드러움 C<sub>π</sub>에
                해당하며, 이 값들이 누적 오차의 한계를 정합니다 (Assumptions
                3.1, 4.1).
              </span>
            </p>
          </InfoToggle>
        </div>
      </div>

      {/* Per-dimension mini histograms + stats */}
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}
      >
        {stats.map((s, si) => {
          const barH = 28;
          const dimmed = !!s.inactive || !!s.discrete;
          const tag =
            s.inactive && s.discrete
              ? "움직임 없음 · 이산값"
              : s.discrete
                ? "이산값"
                : s.inactive
                  ? "움직임 없음"
                  : null;
          return (
            <div
              key={s.name}
              className={`rounded-md px-2.5 py-2 space-y-1 ${dimmed ? "bg-[var(--surface-1)] opacity-50" : "bg-[var(--surface-1)]"}`}
            >
              <p
                className={`text-xs font-medium truncate ${dimmed ? "text-slate-500" : "text-slate-200"}`}
                title={s.name}
              >
                {s.name}
                {tag && (
                  <span className="text-slate-600 ml-1 font-normal">
                    ({tag})
                  </span>
                )}
              </p>
              <div
                className={`flex gap-2 text-xs tabular-nums ${dimmed ? "text-slate-600" : "text-slate-400"}`}
              >
                <span>σ={s.std.toFixed(4)}</span>
                <span>
                  |Δ|<sub>max</sub>={s.maxAbs.toFixed(4)}
                </span>
              </div>
              <svg
                width="100%"
                viewBox={`0 0 ${s.bins.length} ${barH}`}
                preserveAspectRatio="none"
                className="h-7 rounded-md"
                aria-label={`${s.name}의 Δa 분포`}
              >
                {[...s.bins].map((count, bi) => {
                  const h = maxBinCount > 0 ? (count / maxBinCount) * barH : 0;
                  return (
                    <rect
                      key={bi}
                      x={bi}
                      y={barH - h}
                      width={0.85}
                      height={h}
                      fill={
                        dimmed ? "var(--track)" : COLORS[si % COLORS.length]
                      }
                      opacity={dimmed ? 0.4 : 0.7}
                    />
                  );
                })}
              </svg>
              <div className="h-1 w-full bg-[var(--track)] rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.min(100, (s.std / maxStd) * 100)}%`,
                    background: dimmed
                      ? "var(--track)"
                      : s.std / maxStd < 0.4
                        ? "var(--chart-series-3)"
                        : s.std / maxStd < 0.7
                          ? "var(--chart-series-6)"
                          : "var(--chart-series-4)",
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {insight && (
        <div className="bg-[var(--surface-1)] rounded-md px-4 py-3 border border-white/10 space-y-1.5">
          <p className="text-sm font-medium text-slate-200">
            종합 판정:{" "}
            <span className={insight.verdict.color}>
              {insight.verdict.label}
            </span>
          </p>
          <ul className="text-xs text-slate-400 space-y-0.5 list-disc list-inside">
            {insight.lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
          <p className="text-xs text-slate-500 pt-1">{insight.tip}</p>
        </div>
      )}

      {jerkyEpisodes && jerkyEpisodes.length > 0 && (
        <JerkyEpisodesList episodes={jerkyEpisodes} />
      )}
    </div>
  );
}

function JerkyEpisodesList({ episodes }: { episodes: JerkyEpisode[] }) {
  const [showAll, setShowAll] = useState(false);
  const display = showAll ? episodes : episodes.slice(0, 15);

  return (
    <div className="bg-[var(--surface-1)] rounded-md px-4 py-3 border border-white/10 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-slate-200">
          가장 거친 에피소드{" "}
          <span className="text-xs text-slate-500 font-normal">
            평균 |Δa|가 큰 순
          </span>
        </p>
        <div className="flex items-center gap-3">
          <FlagAllBtn ids={display.map((e) => e.episodeIndex)} />
          {episodes.length > 15 && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className="episode-text-button text-xs text-slate-400 hover:text-slate-200 transition-colors"
            >
              {showAll ? "상위 15개만" : `${episodes.length}개 모두 보기`}
            </button>
          )}
        </div>
      </div>
      <div className="max-h-48 overflow-y-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-slate-500 border-b border-white/10">
              <th className="w-5 py-1" />
              <th className="text-left py-1 pr-3">에피소드</th>
              <th className="text-right py-1">평균 |Δa|</th>
            </tr>
          </thead>
          <tbody>
            {display.map((e) => (
              <tr
                key={e.episodeIndex}
                className="border-b border-white/5 text-slate-300"
              >
                <td className="py-1">
                  <FlagBtn id={e.episodeIndex} />
                </td>
                <td className="py-1 pr-3">{e.episodeIndex}</td>
                <td className="py-1 text-right tabular-nums">
                  {e.meanAbsDelta.toFixed(4)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Cross-Episode Variance Heatmap ──────────────────────────────

const VARIANCE_TITLE = "에피소드 간 동작 분산";

function VarianceHeatmap({
  data,
  loading,
}: {
  data: CrossEpisodeVarianceData | null;
  loading: boolean;
}) {
  const isFs = useIsFullscreen();

  if (loading) {
    return (
      <div className="panel p-5">
        <h3 className="text-sm font-semibold text-slate-200 mb-2">
          {VARIANCE_TITLE}
        </h3>
        <div className="flex items-center gap-2 text-slate-400 text-sm py-8 justify-center">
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
          데이터셋 표본(최대 {MAX_CROSS_EPISODE_SAMPLE}개 에피소드)을 불러오는
          중…
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="panel p-5">
        <h3 className="text-sm font-semibold text-slate-200 mb-2">
          {VARIANCE_TITLE}
        </h3>
        <p className="text-slate-500 italic text-sm">
          분산을 계산할 에피소드나 Action 데이터가 부족합니다.
        </p>
      </div>
    );
  }
  const { actionNames, timeBins, variance, numEpisodes } = data;
  const numDims = actionNames.length;
  const numBins = timeBins.length;

  const maxVar = Math.max(...variance.flat(), 1e-10);

  const baseW = isFs ? 1000 : 560;
  const baseH = isFs ? 500 : 300;
  const cellW = Math.max(
    6,
    Math.min(isFs ? 24 : 14, Math.floor(baseW / numBins)),
  );
  const cellH = Math.max(
    20,
    Math.min(isFs ? 56 : 36, Math.floor(baseH / numDims)),
  );
  const labelW = 100;
  const svgW = labelW + numBins * cellW + 60;
  const svgH = numDims * cellH + 40;

  function varColor(v: number): string {
    const t = Math.sqrt(v / maxVar); // sqrt for better visual spread
    // Dark blue → teal → orange
    const r = Math.round(t * 249);
    const g = Math.round(t < 0.5 ? 80 + t * 200 : 180 - (t - 0.5) * 200);
    const b = Math.round((1 - t) * 200 + 30);
    return `rgb(${r},${g},${b})`;
  }

  return (
    <div className="panel p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-200">
            {VARIANCE_TITLE}
            <span className="text-xs text-slate-500 ml-2 font-normal">
              (표본 에피소드 {numEpisodes}개)
            </span>
          </h3>
          <InfoToggle>
            <p className="text-xs text-slate-400">
              에피소드 진행 시점(0–100%로 정규화)마다 Action 차원이 에피소드
              사이에서 얼마나 다른지 보여 줍니다.{" "}
              <span className="text-cyan-300">분산이 큰 구간</span>은 시연이
              여러 방식으로 갈리거나 일관되지 않다는 뜻입니다. 생성형
              정책(diffusion, flow-matching)과 action chunking은 여러 방식을
              함께 모델링해 이런 구간에 도움이 됩니다.{" "}
              <span className="text-blue-400">분산이 작은 구간</span>은 시연들이
              일관되게 움직인다는 뜻입니다.
              <br />
              <span className="text-slate-500">
                <a
                  href="https://arxiv.org/abs/2507.09061"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Zhang et al. (2025)
                </a>
                의 &quot;coverage&quot; 논의와 관련 있습니다. 분산이 작은
                구간에는 누적 오차를 막는 데 필요한 탐색 범위가 부족할 수
                있습니다 (Section 4).
              </span>
            </p>
          </InfoToggle>
        </div>
      </div>

      <div className="overflow-x-auto">
        <svg width={svgW} height={svgH} className="block">
          {/* Heatmap cells */}
          {variance.map((row, bi) =>
            row.map((v, di) => (
              <rect
                key={`${bi}-${di}`}
                x={labelW + bi * cellW}
                y={di * cellH}
                width={cellW}
                height={cellH}
                fill={varColor(v)}
                stroke="var(--surface-1)"
                strokeWidth={0.5}
              >
                <title>{`${shortName(actionNames[di])} · 진행 ${(timeBins[bi] * 100).toFixed(0)}%: 분산 ${v.toFixed(5)}`}</title>
              </rect>
            )),
          )}

          {/* Y-axis: action names */}
          {actionNames.map((name, di) => (
            <text
              key={di}
              x={labelW - 4}
              y={di * cellH + cellH / 2}
              textAnchor="end"
              dominantBaseline="central"
              className="fill-slate-400"
              fontSize={Math.min(12, cellH - 4)}
            >
              {shortName(name)}
            </text>
          ))}

          {/* X-axis labels */}
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const binIdx = Math.round(frac * (numBins - 1));
            return (
              <text
                key={frac}
                x={labelW + binIdx * cellW + cellW / 2}
                y={numDims * cellH + 14}
                textAnchor="middle"
                className="fill-slate-400"
                fontSize={12}
              >
                {(frac * 100).toFixed(0)}%
              </text>
            );
          })}
          <text
            x={labelW + (numBins * cellW) / 2}
            y={numDims * cellH + 30}
            textAnchor="middle"
            className="fill-slate-500"
            fontSize={12}
          >
            에피소드 진행률
          </text>

          {/* Color bar */}
          {Array.from({ length: 10 }, (_, i) => {
            const t = i / 9;
            const barX = labelW + numBins * cellW + 16;
            const barH = (numDims * cellH) / 10;
            return (
              <rect
                key={i}
                x={barX}
                y={(9 - i) * barH}
                width={12}
                height={barH}
                fill={varColor(t * maxVar)}
              />
            );
          })}
          <text
            x={labelW + numBins * cellW + 34}
            y={10}
            className="fill-slate-500"
            fontSize={12}
            dominantBaseline="central"
          >
            높음
          </text>
          <text
            x={labelW + numBins * cellW + 34}
            y={numDims * cellH - 4}
            className="fill-slate-500"
            fontSize={12}
            dominantBaseline="central"
          >
            낮음
          </text>
        </svg>
      </div>
    </div>
  );
}

// ─── Demonstrator Speed Variance ────────────────────────────────

function SpeedVarianceSection({
  distribution,
  numEpisodes,
}: {
  distribution: SpeedDistEntry[];
  numEpisodes: number;
}) {
  const isFs = useIsFullscreen();
  const { speeds, mean, std, cv, median, bins, lo, binW, maxBin, verdict } =
    useMemo(() => {
      const sp = distribution.map((d) => d.speed).sort((a, b) => a - b);
      const m = sp.reduce((a, b) => a + b, 0) / sp.length;
      const s = Math.sqrt(sp.reduce((a, v) => a + (v - m) ** 2, 0) / sp.length);
      const c = m > 0 ? s / m : 0;
      const med = sp[Math.floor(sp.length / 2)];

      const binCount = Math.min(30, Math.ceil(Math.sqrt(sp.length)));
      const lo = sp[0],
        hi = sp[sp.length - 1];
      const bw = (hi - lo || 1) / binCount;
      const b = new Array(binCount).fill(0);
      for (const v of sp) {
        let i = Math.floor((v - lo) / bw);
        if (i >= binCount) i = binCount - 1;
        b[i]++;
      }

      let v: { label: string; color: string; tip: string };
      if (c < 0.2)
        v = {
          label: "고름",
          color: "text-green-400",
          tip: "시연 속도가 비슷합니다. 속도 정규화가 필요 없습니다.",
        };
      else if (c < 0.4)
        v = {
          label: "편차 보통",
          color: "text-yellow-400",
          tip: "시연마다 속도가 조금 다릅니다. 더 나은 결과를 위해 속도 정규화를 고려하세요.",
        };
      else
        v = {
          label: "편차 큼",
          color: "text-red-400",
          tip: "시연 사이 속도 차이가 큽니다. 학습 전에 속도 정규화를 강하게 권합니다.",
        };

      return {
        speeds: sp,
        mean: m,
        std: s,
        cv: c,
        median: med,
        bins: b,
        lo,
        binW: bw,
        maxBin: Math.max(...b),
        verdict: v,
      };
    }, [distribution]);

  if (speeds.length < 3) return null;

  const barH = isFs ? 250 : 100;
  const barW = Math.max(8, Math.floor((isFs ? 900 : 500) / bins.length));

  return (
    <div className="panel p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-200">
            시연 속도 편차
            <span className="text-xs text-slate-500 ml-2 font-normal">
              (표본 에피소드 {numEpisodes}개)
            </span>
          </h3>
          <InfoToggle>
            <p className="text-xs text-slate-400">
              표본 에피소드마다 평균 실행 속도(프레임당 ‖Δa<sub>t</sub>‖의
              평균)를 구한 분포입니다. 시연하는 사람마다{" "}
              <span className="text-cyan-300">속도가 달라</span> Action 분포에
              실제와 무관한 여러 갈래가 생기고, 이것이 정책을 헷갈리게 합니다.
              변동계수(CV)가 0.3을 넘으면 학습 전에 궤적 속도를 정규화하는 것이
              좋습니다.
              <br />
              <span className="text-slate-500">
                근거: &quot;Is Diversity All You Need&quot; (AGI-Bot, 2025).
                속도 정규화로 fine-tuning 성공률이 크게 올랐다고 보고합니다.
              </span>
            </p>
          </InfoToggle>
        </div>
      </div>

      <div className="flex gap-4">
        <div className="flex-1 overflow-x-auto">
          <svg width={bins.length * barW} height={barH + 24} className="block">
            {bins.map((count: number, i: number) => {
              const h = maxBin > 0 ? (count / maxBin) * barH : 0;
              const speed = lo + (i + 0.5) * binW;
              const ratio = median > 0 ? speed / median : 1;
              const dev = Math.abs(ratio - 1);
              // green, yellow and red of the series palette
              const color =
                dev < 0.2
                  ? "var(--chart-series-3)"
                  : dev < 0.5
                    ? "var(--chart-series-6)"
                    : "var(--chart-series-4)";
              return (
                <rect
                  key={i}
                  x={i * barW}
                  y={barH - h}
                  width={barW - 1}
                  height={Math.max(1, h)}
                  fill={color}
                  opacity={0.7}
                  rx={1}
                >
                  <title>{`속도 ${(lo + i * binW).toFixed(3)}–${(lo + (i + 1) * binW).toFixed(3)}: 에피소드 ${count}개 (중앙값의 ${ratio.toFixed(2)}배)`}</title>
                </rect>
              );
            })}
            {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
              const idx = Math.round(frac * (bins.length - 1));
              return (
                <text
                  key={frac}
                  x={idx * barW + barW / 2}
                  y={barH + 14}
                  textAnchor="middle"
                  className="fill-slate-400"
                  fontSize={12}
                >
                  {(lo + idx * binW).toFixed(2)}
                </text>
              );
            })}
          </svg>
        </div>
        <div className="flex flex-col gap-2 text-xs shrink-0 min-w-[120px]">
          <div>
            <span className="text-slate-500">평균</span>{" "}
            <span className="text-slate-200 tabular-nums ml-1">
              {mean.toFixed(4)}
            </span>
          </div>
          <div>
            <span className="text-slate-500">중앙값</span>{" "}
            <span className="text-slate-200 tabular-nums ml-1">
              {median.toFixed(4)}
            </span>
          </div>
          <div>
            <span className="text-slate-500">표준편차</span>{" "}
            <span className="text-slate-200 tabular-nums ml-1">
              {std.toFixed(4)}
            </span>
          </div>
          <div>
            <span className="text-slate-500">CV</span>
            <span className={`tabular-nums ml-1 font-bold ${verdict.color}`}>
              {cv.toFixed(3)}
            </span>
          </div>
        </div>
      </div>

      <div className="bg-[var(--surface-1)] rounded-md px-4 py-3 border border-white/10 space-y-1.5">
        <p className="text-sm font-medium text-slate-200">
          판정: <span className={verdict.color}>{verdict.label}</span>
        </p>
        <p className="text-xs text-slate-400">{verdict.tip}</p>
      </div>
    </div>
  );
}

// ─── State–Action Temporal Alignment ────────────────────────────

function StateActionAlignmentSection({
  data,
  fps,
  agg,
  numEpisodes,
  episodeSampled = false,
}: {
  data: Record<string, number>[];
  fps: number;
  agg?: AggAlignment | null;
  numEpisodes?: number;
  episodeSampled?: boolean;
}) {
  const isFs = useIsFullscreen();
  const result = useMemo(() => {
    if (agg) return { ...agg, fromAgg: true };
    if (data.length < 10) return null;
    const actionKeys = getActionKeys(data[0]);
    const stateKeys = getStateKeys(data[0]);
    if (actionKeys.length === 0 || stateKeys.length === 0) return null;
    const maxLag = Math.min(Math.floor(data.length / 4), 30);
    if (maxLag < 2) return null;

    // Match action↔state by suffix, fall back to index matching
    const pairs: [string, string][] = [];
    for (const aKey of actionKeys) {
      const match = stateKeys.find(
        (sKey) => shortName(sKey) === shortName(aKey),
      );
      if (match) pairs.push([aKey, match]);
    }
    if (pairs.length === 0) {
      const count = Math.min(actionKeys.length, stateKeys.length);
      for (let i = 0; i < count; i++) pairs.push([actionKeys[i], stateKeys[i]]);
    }
    if (pairs.length === 0) return null;

    // Per-pair cross-correlation (Δaction vs Δstate)
    const pairCorrs: number[][] = [];
    for (const [aKey, sKey] of pairs) {
      const aDeltas = data
        .slice(1)
        .map((row, i) => (row[aKey] ?? 0) - (data[i][aKey] ?? 0));
      const sDeltas = data
        .slice(1)
        .map((row, i) => (row[sKey] ?? 0) - (data[i][sKey] ?? 0));
      const n = Math.min(aDeltas.length, sDeltas.length);
      if (n < 4) {
        pairCorrs.push(Array(2 * maxLag + 1).fill(0));
        continue;
      }
      const aM = aDeltas.slice(0, n).reduce((a, b) => a + b, 0) / n;
      const sM = sDeltas.slice(0, n).reduce((a, b) => a + b, 0) / n;

      const corrs: number[] = [];
      for (let lag = -maxLag; lag <= maxLag; lag++) {
        let sum = 0,
          aV = 0,
          sV = 0;
        for (let t = 0; t < n; t++) {
          const sIdx = t + lag;
          if (sIdx < 0 || sIdx >= n) continue;
          const a = aDeltas[t] - aM,
            s = sDeltas[sIdx] - sM;
          sum += a * s;
          aV += a * a;
          sV += s * s;
        }
        const d = Math.sqrt(aV * sV);
        corrs.push(d > 0 ? sum / d : 0);
      }
      pairCorrs.push(corrs);
    }

    // Aggregate min/mean/max per lag
    const ccData = Array.from({ length: 2 * maxLag + 1 }, (_, li) => {
      const lag = -maxLag + li;
      const vals = pairCorrs.map((pc) => pc[li]);
      return {
        lag,
        time: lag / fps,
        max: Math.max(...vals),
        mean: vals.reduce((a, b) => a + b, 0) / vals.length,
        min: Math.min(...vals),
      };
    });

    // Peaks of the envelope curves
    let meanPeakLag = 0,
      meanPeakCorr = -Infinity;
    let maxPeakLag = 0,
      maxPeakCorr = -Infinity;
    let minPeakLag = 0,
      minPeakCorr = -Infinity;
    for (const row of ccData) {
      if (row.max > maxPeakCorr) {
        maxPeakCorr = row.max;
        maxPeakLag = row.lag;
      }
      if (row.mean > meanPeakCorr) {
        meanPeakCorr = row.mean;
        meanPeakLag = row.lag;
      }
      if (row.min > minPeakCorr) {
        minPeakCorr = row.min;
        minPeakLag = row.lag;
      }
    }

    // Per-pair individual peak lags (for showing the true range across dimensions)
    const perPairPeakLags = pairCorrs.map((pc) => {
      let best = -Infinity,
        bestLag = 0;
      for (let li = 0; li < pc.length; li++) {
        if (pc[li] > best) {
          best = pc[li];
          bestLag = -maxLag + li;
        }
      }
      return bestLag;
    });
    const lagRangeMin = Math.min(...perPairPeakLags);
    const lagRangeMax = Math.max(...perPairPeakLags);

    return {
      ccData,
      meanPeakLag,
      meanPeakCorr,
      maxPeakLag,
      maxPeakCorr,
      minPeakLag,
      minPeakCorr,
      lagRangeMin,
      lagRangeMax,
      numPairs: pairs.length,
      fromAgg: false,
    };
  }, [data, fps, agg]);

  if (!result) return null;
  const {
    ccData,
    meanPeakLag,
    meanPeakCorr,
    maxPeakLag,
    maxPeakCorr,
    minPeakLag,
    minPeakCorr,
    lagRangeMin,
    lagRangeMax,
    numPairs,
    fromAgg,
  } = result;
  const scopeLabel = fromAgg
    ? `${numEpisodes} 표본 에피소드`
    : `현재 에피소드 전체 · ${data.length} 표시 점`;
  const sampledSteps = fromAgg || episodeSampled;
  const stepUnit = sampledSteps ? "표시 점 간격" : "프레임";

  return (
    <div className="panel p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-200">
            상태–동작 시간 정렬
            <span className="text-xs text-slate-500 ml-2 font-normal">
              ({scopeLabel}, 짝지은 차원 {numPairs}쌍)
            </span>
          </h3>
          <InfoToggle>
            <p className="text-xs text-slate-400">
              차원마다 Δaction<sub>d</sub>(t)와 Δstate<sub>d</sub>(t+lag)의
              교차상관을 구하고, 짝지은 모든 action–state 차원에 대해
              <span className="text-cyan-300"> 최대</span>,{" "}
              <span className="text-slate-200">평균</span>,
              <span className="text-blue-400"> 최소</span>로 모았습니다.{" "}
              <span className="text-cyan-300">정점 지연</span>은 실제 제어 지연,
              즉 Action을 명령한 뒤 해당 State가 바뀌기까지 걸리는 시간입니다.
              <br />
              <span className="text-slate-500">
                ACT (
                <a
                  href="https://arxiv.org/abs/2304.13705"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Zhao et al., 2023
                </a>{" "}
                — action chunking이 지연을 보완), Real-Time Chunking (RTC,{" "}
                <a
                  href="https://arxiv.org/abs/2506.07339"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Black et al., 2025
                </a>
                ), Training-Time RTC (
                <a
                  href="https://arxiv.org/abs/2512.05964"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-300"
                >
                  Black et al., 2025
                </a>
                )의 핵심 주제입니다. 모두 명령한 Action과 관측된 State 변화
                사이의 시간 차이를 다룹니다.
              </span>
            </p>
          </InfoToggle>
        </div>
      </div>

      {meanPeakLag !== 0 && (
        <div className="flex items-center gap-3 bg-cyan-400/10 border border-cyan-400/30 rounded-md px-4 py-2.5">
          <span className="text-cyan-300 font-bold text-xl tabular-nums">
            {meanPeakLag}
          </span>
          <div>
            <p className="text-sm text-cyan-200 font-medium">
              평균 지연: {meanPeakLag} {stepUnit}
              {!sampledSteps ? ` (${(meanPeakLag / fps).toFixed(3)}s)` : ""}
            </p>
            <p className="text-xs text-slate-400">
              {sampledSteps
                ? "원본 프레임이 아닌 표시 점 사이의 지연입니다. 실제 시간 지연으로 환산하지 않습니다."
                : meanPeakLag > 0
                  ? `State 변화가 Action보다 평균 약 ${meanPeakLag}프레임 늦습니다. action[t]를 state[t+${meanPeakLag}]와 맞추는 것을 고려하세요.`
                  : `Action이 State 변화보다 평균 약 ${-meanPeakLag}프레임 늦습니다(예측형 Action).`}
              {lagRangeMin !== lagRangeMax &&
                ` 차원별 정점은 ${lagRangeMin}–${lagRangeMax} ${stepUnit} 사이입니다.`}
            </p>
          </div>
        </div>
      )}

      <div className={isFs ? "h-[500px]" : "h-56"}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            data={ccData}
            margin={{ top: 8, right: 16, left: 0, bottom: 16 }}
          >
            <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" />
            <XAxis
              dataKey="lag"
              stroke="var(--chart-axis)"
              label={{
                value: `지연 (${stepUnit})`,
                position: "insideBottom",
                offset: -8,
                fill: "var(--chart-axis)",
                fontSize: 12,
              }}
            />
            <YAxis
              stroke="var(--chart-axis)"
              domain={[-0.5, 1]}
              tickFormatter={(v) => Number(v.toFixed(2)).toString()}
            />
            <Tooltip
              cursor={{ stroke: "var(--chart-axis)" }}
              contentStyle={{
                background: "var(--chart-tooltip-bg)",
                border: "1px solid var(--chart-tooltip-border)",
                color: "var(--text-primary)",
                borderRadius: 8,
              }}
              labelFormatter={(v) =>
                `지연 ${v} ${stepUnit}${!sampledSteps ? ` (${(Number(v) / fps).toFixed(3)}s)` : ""}`
              }
              formatter={(v: number) => v.toFixed(3)}
            />
            <Line
              activeDot={ACTIVE_DOT}
              dataKey="max"
              stroke="var(--chart-series-3)"
              dot={false}
              strokeWidth={2}
              isAnimationActive={false}
              name="최대"
            />
            <Line
              activeDot={ACTIVE_DOT}
              dataKey="mean"
              stroke="var(--chart-axis)"
              dot={false}
              strokeWidth={2}
              isAnimationActive={false}
              name="평균"
            />
            <Line
              activeDot={ACTIVE_DOT}
              dataKey="min"
              stroke="var(--chart-series-2)"
              dot={false}
              strokeWidth={2}
              isAnimationActive={false}
              name="최소"
            />
            <Line
              activeDot={ACTIVE_DOT}
              dataKey={() => 0}
              stroke="var(--chart-reference)"
              strokeDasharray="6 4"
              dot={false}
              name="기준 0"
              legendType="none"
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 px-1">
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-[3px] rounded-full shrink-0 bg-[var(--chart-series-3)]" />
          <span className="text-xs text-slate-400">
            최대 (정점: 지연 {maxPeakLag}, r={maxPeakCorr.toFixed(3)})
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-[3px] rounded-full shrink-0 bg-[var(--chart-axis)]" />
          <span className="text-xs text-slate-400">
            평균 (정점: 지연 {meanPeakLag}, r={meanPeakCorr.toFixed(3)})
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-3 h-[3px] rounded-full shrink-0 bg-[var(--chart-series-2)]" />
          <span className="text-xs text-slate-400">
            최소 (정점: 지연 {minPeakLag}, r={minPeakCorr.toFixed(3)})
          </span>
        </div>
      </div>

      {meanPeakLag === 0 && (
        <p className="text-xs text-green-400">
          평균 상관의 정점이 지연 0에 있습니다 (r={meanPeakCorr.toFixed(3)}).
          Action과 State 변화가 시간상 잘 맞습니다.
        </p>
      )}
    </div>
  );
}

// ─── Main Panel ──────────────────────────────────────────────────

interface ActionInsightsPanelProps {
  flatChartData: Record<string, number>[];
  fps: number;
  crossEpisodeData: CrossEpisodeVarianceData | null;
  crossEpisodeLoading: boolean;
  /** Why the dataset sample could not be read; null when it was. */
  crossEpisodeError?: string | null;
  onRetryCrossEpisode?: () => void;
  sourceFrameCount: number;
}

function ActionInsightsPanel({
  flatChartData,
  fps,
  crossEpisodeData,
  crossEpisodeLoading,
  crossEpisodeError = null,
  onRetryCrossEpisode,
  sourceFrameCount,
}: ActionInsightsPanelProps) {
  const [mode, setMode] = useState<"episode" | "dataset">("dataset");
  const showAgg = mode === "dataset" && !!crossEpisodeData;
  const scope = episodePointScope(flatChartData.length, sourceFrameCount);

  return (
    <div className="w-full min-w-0 max-w-5xl mx-auto py-6 space-y-8">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100">동작 분석</h2>
          <p className="text-sm text-[var(--on-glass-2)] mt-1">
            아래 통계는 선택 구간으로 재집계되지 않습니다. 현재 에피소드 전체의{" "}
            {scope.pointCount.toLocaleString()} 표시 점 /{" "}
            {scope.sourceFrameCount?.toLocaleString() ?? "알 수 없는"} 원본
            프레임.
            {scope.sampled !== false &&
              " 샘플 간격은 원본 프레임 간격과 다를 수 있습니다."}{" "}
            에피소드 간 통계는{" "}
            {crossEpisodeData?.numEpisodes ?? "아직 알 수 없는"} 표본 에피소드
            기준입니다.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span
            className={`text-sm ${mode === "episode" ? "text-slate-100 font-medium" : "text-[var(--on-glass-2)]"}`}
          >
            현재 에피소드
          </span>
          <button
            onClick={() =>
              setMode((m) => (m === "episode" ? "dataset" : "episode"))
            }
            className={`episode-switch relative inline-flex items-center w-9 h-5 rounded-full transition-colors shrink-0 ${mode === "dataset" ? "bg-cyan-500" : "bg-[var(--border-input)]"}`}
            aria-label="현재 에피소드 / 데이터셋 표본 통계 전환"
          >
            <span
              className={`inline-block w-3.5 h-3.5 bg-[var(--on-primary)] rounded-full transition-transform ${mode === "dataset" ? "translate-x-[18px]" : "translate-x-[3px]"}`}
            />
          </button>
          <span
            className={`text-sm ${mode === "dataset" ? "text-slate-100 font-medium" : "text-[var(--on-glass-2)]"}`}
          >
            데이터셋 표본
            {crossEpisodeData ? ` (${crossEpisodeData.numEpisodes})` : ""}
          </span>
        </div>
      </div>
      {mode === "dataset" &&
        !crossEpisodeData &&
        crossEpisodeError &&
        !crossEpisodeLoading && (
          <AnalysisLoadError
            label="데이터셋 표본 통계"
            message={crossEpisodeError}
            onRetry={onRetryCrossEpisode}
          />
        )}
      {mode === "dataset" &&
        !crossEpisodeData &&
        (!crossEpisodeError || crossEpisodeLoading) && (
          <p role="status" className="text-sm text-[var(--on-glass-2)]">
            {crossEpisodeLoading
              ? "데이터셋 표본 통계 로딩 중"
              : "데이터셋 표본 통계 없음"}
            {
              " · 자기상관과 시간 정렬은 현재 에피소드 전체 표시 점을 사용합니다."
            }
          </p>
        )}

      <FullscreenWrapper>
        <AutocorrelationSection
          data={flatChartData}
          fps={fps}
          agg={showAgg ? crossEpisodeData?.aggAutocorrelation : null}
          numEpisodes={crossEpisodeData?.numEpisodes}
          episodeSampled={scope.sampled !== false}
        />
      </FullscreenWrapper>
      <FullscreenWrapper>
        <StateActionAlignmentSection
          data={flatChartData}
          fps={fps}
          agg={showAgg ? crossEpisodeData?.aggAlignment : null}
          numEpisodes={crossEpisodeData?.numEpisodes}
          episodeSampled={scope.sampled !== false}
        />
      </FullscreenWrapper>

      {crossEpisodeData?.speedDistribution &&
        crossEpisodeData.speedDistribution.length > 2 && (
          <FullscreenWrapper>
            <SpeedVarianceSection
              distribution={crossEpisodeData.speedDistribution}
              numEpisodes={crossEpisodeData.numEpisodes}
            />
          </FullscreenWrapper>
        )}
      <FullscreenWrapper>
        <VarianceHeatmap
          data={crossEpisodeData}
          loading={crossEpisodeLoading}
        />
      </FullscreenWrapper>
    </div>
  );
}

export default ActionInsightsPanel;
export { ActionVelocitySection, FullscreenWrapper };
