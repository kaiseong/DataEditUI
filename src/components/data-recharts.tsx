"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  useTime,
  useTimeActions,
  useFrameTimeline,
} from "../context/time-context";
import { useHiddenList } from "../context/viewer-preferences-context";
import {
  timelineRows,
  mergeAnalysisGroups,
} from "@/app/[org]/[dataset]/[episode]/analysis-data";
import {
  closestPointIndex,
  createHoverStore,
  cursorFraction,
  type HoverStore,
} from "@/lib/chart-cursor";
import { CHART_SERIES_COLORS } from "@/utils/constants";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
} from "recharts";

type ChartRow = Record<string, number | Record<string, number>>;

type DataGraphProps = {
  data: ChartRow[][];
  onChartsReady?: () => void;
};

const SERIES_NAME_DELIMITER = " | ";

// The plot area sits inside the chart by the margin plus the axes; the time
// cursor is drawn over the chart at the same place.
const PLOT_MARGIN = { top: 12, right: 12, left: -8, bottom: 8 };
const Y_AXIS_WIDTH = 55;
const X_AXIS_HEIGHT = 30;
const PLOT_AREA = {
  left: PLOT_MARGIN.left + Y_AXIS_WIDTH,
  right: PLOT_MARGIN.right,
  top: PLOT_MARGIN.top,
  bottom: PLOT_MARGIN.bottom + X_AXIS_HEIGHT,
};

