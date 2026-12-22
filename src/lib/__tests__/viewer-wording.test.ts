import { expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ActionInsightsPanel, {
  ActionVelocitySection,
} from "@/components/action-insights-panel";
import FilteringPanel from "@/components/filtering-panel";
import OverviewPanel, { FlaggedOnlyToggle } from "@/components/overview-panel";
import PlaybackBar from "@/components/playback-bar";
import StatsPanel from "@/components/stats-panel";
import { FlaggedEpisodesProvider } from "@/context/flagged-episodes-context";
import { TimeProvider } from "@/context/time-context";
import {
  MAX_CROSS_EPISODE_SAMPLE,
  type CrossEpisodeVarianceData,
  type DatasetDisplayInfo,
} from "@/app/[org]/[dataset]/[episode]/fetch-data";

function withFlags(child: ReactElement) {
  return renderToStaticMarkup(
    createElement(FlaggedEpisodesProvider, { profileId: null }, child),
  );
}

test("the frame overview's flag filter wears the Flag colour and name of the episode list's", () => {
  const on = renderToStaticMarkup(
    createElement(FlaggedOnlyToggle, {
      count: 3,
      pressed: true,
      onToggle: () => {},
    }),
  );
  expect(on).toContain('aria-pressed="true"');
  // On the surface fill, not a bg-flag/15 tint: there the Flag text would be
  // 2.68:1 on the light theme's wash.
  expect(on).toContain(
    "border border-flag bg-[var(--surface-0)] text-flag shadow-[0_0_0_1px_var(--surface-0)]",
  );
  expect(on).toContain('title="검토 표시한 에피소드만 보기"');
  expect(on).toMatch(/<\/svg>검토 표시 · 3<\/button>$/);
  expect(on).not.toMatch(/cyan|Flagged only/);
  const off = renderToStaticMarkup(
    createElement(FlaggedOnlyToggle, {
      count: 3,
      pressed: false,
      onToggle: () => {},
    }),
  );
  expect(off).toContain('aria-pressed="false"');
  expect(off).not.toContain("text-flag");
});

test("the frame overview speaks Korean while loading and when empty", () => {
  expect(
    withFlags(createElement(OverviewPanel, { data: null, loading: true })),
  ).toContain("에피소드 프레임을 불러오는 중…");
  const data = { cameras: [], framesByCamera: {} };
  expect(
    withFlags(createElement(OverviewPanel, { data, loading: false })),
  ).toContain("보여 줄 에피소드 프레임이 없습니다.");
  const flaggedOnly = withFlags(
    createElement(OverviewPanel, {
      data,
      loading: false,
      flaggedOnly: true,
      onFlaggedOnlyChange: () => {},
    }),
  );
  expect(flaggedOnly).toContain("보여 줄 검토 표시 에피소드가 없습니다.");
  expect(flaggedOnly).toMatch(/<button type="button"[^>]*>모든 에피소드 보기/);
  expect(flaggedOnly).not.toMatch(/Loading|No flagged|Show all/);
});

test("the playback buttons are named in Korean", () => {
  const html = renderToStaticMarkup(
    createElement(TimeProvider, { duration: 10 }, createElement(PlaybackBar)),
  );
  for (const name of ["5초 뒤로", "5초 앞으로", "처음으로 되감기"]) {
    expect(html).toContain(`title="${name}" aria-label="${name}"`);
  }
  expect(html).toContain('title="재생 (Space)" aria-label="재생"');
  expect(html).not.toMatch(/Jump|Rewind|Toggle with Space/);
});

const sample: CrossEpisodeVarianceData = {
  actionNames: ["action | x", "action | y"],
  timeBins: [0, 0.5, 1],
  variance: [
    [0.1, 0.2],
    [0.3, 0.4],
    [0.5, 0.6],
  ],
  numEpisodes: 5,
  lowMovementEpisodes: [],
  aggVelocity: [],
  aggAutocorrelation: null,
  speedDistribution: [1, 2, 3, 4, 5].map((episodeIndex) => ({
    episodeIndex,
    speed: episodeIndex / 10,
  })),
  jerkyEpisodes: [],
  aggAlignment: null,
};

test("the action analysis headings, verdicts and stats are Korean", () => {
  const html = renderToStaticMarkup(
    createElement(ActionInsightsPanel, {
      flatChartData: [],
      fps: 30,
      crossEpisodeData: sample,
      crossEpisodeLoading: false,
      sourceFrameCount: 0,
    }),
  );
  expect(html).toContain("에피소드 간 동작 분산");
  expect(html).toContain("시연 속도 편차");
  // speeds 0.1–0.5: CV 0.47, above 0.4.
  expect(html).toContain("판정: <span");
  expect(html).toContain("편차 큼");
  for (const label of ["평균", "중앙값", "표준편차", "에피소드 진행률"]) {
    expect(html).toContain(label);
  }
  expect(html).toContain('title="설명 보기" aria-label="설명 보기"');
  expect(html).toContain('title="전체 화면" aria-label="전체 화면"');
  expect(html).not.toMatch(
    /Cross-Episode|Demonstrator|Verdict|High variance|Episode progress|Toggle description|Fullscreen/,
  );
  const loading = renderToStaticMarkup(
    createElement(ActionInsightsPanel, {
      flatChartData: [],
      fps: 30,
      crossEpisodeData: null,
      crossEpisodeLoading: true,
      sourceFrameCount: 0,
    }),
  );
  expect(loading).toContain("에피소드 간 동작 분산");
  expect(loading).toContain(
    `데이터셋 표본(최대 ${MAX_CROSS_EPISODE_SAMPLE}개 에피소드)을 불러오는 중…`,
  );
});

test("the velocity verdict names its dimensions in Korean", () => {
  const stat = {
    std: 0.1,
    maxAbs: 0.2,
    bins: [1, 2, 3],
    lo: -0.1,
    hi: 0.1,
    motorRange: 1,
  };
  const html = withFlags(
    createElement(ActionVelocitySection, {
      data: [],
      agg: [
        { ...stat, name: "x" },
        { ...stat, name: "gripper", discrete: true },
        { ...stat, name: "z", inactive: true },
      ],
      numEpisodes: 5,
      jerkyEpisodes: [{ episodeIndex: 7, meanAbsDelta: 0.5 }],
    }),
  );
  expect(html).toContain("동작 속도 (Δa) — 부드러움 지표");
  expect(html).toContain("종합 판정:");
  expect(html).toContain("거침");
  expect(html).toContain("거침 1개 (x)");
  expect(html).toContain(
    "이산값 1개 (gripper); 움직임 없음 1개 (z) — 판정에서 제외",
  );
  expect(html).toContain("gripper<span");
  expect(html).toContain(">(이산값)</span>");
  expect(html).toContain(">(움직임 없음)</span>");
  expect(html).toContain("가장 거친 에피소드");
  expect(html).toContain("평균 |Δa|");
  expect(html).not.toMatch(/Overall|Jerky|Smooth|excluded|Most Jerky|ep 7/);
});

test("the filtering tab heading and sample loading line are Korean", () => {
  const html = withFlags(
    createElement(FilteringPanel, {
      repoId: "local/sample",
      totalEpisodes: 10,
      showCliCommands: false,
      crossEpisodeData: null,
      crossEpisodeLoading: true,
      episodeLengthStats: null,
      flatChartData: [],
    }),
  );
  expect(html).toContain(">선별</h2>");
  expect(html).toContain(
    `데이터셋 표본(최대 ${MAX_CROSS_EPISODE_SAMPLE}개 에피소드)을 불러오는 중…`,
  );
  expect(html).not.toMatch(/Filtering|Loading cross-episode/);
});

test("the statistics tab cards are Korean", () => {
  const datasetInfo: DatasetDisplayInfo = {
    repoId: "local/sample",
    total_frames: 30 * 3900,
    total_episodes: 4,
    fps: 30,
    robot_type: null,
    codebase_version: "v3.0",
    total_tasks: 1,
    dataset_size_mb: 1,
    cameras: [{ name: "observation.images.cam_high", width: 640, height: 480 }],
  };
  const html = renderToStaticMarkup(
    createElement(StatsPanel, {
      datasetInfo,
      episodeLengthStats: null,
      loading: true,
    }),
  );
  for (const label of [
    "로봇 종류",
    "알 수 없음",
    "데이터셋 버전",
    "Task 수",
    "전체 프레임",
    "전체 에피소드",
    "전체 녹화 시간",
    "1시간 5분",
    "카메라 해상도",
    "에피소드 통계를 계산하는 중…",
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toMatch(/Robot Type|Total |Camera Resolutions|Computing/);
});
