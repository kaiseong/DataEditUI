import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SystemBadgeView,
  SystemNoticesView,
} from "../../components/workbench/system-status";
import { OtherTabProfileNotice } from "../../components/workbench/profile-context";
import {
  HEALTH_CHECK_MS,
  INITIAL_SYSTEM_STATUS,
  isNewWebBuild,
  nextCheckDelay,
  nextSystemStatus,
  OFFLINE_RETRY_MS,
  systemBadgeState,
  versionText,
  type SystemStatus,
} from "../system-status";
import type { SystemHealth } from "../workbench-api";

const health: SystemHealth = {
  ok: true,
  service: "datasetui-workbench",
  database: "ok",
  queue: "ok",
  schema_versions: [1, 2],
  version: { release: "2026.12", commit: "1a2b3c4" },
  queues: [
    { queue: "cpu", workers: 0, served: true },
    { queue: "io", workers: 1, served: true },
  ],
  notice: null,
};
const notice = {
  message: "곧 서버를 업데이트합니다.",
  until: "2026-11-14T10:00:00+00:00",
};

describe("system status", () => {
  test("a failed check keeps the last answer and the notice it announced", () => {
    const beforeExpiry = Date.parse("2026-11-14T09:50:00+00:00");
    const announced = nextSystemStatus(
      INITIAL_SYSTEM_STATUS,
      { ...health, notice },
      "build-a",
      beforeExpiry,
    );
    expect(announced.notice).toEqual(notice);
    const restarting = nextSystemStatus(announced, null, null, beforeExpiry);
    expect(restarting.reachable).toBe(false);
    expect(restarting.health).toBe(announced.health);
    expect(restarting.notice).toEqual(notice);
    expect(restarting.servedBuild).toBe("build-a");
    expect(nextCheckDelay(restarting)).toBe(OFFLINE_RETRY_MS);
    const back = nextSystemStatus(restarting, health, "build-b");
    expect(back.notice).toBeNull();
    expect(nextCheckDelay(back)).toBe(HEALTH_CHECK_MS);
  });

  test("a kept notice ends at its own expiry while the server stays away", () => {
    const announced = nextSystemStatus(
      INITIAL_SYSTEM_STATUS,
      { ...health, notice },
      null,
      Date.parse("2026-11-14T09:50:00+00:00"),
    );
    const expired = nextSystemStatus(
      announced,
      null,
      null,
      Date.parse("2026-11-14T10:00:01+00:00"),
    );
    expect(expired.notice).toBeNull();
    expect(systemBadgeState(expired).label).toBe("연결 끊김 · 자동 재시도");
    // The server writes microseconds; an unreadable time keeps the notice.
    const precise = { ...notice, until: "2026-11-14T10:00:00.250000+00:00" };
    expect(
      nextSystemStatus(
        { ...announced, notice: precise },
        null,
        null,
        Date.parse("2026-11-14T10:00:00.100+00:00"),
      ).notice,
    ).toEqual(precise);
    const unreadable = { ...notice, until: "soon" };
    expect(
      nextSystemStatus({ ...announced, notice: unreadable }, null, null).notice,
    ).toEqual(unreadable);
  });

  test("the badge says why it is not green", () => {
    expect(systemBadgeState(INITIAL_SYSTEM_STATUS).label).toBe("확인 중");
    const online: SystemStatus = nextSystemStatus(
      INITIAL_SYSTEM_STATUS,
      health,
      null,
    );
    expect(systemBadgeState(online).tone).toBe("ok");
    expect(systemBadgeState({ ...online, reachable: false }).label).toBe(
      "연결 끊김 · 자동 재시도",
    );
    expect(
      systemBadgeState({ ...online, reachable: false, notice }).label,
    ).toBe("업데이트 중 · 자동 재시도");
    const unserved = nextSystemStatus(
      INITIAL_SYSTEM_STATUS,
      {
        ...health,
        queues: [{ queue: "gpu", workers: 0, served: false }],
      },
      null,
    );
    const warning = systemBadgeState(unserved);
    expect(warning.tone).toBe("warn");
    expect(warning.title).toContain("GPU 분할");
    // A server without the queue report is not a warning.
    const bare = nextSystemStatus(
      INITIAL_SYSTEM_STATUS,
      { ...health, queues: undefined, version: undefined },
      null,
    );
    expect(systemBadgeState(bare).tone).toBe("ok");
    expect(versionText(bare.health, "")).toBeNull();
  });

  test("version names the server and the screen", () => {
    expect(versionText(health, "2026.11")).toBe(
      "서버 2026.12 (1a2b3c4) · 화면 2026.11",
    );
    expect(versionText(health, "")).toBe("서버 2026.12 (1a2b3c4)");
    expect(versionText(null, "2026.12")).toBe("화면 2026.12");
  });

  test("a new web build is only reported when both builds are known", () => {
    expect(isNewWebBuild("build-a", "build-b")).toBe(true);
    expect(isNewWebBuild("build-a", "build-a")).toBe(false);
    expect(isNewWebBuild("build-a", null)).toBe(false);
    expect(isNewWebBuild("", "build-b")).toBe(false);
  });

  test("badge and banners render the state", () => {
    const offline = renderToStaticMarkup(
      createElement(SystemBadgeView, {
        status: { ...INITIAL_SYSTEM_STATUS, reachable: false },
      }),
    );
    expect(offline).toContain("system-badge--offline");
    expect(offline).toContain("자동 재시도");

    // The versions are part of the badge's title only.
    const connected = renderToStaticMarkup(
      createElement(SystemBadgeView, {
        status: nextSystemStatus(INITIAL_SYSTEM_STATUS, health, null),
        webRelease: "2026.11",
      }),
    );
    expect(connected).toContain("서버 2026.12 (1a2b3c4) · 화면 2026.11");
    expect(connected.replace(/title="[^"]*"/g, "")).not.toContain("2026.1");

    const onReload = mock(() => {});
    const quiet = renderToStaticMarkup(
      createElement(SystemNoticesView, {
        status: {
          ...INITIAL_SYSTEM_STATUS,
          reachable: true,
          servedBuild: "build-a",
        },
        currentBuild: "build-a",
        onReload,
      }),
    );
    expect(quiet).toBe("");

    const banners = renderToStaticMarkup(
      createElement(SystemNoticesView, {
        status: {
          ...INITIAL_SYSTEM_STATUS,
          reachable: true,
          notice,
          servedBuild: "build-b",
        },
        currentBuild: "build-a",
        onReload,
      }),
    );
    expect(banners).toContain("곧 서버를 업데이트합니다.");
    expect(banners).toContain("새 버전이 배포되었습니다");
    expect(banners).toContain("새로 고침");
  });

  test("the update notice can be closed until its text changes", () => {
    const status = { ...INITIAL_SYSTEM_STATUS, reachable: true, notice };
    const open = renderToStaticMarkup(
      createElement(SystemNoticesView, {
        status,
        currentBuild: "",
        onReload: () => {},
        onDismissNotice: () => {},
      }),
    );
    expect(open).toContain(notice.message);
    expect(open).toContain(">닫기</button>");
    const closed = renderToStaticMarkup(
      createElement(SystemNoticesView, {
        status,
        currentBuild: "",
        onReload: () => {},
        dismissedNotice: notice.message,
        onDismissNotice: () => {},
      }),
    );
    expect(closed).toBe("");
    const changed = renderToStaticMarkup(
      createElement(SystemNoticesView, {
        status: { ...status, notice: { ...notice, message: "다른 안내" } },
        currentBuild: "",
        onReload: () => {},
        dismissedNotice: notice.message,
        onDismissNotice: () => {},
      }),
    );
    expect(changed).toContain("다른 안내");
  });

  test("another tab's user shows without any server notice", () => {
    const html = renderToStaticMarkup(
      createElement(
        SystemNoticesView,
        {
          status: {
            ...INITIAL_SYSTEM_STATUS,
            reachable: true,
            servedBuild: "build-a",
          },
          currentBuild: "build-a",
          onReload: () => {},
        },
        createElement(OtherTabProfileNotice, {
          current: "haneul",
          other: "박가람",
          onSwitch: () => {},
          onDismiss: () => {},
        }),
      ),
    );
    expect(html).toContain("다른 탭에서 사용자를");
    expect(html).toContain("계속 <strong>haneul</strong>(으)로 저장");
    expect(html).toContain("이 탭도 박가람(으)로 바꾸기");
    expect(html).toContain("haneul(으)로 계속");
    expect(html).toContain("사용자별로 저장");
  });
});