export const DataRecharts = React.memo(
  ({ data, onChartsReady }: DataGraphProps) => {
    const frameTimestamps = useFrameTimeline();
    const scopedData = useMemo(
      () => data.map((group) => [...timelineRows(group, frameTimestamps)]),
      [data, frameTimestamps],
    );
    // The hovered time goes to the value read-outs only, so moving the mouse
    // does not draw every chart again.
    const [hover] = useState(createHoverStore);
    const [expanded, setExpanded] = useState(false);

    useEffect(() => {
      if (typeof onChartsReady === "function") onChartsReady();
    }, [onChartsReady]);

    const combinedData = useMemo(
      () => (expanded ? mergeAnalysisGroups(scopedData) : []),
      [scopedData, expanded],
    );

    if (!Array.isArray(data) || data.length === 0) return null;

    return (
      <div>
        <p className="mb-3 text-sm text-[var(--on-glass-2)]">
          표시 점은 로딩 시 샘플링될 수 있습니다. 별도 진행률 피드는 시간
          기준으로 표시합니다.
        </p>
        {data.length > 1 && (
          <div className="flex justify-end mb-2">
            <button
              onClick={() => setExpanded((v) => !v)}
              className="workbench-button"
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
                {expanded ? (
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
              {expanded ? "차트 나누기" : "차트 합치기"}
            </button>
          </div>
        )}

        {expanded ? (
          <SingleDataGraph data={combinedData} hover={hover} tall />
        ) : (
          <div className="grid md:grid-cols-2 grid-cols-1 gap-4">
            {scopedData.map((group, idx) => (
              <SingleDataGraph key={idx} data={group} hover={hover} />
            ))}
          </div>
        )}
      </div>
    );
  },
);

// Draws the lines once per data or series change; the time cursor and the
// value read-outs below follow the playback time by themselves.
const SingleDataGraph = React.memo(
  ({
    data,
    hover,
    tall,
  }: {
    data: ChartRow[];
    hover: HoverStore;
    tall?: boolean;
  }) => {
    const { seek } = useTimeActions();
    const flattenRow = useCallback(
      (row: Record<string, number | Record<string, number>>, prefix = "") => {
        const result: Record<string, number> = {};
        for (const [key, value] of Object.entries(row)) {
          // Special case: if this is a group value that is a primitive, assign to prefix.key
          if (typeof value === "number") {
            if (prefix) {
              result[`${prefix}${SERIES_NAME_DELIMITER}${key}`] = value;
            } else {
              result[key] = value;
            }
          } else if (
            value !== null &&
            typeof value === "object" &&
            !Array.isArray(value)
          ) {
            // If it's an object, recurse
            Object.assign(
              result,
              flattenRow(
                value,
                prefix ? `${prefix}${SERIES_NAME_DELIMITER}${key}` : key,
              ),
            );
          }
        }
        if ("timestamp" in row && typeof row["timestamp"] === "number") {
          result["timestamp"] = row["timestamp"];
        }
        return result;
      },
      [],
    );

    // Flatten all rows for recharts
    const chartData = useMemo(
      () => data.map((row) => flattenRow(row)),
      [data, flattenRow],
    );

    // dataKeys is purely derived from chartData — compute it during render,
    // not via a useState + useEffect that would force an extra render and
    // briefly leak the previous chart's keys after `data` changes.
    const dataKeys = useMemo(() => {
      return [
        ...new Set(
          chartData.flatMap((row) =>
            Object.keys(row).filter((key) => key !== "timestamp"),
          ),
        ),
      ];
    }, [chartData]);

    // Column toggles are kept as the hidden series of the whole dataset, so a
    // series hidden on one episode stays hidden on the next; new series show.
    const [hiddenKeys, setHiddenKeys] = useHiddenList("series");
    const visibleKeys = useMemo(() => {
      const hidden = new Set(hiddenKeys);
      return dataKeys.filter((key) => !hidden.has(key));
    }, [dataKeys, hiddenKeys]);

    const { groups, singles, groupColorMap } = useMemo(() => {
      const grouped: Record<string, string[]> = {};
      const singleList: string[] = [];
      dataKeys.forEach((key) => {
        const parts = key.split(SERIES_NAME_DELIMITER);
        if (parts.length > 1) {
          const group = parts[0];
          if (!grouped[group]) grouped[group] = [];
          grouped[group].push(key);
        } else {
          singleList.push(key);
        }
      });

      const allGroups = [...Object.keys(grouped), ...singleList];
      const colorMap: Record<string, string> = {};
      allGroups.forEach((group, idx) => {
        colorMap[group] = CHART_SERIES_COLORS[idx % CHART_SERIES_COLORS.length];
      });
      return { groups: grouped, singles: singleList, groupColorMap: colorMap };
    }, [dataKeys]);

    const handleMouseLeave = () => {
      hover.set(null);
    };

    const handleClick = (
      data: { activePayload?: { payload: { timestamp: number } }[] } | null,
    ) => {
      if (data?.activePayload?.length) {
        seek(data.activePayload[0].payload.timestamp);
      }
    };

    // Derive chart title from the grouped feature names
    const chartTitle = useMemo(() => {
      const featureNames = Object.keys(groups);
      if (featureNames.length > 0) {
        const suffixes = featureNames.map((g) => {
          const parts = g.split(SERIES_NAME_DELIMITER);
          return parts[parts.length - 1];
        });
        return suffixes.join(", ");
      }
      return singles.join(", ");
    }, [groups, singles]);

    if (!chartData.length) {
      return (
        <p className="panel p-4 text-sm text-slate-400">
          이 구간에 표시할 차트 점이 없습니다. 샘플링되지 않은 원본 프레임
          선택은 유지됩니다.
        </p>
      );
    }

    return (
      <div className="w-full panel p-3">
        {chartTitle && (
          <p
            className="text-xs font-medium text-slate-300 mb-1 px-1 truncate"
            title={chartTitle}
          >
            {chartTitle}
          </p>
        )}
        <div
          className={`relative w-full ${tall ? "h-[500px]" : "h-72"}`}
          onMouseLeave={handleMouseLeave}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart
              data={chartData}
              syncId="episode-sync"
              margin={PLOT_MARGIN}
              onClick={handleClick}
              onMouseMove={(state) => {
                const payload = state?.activePayload?.[0]?.payload as
                  | { timestamp?: number }
                  | undefined;
                hover.set(payload?.timestamp ?? null);
              }}
              onMouseLeave={handleMouseLeave}
            >
              <CartesianGrid
                strokeDasharray="3 3"
                stroke="var(--chart-grid)"
                strokeOpacity={0.6}
              />
              <XAxis
                dataKey="timestamp"
                type="number"
                domain={[
                  chartData.at(0)?.timestamp ?? 0,
                  chartData.at(-1)?.timestamp ?? 0,
                ]}
                tickFormatter={(v: number) => `${v.toFixed(1)}s`}
                stroke="var(--chart-reference)"
                tick={{ fontSize: 12, fill: "var(--chart-axis)" }}
                minTickGap={30}
                height={X_AXIS_HEIGHT}
                allowDataOverflow={true}
              />
              <YAxis
                domain={["auto", "auto"]}
                stroke="var(--chart-reference)"
                tick={{ fontSize: 12, fill: "var(--chart-axis)" }}
                width={Y_AXIS_WIDTH}
                allowDataOverflow={true}
                tickFormatter={(v: number) => {
                  if (v === 0) return "0";
                  const abs = Math.abs(v);
                  if (abs < 0.01 || abs >= 10000) return v.toExponential(1);
                  return Number(v.toFixed(2)).toString();
                }}
              />

              {/* Only the hover cursor, shared by the charts through syncId. */}
              <Tooltip
                content={() => null}
                cursor={{ stroke: "var(--chart-axis)" }}
                isAnimationActive={false}
              />

              {dataKeys.map((key) => {
                const group = key.includes(SERIES_NAME_DELIMITER)
                  ? key.split(SERIES_NAME_DELIMITER)[0]
                  : key;
                const color = groupColorMap[group];
                let strokeDasharray: string | undefined = undefined;
                if (groups[group] && groups[group].length > 1) {
                  const idxInGroup = groups[group].indexOf(key);
                  if (idxInGroup > 0) strokeDasharray = "5 5";
                }
                return (
                  visibleKeys.includes(key) && (
                    <Line
                      key={key}
                      type="monotone"
                      dataKey={key}
                      name={key}
                      stroke={color}
                      strokeDasharray={strokeDasharray}
                      dot={false}
                      activeDot={false}
                      strokeWidth={1.5}
                      isAnimationActive={false}
                    />
                  )
                );
              })}
            </LineChart>
          </ResponsiveContainer>
          <TimeCursor
            first={chartData.at(0)?.timestamp ?? 0}
            last={chartData.at(-1)?.timestamp ?? 0}
          />
        </div>
        <ChartReadout
          chartData={chartData}
          hover={hover}
          groups={groups}
          singles={singles}
          groupColorMap={groupColorMap}
          visibleKeys={visibleKeys}
          setHiddenKeys={setHiddenKeys}
        />
      </div>
    );
  },
); // End React.memo

/** The playback time as a line over the plot, outside the chart's drawing. */
function TimeCursor({ first, last }: { first: number; last: number }) {
  const { currentTime } = useTime();
  const fraction = cursorFraction(currentTime, first, last);
  if (fraction === null) return null;
  return (
    <div aria-hidden className="pointer-events-none absolute" style={PLOT_AREA}>
      <div
        className="absolute inset-y-0"
        style={{
          left: `${fraction * 100}%`,
          width: 1.5,
          marginLeft: -0.75,
          background: "var(--accent)",
          opacity: 0.7,
        }}
      />
    </div>
  );
}

type LegendProps = {
  groups: Record<string, string[]>;
  singles: string[];
  groupColorMap: Record<string, string>;
  visibleKeys: string[];
  setHiddenKeys: Dispatch<SetStateAction<string[]>>;
};

/** The values at the hovered point, or at the playback time. */
function ChartReadout({
  chartData,
  hover,
  ...legend
}: LegendProps & {
  chartData: Record<string, number>[];
  hover: HoverStore;
}) {
  const { currentTime } = useTime();
  const hoveredTime = useSyncExternalStore(
    hover.subscribe,
    hover.get,
    () => null,
  );
  const point =
    chartData[closestPointIndex(chartData, hoveredTime ?? currentTime)] ?? {};
  return (
    <>
      <p className="mt-2 text-xs text-slate-400 tabular">
        {chartData.length.toLocaleString()} 표시 점 · 값 기준 시각{" "}
        {point.timestamp?.toFixed(6)}s
        {" (가장 가까운 표시 점, 원본 프레임과 다를 수 있음)"}
      </p>
      <SeriesLegend {...legend} values={point} />
    </>
  );
}

/** Series toggles with each series' value next to it. */
export function SeriesLegend({
  groups,
  singles,
  groupColorMap,
  visibleKeys,
  setHiddenKeys,
  values,
}: LegendProps & { values: Record<string, number> }) {
  const isGroupChecked = (group: string) =>
    groups[group].every((k) => visibleKeys.includes(k));
  const isGroupIndeterminate = (group: string) =>
    groups[group].some((k) => visibleKeys.includes(k)) &&
    !isGroupChecked(group);

  const handleGroupCheckboxChange = (group: string) => {
    if (isGroupChecked(group)) {
      // Uncheck all children
      setHiddenKeys((prev) => Array.from(new Set([...prev, ...groups[group]])));
    } else {
      // Check all children
      setHiddenKeys((prev) => prev.filter((k) => !groups[group].includes(k)));
    }
  };

  const handleCheckboxChange = (key: string) => {
    setHiddenKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  return (
    <div className="flex flex-wrap gap-x-5 gap-y-2 px-1 pt-2">
      {Object.entries(groups).map(([group, children]) => {
        const color = groupColorMap[group];
        return (
          <div key={group}>
            <label className="episode-check flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={isGroupChecked(group)}
                ref={(el) => {
                  if (el) el.indeterminate = isGroupIndeterminate(group);
                }}
                onChange={() => handleGroupCheckboxChange(group)}
                className="size-3"
                style={{ accentColor: color }}
              />
              <span className="text-xs font-semibold text-slate-200">
                {group}
              </span>
            </label>
            <div className="pl-5 flex flex-col">
              {children.map((key) => {
                const label = key.split(SERIES_NAME_DELIMITER).pop() ?? key;
                return (
                  <label
                    key={key}
                    className="episode-check flex items-center gap-1.5 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={visibleKeys.includes(key)}
                      onChange={() => handleCheckboxChange(key)}
                      className="size-2.5"
                      style={{ accentColor: color }}
                    />
                    <span
                      className={`text-xs ${visibleKeys.includes(key) ? "text-slate-300" : "text-slate-500"}`}
                    >
                      {label}
                    </span>
                    <span
                      className={`text-xs font-mono tabular-nums ml-1 ${visibleKeys.includes(key) ? "text-cyan-200" : "text-slate-600"}`}
                    >
                      {typeof values[key] === "number"
                        ? values[key].toFixed(2)
                        : "–"}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
      {singles.map((key) => {
        const color = groupColorMap[key];
        return (
          <label
            key={key}
            className="episode-check flex items-center gap-1.5 cursor-pointer select-none"
          >
            <input
              type="checkbox"
              checked={visibleKeys.includes(key)}
              onChange={() => handleCheckboxChange(key)}
              className="size-3"
              style={{ accentColor: color }}
            />
            <span
              className={`text-xs ${visibleKeys.includes(key) ? "text-slate-200" : "text-slate-500"}`}
            >
              {key}
            </span>
            <span
              className={`text-xs font-mono tabular-nums ml-1 ${visibleKeys.includes(key) ? "text-cyan-200" : "text-slate-600"}`}
            >
              {typeof values[key] === "number" ? values[key].toFixed(2) : "–"}
            </span>
          </label>
        );
      })}
    </div>
  );
}

SingleDataGraph.displayName = "SingleDataGraph";
DataRecharts.displayName = "DataGraph";
export default DataRecharts;
