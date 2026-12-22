import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ViewerErrorPage from "@/app/[org]/[dataset]/[episode]/error";
import { DoctorFrame } from "@/components/doctor-frame";
import { FlagAllBtn, FlagBtn } from "@/components/flag-buttons";
import { ViewerError } from "@/components/viewer-error";
import { FlaggedEpisodesProvider } from "@/context/flagged-episodes-context";

describe("viewer error screens", () => {
  test("the dataset error is drawn with theme tokens, not fixed reds", () => {
    const html = renderToStaticMarkup(
      createElement(ViewerError, {
        title: "데이터셋을 열 수 없습니다",
        message: "meta/info.json 404",
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("bg-[var(--bg)]");
    expect(html).toContain("text-[var(--danger)]");
    // The cause in the body text colour, readable on a white card too.
    expect(html).toMatch(
      /text-\[var\(--text-primary\)\]">meta\/info\.json 404/,
    );
    expect(html).not.toMatch(/(?:text|bg|border)-(?:red|slate)-\d/);
    expect(html).not.toContain("다시 시도");
  });

  test("the route error page is in Korean and offers a retry", () => {
    const html = renderToStaticMarkup(
      createElement(ViewerErrorPage, {
        error: new Error("boom"),
        reset: () => {},
      }),
    );
    expect(html).toContain("화면을 표시하지 못했습니다");
    expect(html).toContain("boom");
    expect(html).toMatch(
      /<button type="button" class="workbench-button[^"]*">다시 시도<\/button>/,
    );
    expect(html).not.toContain("Something went wrong");
    expect(html).not.toMatch(/bg-slate-9\d\d|bg-red-500/);
  });
});

test("the lerobot-doctor frame waits hidden on the theme surface with a notice", () => {
  const html = renderToStaticMarkup(
    createElement(DoctorFrame, {
      src: "https://jashshah999-lerobot-doctor.hf.space/?dataset=org/name",
    }),
  );
  // The box gives the surface and the outline; the frame stays hidden until
  // its page loads, since under the dark theme browsers can paint the frame's
  // first blank (light scheme) page white over any frame background.
  expect(html).toMatch(
    /^<div class="[^"]*\boverflow-hidden rounded-md border border-slate-700 bg-\[var\(--surface-0\)\]"><iframe /,
  );
  expect(html).toMatch(
    /<iframe [^>]*title="lerobot-doctor" class="invisible h-full w-full"/,
  );
  expect(html).not.toContain("bg-white");
  expect(html).toMatch(/role="status"[^>]*>lerobot-doctor를 불러오는 중/);
  // The notice names the link above the frame as it reads.
  expect(html).toContain("‘새 탭에서 열기’로도 열 수 있습니다");
  expect(html).not.toContain("Open in new tab");
  expect(html).toContain(
    'sandbox="allow-scripts allow-same-origin allow-popups allow-forms"',
  );
});

test("analysis Flag buttons: Korean labels, the Flag colour, visible when off", () => {
  const html = renderToStaticMarkup(
    createElement(
      FlaggedEpisodesProvider,
      { profileId: null },
      createElement(FlagBtn, { id: 7 }),
      createElement(FlagAllBtn, { ids: [1, 2] }),
    ),
  );
  expect(html).toContain('aria-pressed="false"');
  expect(html).toContain('aria-label="에피소드 7 검토 표시 추가"');
  expect(html).toContain('title="검토 표시 (Eval 배정 아님)"');
  expect(html).toContain("모두 검토 표시");
  expect(html).toContain("text-[var(--text-muted)] hover:text-flag");
  expect(html).not.toMatch(/Flag for review|Unflag|cyan|orange|opacity-0/);
});

test("the viewer calls the Flag 검토 표시 in every Korean label and notice", async () => {
  // Recipe options keep their names (‘Flag만’, ‘Flag 제외’) and the
  // description ties the two once: 검토 표시(Flag).
  for (const path of [
    "src/app/[org]/[dataset]/[episode]/episode-viewer.tsx",
    "src/components/filtering-panel.tsx",
    "src/components/side-nav.tsx",
    "src/components/flag-buttons.tsx",
    "src/components/overview-panel.tsx",
    "src/context/flagged-episodes-context.tsx",
  ]) {
    const source = await Bun.file(path).text();
    expect({
      path,
      mixed: source.match(
        /검토 Flag|Flag[를는가로와의도]|Flag (?:추가|해제|확인 중|저장 중|연결 오류|에피소드)/g,
      ),
    }).toEqual({ path, mixed: null });
  }
});
