import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Sidebar from "@/components/side-nav";
import { FlaggedEpisodesProvider } from "@/context/flagged-episodes-context";
import type { DatasetDisplayInfo } from "@/app/[org]/[dataset]/[episode]/fetch-data";

const datasetInfo: DatasetDisplayInfo = {
  repoId: "local/sample",
  total_frames: 100,
  total_episodes: 10,
  fps: 30,
  robot_type: "rby1",
  codebase_version: "v3.0",
  total_tasks: 1,
  dataset_size_mb: 1,
  cameras: [],
};
const episodes = Array.from({ length: 10 }, (_, episode) => episode);

function renderSidebar(draftEpisodes: ReadonlySet<number> = new Set()) {
  return renderToStaticMarkup(
    createElement(
      FlaggedEpisodesProvider,
      { profileId: null },
      createElement(Sidebar, {
        datasetInfo,
        episodes,
        draftEpisodes,
        paginatedEpisodes: episodes,
        episodeId: 0,
        totalPages: 1,
        currentPage: 1,
        prevPage: () => {},
        nextPage: () => {},
        showFlaggedOnly: false,
        onShowFlaggedOnlyChange: () => {},
        onEpisodeNavigate: () => {},
      }),
    ),
  );
}

test("the episode list has a number field and marks unsaved drafts", () => {
  const html = renderSidebar(new Set([3]));
  expect(html).toContain("번호로 이동 (0–9)");
  expect(html).toContain("에피소드 번호로 이동");
  expect(html.match(/>초안</g)).toHaveLength(1);
  expect(html).toContain("에피소드 3<span");
  // The marker is muted and dashed: amber and orange would read as the Flag
  // (--flag) on the same row.
  const marker = /<span[^>]*>초안<\/span>/.exec(html)?.[0] ?? "";
  expect(marker).toContain("var(--text-muted)");
  expect(marker).toContain("dashed");
  expect(marker).not.toMatch(/--warn|orange|amber/);
});

test("every row shows its Flag button, muted until the episode is flagged", () => {
  const flags = [
    ...renderSidebar().matchAll(
      /<button[^>]*aria-label="에피소드 \d+ 검토 표시 추가"[^>]*>/g,
    ),
  ].map(([button]) => button);
  expect(flags).toHaveLength(episodes.length);
  for (const button of flags) {
    expect(button).toContain('aria-pressed="false"');
    expect(button).toContain("text-[var(--text-muted)] hover:text-flag");
    // Always visible, not only on hover (opacity-0).
    expect(button).not.toContain("opacity-0");
  }
});
