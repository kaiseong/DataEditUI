"use client";

import type { SegmentationScope } from "@/lib/segmentation-api";

type Props = {
  workflowMode: boolean;
  episodeIndex: number;
  chooseEpisode: (nextEpisode: number) => void;
  scope: SegmentationScope;
  videoKey: string;
  chooseVideoKey: (nextVideoKey: string) => void;
};

/** Outside the workflow: the section title and the episode and camera pickers. */
export function EditorSourceFields({
  workflowMode,
  episodeIndex,
  chooseEpisode,
  scope,
  videoKey,
  chooseVideoKey,
}: Props) {
  return (
    <>
      {!workflowMode && (
        <div className="segmentation-section-title">
          <h2>원본과 범위</h2>
          <p>
            SAM 힌트로 객체 경계를 찾고, 객체별로 남기거나 제거할지 지정합니다.
          </p>
        </div>
      )}
      {!workflowMode && (
        <div className="segmentation-fields">
          <label>
            <span>에피소드</span>
            <select
              value={episodeIndex}
              disabled={workflowMode}
              onChange={(event) => chooseEpisode(Number(event.target.value))}
            >
              {scope.episodes.map((item) => (
                <option key={item.episode_index} value={item.episode_index}>
                  Episode {item.episode_index} · {item.length} frames
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Camera key</span>
            <select
              value={videoKey}
              disabled={workflowMode}
              onChange={(event) => chooseVideoKey(event.target.value)}
            >
              {scope.video_keys.map((key) => (
                <option key={key}>{key}</option>
              ))}
            </select>
          </label>
        </div>
      )}
    </>
  );
}
