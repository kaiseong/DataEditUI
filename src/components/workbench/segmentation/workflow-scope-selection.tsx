"use client";

import type { Dispatch, SetStateAction } from "react";
import type { SegmentationScope } from "@/lib/segmentation-api";
import {
  nextUncoveredEpisodes,
  parseEpisodeRanges,
  randomEpisodes,
} from "@/lib/segmentation-review";

/**
 * Step 2: the episodes and cameras of the batch to make, a sheet each (the
 * legend is the sheet's head).
 */
export function WorkflowScopeSelection({
  episodes,
  setEpisodes,
  allEpisodes,
  episodeText,
  setEpisodeText,
  episodeTextError,
  setEpisodeTextError,
  pick,
  setPickText,
  coverageMarks,
  coveredCount,
  scope,
  chosenEpisodes,
  cameras,
  setCameras,
  workflowCameras,
}: {
  episodes: number[];
  setEpisodes: Dispatch<SetStateAction<number[]>>;
  allEpisodes: number[];
  episodeText: string;
  setEpisodeText: Dispatch<SetStateAction<string>>;
  episodeTextError: string | null;
  setEpisodeTextError: Dispatch<SetStateAction<string | null>>;
  /** The 개수 field: its text, the count the pick buttons use, and why none. */
  pick: { text: string; count: number | null; error: string | null };
  setPickText: Dispatch<SetStateAction<string | null>>;
  coverageMarks: Map<number, "all" | "some">;
  coveredCount: number;
  scope: SegmentationScope;
  chosenEpisodes: Set<number>;
  cameras: string[];
  setCameras: Dispatch<SetStateAction<string[]>>;
  workflowCameras: string[];
}) {
  return (
    <div className="segmentation-selection">
      <fieldset className="segmentation-sheet segmentation-scope-sheet">
        <legend>
          <h2>에피소드 · {episodes.length}개</h2>
        </legend>
        <div className="segmentation-scope-sheet__body">
          <div className="segmentation-selection-actions">
            <button
              className="workbench-button"
              onClick={() => setEpisodes(allEpisodes)}
            >
              전체 선택
            </button>
            <button
              className="workbench-button"
              onClick={() => setEpisodes(allEpisodes.slice(0, 10))}
            >
              앞 10개
            </button>
            <button
              className="workbench-button"
              onClick={() => setEpisodes([])}
            >
              선택 해제
            </button>
          </div>
          <div className="segmentation-episode-picker">
            <label>
              번호·범위
              <input
                value={episodeText}
                placeholder="예: 0-84, 120"
                onChange={(event) => {
                  setEpisodeText(event.target.value);
                  setEpisodeTextError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  const parsed = parseEpisodeRanges(episodeText, allEpisodes);
                  setEpisodeTextError(parsed.error);
                  if (!parsed.error) setEpisodes(parsed.episodes);
                }}
              />
            </label>
            <button
              type="button"
              className="workbench-button"
              onClick={() => {
                const parsed = parseEpisodeRanges(episodeText, allEpisodes);
                setEpisodeTextError(parsed.error);
                if (!parsed.error) setEpisodes(parsed.episodes);
              }}
            >
              범위로 선택
            </button>
            <label>
              개수
              <input
                type="number"
                min={1}
                max={allEpisodes.length || undefined}
                step={1}
                value={pick.text}
                aria-invalid={!!pick.error}
                aria-describedby={
                  pick.error ? "segmentation-pick-error" : undefined
                }
                onChange={(event) => setPickText(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="workbench-button"
              title="번호 순서대로, 선택한 카메라 모두 이미 작업 묶음에 들어간 에피소드는 건너뜁니다."
              disabled={pick.count === null}
              onClick={() =>
                pick.count !== null &&
                setEpisodes(
                  nextUncoveredEpisodes(allEpisodes, coverageMarks, pick.count),
                )
              }
            >
              묶음에 없는 다음 {pick.count ?? (pick.text || "?")}개
            </button>
            <button
              type="button"
              className="workbench-button"
              disabled={pick.count === null}
              onClick={() =>
                pick.count !== null &&
                setEpisodes(randomEpisodes(allEpisodes, pick.count))
              }
            >
              무작위 {pick.count ?? (pick.text || "?")}개
            </button>
          </div>
          {pick.error && (
            <p
              id="segmentation-pick-error"
              className="segmentation-warning"
              role="alert"
            >
              {pick.error}
            </p>
          )}
          {episodeTextError && (
            <p className="segmentation-warning" role="alert">
              {episodeTextError}
            </p>
          )}
          <p className="segmentation-coverage-legend">
            <span>
              <i data-covered="all" aria-hidden /> 선택한 카메라 모두 이미 작업
              묶음에 있음 ({coveredCount}개)
            </span>{" "}
            <span>
              <i data-covered="some" aria-hidden /> 일부 카메라만 있음
            </span>
          </p>
          <div className="segmentation-episode-grid">
            {scope.episodes.map((item) => {
              const mark = coverageMarks.get(item.episode_index);
              return (
                <label
                  key={item.episode_index}
                  data-covered={mark}
                  title={
                    mark === "all"
                      ? "선택한 카메라 모두 이미 작업 묶음에 있습니다."
                      : mark === "some"
                        ? "일부 카메라만 작업 묶음에 있습니다."
                        : undefined
                  }
                >
                  <input
                    type="checkbox"
                    checked={chosenEpisodes.has(item.episode_index)}
                    onChange={(event) =>
                      setEpisodes((current) =>
                        event.target.checked
                          ? [...current, item.episode_index].sort(
                              (a, b) => a - b,
                            )
                          : current.filter(
                              (value) => value !== item.episode_index,
                            ),
                      )
                    }
                  />{" "}
                  {item.episode_index}{" "}
                  {item.length > 0 && <small>{item.length} f</small>}
                  {mark && <i data-covered={mark} aria-hidden />}
                </label>
              );
            })}
          </div>
        </div>
      </fieldset>
      <fieldset className="segmentation-sheet segmentation-scope-sheet">
        <legend>
          <h2>카메라 · {cameras.length}개</h2>
        </legend>
        <div className="segmentation-scope-sheet__body segmentation-camera-grid">
          {workflowCameras.map((key) => (
            <label className="segmentation-camera-choice" key={key}>
              <input
                type="checkbox"
                checked={cameras.includes(key)}
                onChange={(event) =>
                  setCameras((current) =>
                    event.target.checked
                      ? [...current, key]
                      : current.filter((value) => value !== key),
                  )
                }
              />{" "}
              {key}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
