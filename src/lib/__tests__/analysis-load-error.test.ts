import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AnalysisLoadError,
  loadErrorMessage,
} from "@/components/analysis-load-error";
import StatsPanel from "@/components/stats-panel";
import type { DatasetDisplayInfo } from "@/app/[org]/[dataset]/[episode]/fetch-data";

const datasetInfo: DatasetDisplayInfo = {
  repoId: "local/sample",
  total_frames: 100,
  total_episodes: 4,
  fps: 30,
  robot_type: "rby1",
  codebase_version: "v3.0",
  total_tasks: 1,
  dataset_size_mb: 1,
  cameras: [],
};

test("a failed analysis read says so and offers another try", () => {
  const html = renderToStaticMarkup(
    createElement(AnalysisLoadError, {
      label: "프레임 개요",
      message: "fetch head failed 500",
      onRetry: () => {},
    }),
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain("프레임 개요을(를) 불러오지 못했습니다");
  expect(html).toContain("fetch head failed 500");
  expect(html).toContain("다시 시도");
  expect(loadErrorMessage(new Error("boom"))).toBe("boom");
  expect(loadErrorMessage("plain")).toBe("plain");
});

test("the statistics tab tells a failed read apart from no statistics", () => {
  const failed = renderToStaticMarkup(
    createElement(StatsPanel, {
      datasetInfo,
      episodeLengthStats: null,
      loading: false,
      error: "fetch head failed 503",
      onRetry: () => {},
    }),
  );
  expect(failed).toContain("에피소드 길이 통계을(를) 불러오지 못했습니다");
  expect(failed).not.toContain("에피소드 길이 통계 없음");
  const older = renderToStaticMarkup(
    createElement(StatsPanel, {
      datasetInfo: { ...datasetInfo, codebase_version: "v2.1" },
      episodeLengthStats: null,
      loading: false,
    }),
  );
  expect(older).toContain("에피소드 길이 통계 없음");
  expect(older).not.toContain('role="alert"');
});

test("the statistics tab shows the shortest and the longest episode", () => {
  // The same order as loadAllEpisodeLengthsV3: shortest first, longest first.
  const seconds = [2, 3, 4, 5, 6, 7, 8];
  const info = (lengthSeconds: number, episodeIndex: number) => ({
    episodeIndex,
    lengthSeconds,
    frames: lengthSeconds * 30,
  });
  const all = seconds.map(info);
  const html = renderToStaticMarkup(
    createElement(StatsPanel, {
      datasetInfo,
      episodeLengthStats: {
        shortestEpisodes: all.slice(0, 5),
        longestEpisodes: all.slice(-5).reverse(),
        allEpisodeLengths: all,
        meanEpisodeLength: 5,
        medianEpisodeLength: 5,
        stdEpisodeLength: 2,
        episodeLengthHistogram: [],
      },
      loading: false,
    }),
  );
  const value = (label: string) => {
    const text = html
      .slice(html.indexOf(label) + label.length)
      .replace(/<[^>]*>/g, " ");
    return text.trim().split(/\s+/)[0];
  };
  expect(value("가장 짧음")).toBe("2s");
  expect(value("가장 김")).toBe("8s");
});
