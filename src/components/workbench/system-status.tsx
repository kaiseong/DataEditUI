"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  LuCircleCheck,
  LuCircleDashed,
  LuCircleX,
  LuInfo,
  LuRefreshCw,
  LuTriangleAlert,
} from "react-icons/lu";
import { startPolling } from "@/lib/use-polling";
import { getSystemHealth, type SystemHealth } from "@/lib/workbench-api";
import { OtherTabProfileNotice, useProfile } from "./profile-context";
import {
  INITIAL_SYSTEM_STATUS,
  isNewWebBuild,
  nextCheckDelay,
  nextSystemStatus,
  systemBadgeState,
  versionText,
  WEB_BUILD,
  WEB_RELEASE,
  type SystemStatus,
} from "@/lib/system-status";

const SystemStatusContext = createContext<SystemStatus>(INITIAL_SYSTEM_STATUS);

async function servedWebBuild(): Promise<string | null> {
  try {
    const response = await fetch("/api/web-version", { cache: "no-store" });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const build = (body as { build?: unknown }).build;
    return typeof build === "string" && build ? build : null;
  } catch {
    return null;
  }
}

/** One health poll for the rail badge and the notice banners. */
export function SystemStatusProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [status, setStatus] = useState(INITIAL_SYSTEM_STATUS);

  // Not while the tab is hidden; showing it again checks at once.
  useEffect(() => {
    let current = INITIAL_SYSTEM_STATUS;
    return startPolling(async (stopped) => {
      let health: SystemHealth | null = null;
      try {
        health = await getSystemHealth();
      } catch {
        health = null;
      }
      const build = await servedWebBuild();
      if (stopped.aborted) return null;
      current = nextSystemStatus(current, health, build);
      setStatus(current);
      return nextCheckDelay(current);
    });
  }, []);

  return (
    <SystemStatusContext.Provider value={status}>
      {children}
    </SystemStatusContext.Provider>
  );
}

export function SystemBadgeView({
  status,
  webRelease = WEB_RELEASE,
}: {
  status: SystemStatus;
  /** This tab's web release (the build's own; tests pass one). */
  webRelease?: string;
}) {
  const state = systemBadgeState(status);
  // The badge's title also names the versions of the server and the screen.
  const version = versionText(status.health, webRelease);
  const title = version ? `${state.title} · ${version}` : state.title;
  const modifier =
    state.tone === "offline"
      ? "system-badge--offline"
      : state.tone === "warn"
        ? "system-badge--warn"
        : state.tone === "checking"
          ? "system-badge--checking"
          : "";
  return (
    <span className={`system-badge ${modifier}`} title={title}>
      {/* the marks every status uses: connected, a warning, cut off; a
          dashed circle until the first answer */}
      {state.tone === "offline" ? (
        <LuCircleX aria-hidden />
      ) : state.tone === "warn" ? (
        <LuTriangleAlert aria-hidden />
      ) : state.tone === "checking" ? (
        <LuCircleDashed aria-hidden />
      ) : (
        <LuCircleCheck aria-hidden />
      )}
      <span>{state.label}</span>
    </span>
  );
}

export function SystemBadge() {
  return <SystemBadgeView status={useContext(SystemStatusContext)} />;
}

export function SystemNoticesView({
  status,
  currentBuild,
  onReload,
  dismissedNotice = null,
  onDismissNotice,
  children,
}: {
  status: SystemStatus;
  currentBuild: string;
  onReload: () => void;
  /** The update notice text closed in this tab: hidden until it changes. */
  dismissedNotice?: string | null;
  /** 닫기 on the update notice; no button without it. */
  onDismissNotice?: (message: string) => void;
  /** Further notices of this tab (another tab's user), shown first. */
  children?: ReactNode;
}) {
  const newBuild = isNewWebBuild(currentBuild, status.servedBuild);
  const notice =
    status.notice && status.notice.message !== dismissedNotice
      ? status.notice
      : null;
  if (!notice && !newBuild && !children) return null;
  return (
    <div className="system-notices" role="status">
      {children}
      {notice && (
        <p className="system-notice">
          <LuInfo aria-hidden />
          <span>{notice.message}</span>
          {onDismissNotice && (
            <button
              type="button"
              className="workbench-button"
              onClick={() => onDismissNotice(notice.message)}
            >
              닫기
            </button>
          )}
        </p>
      )}
      {newBuild && (
        <p className="system-notice">
          <LuRefreshCw aria-hidden />
          <span>
            새 버전이 배포되었습니다. 편집 중인 내용을 저장한 뒤 새로
            고침하세요.
          </span>
          <button type="button" className="workbench-button" onClick={onReload}>
            새로 고침
          </button>
        </p>
      )}
    </div>
  );
}

/**
 * Writes the notices' height to the shell's `--notice-h`: the sticky page
 * band stays below them (0 when there are none).
 */
function useNoticeHeight(slot: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const element = slot.current;
    const shell = element?.closest<HTMLElement>(".workbench-shell");
    if (!element || !shell) return;
    let watched: Element | null = null;
    const write = () => {
      const height = watched?.getBoundingClientRect().height ?? 0;
      shell.style.setProperty("--notice-h", `${Math.round(height)}px`);
    };
    const resized = new ResizeObserver(write);
    const watch = () => {
      const next = element.firstElementChild;
      if (next !== watched) {
        if (watched) resized.unobserve(watched);
        if (next) resized.observe(next);
        watched = next;
      }
      write();
    };
    const changed = new MutationObserver(watch);
    changed.observe(element, { childList: true });
    watch();
    return () => {
      changed.disconnect();
      resized.disconnect();
      shell.style.removeProperty("--notice-h");
    };
  }, [slot]);
}

export function SystemNotices() {
  const {
    currentProfile,
    otherTabProfile,
    selectProfile,
    dismissOtherTabProfile,
  } = useProfile();
  const slot = useRef<HTMLDivElement>(null);
  useNoticeHeight(slot);
  // A closed update notice stays closed on every page of this tab until the
  // server's text changes.
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);
  return (
    <div className="system-notices-slot" ref={slot}>
      <SystemNoticesView
        status={useContext(SystemStatusContext)}
        currentBuild={WEB_BUILD}
        // The unsaved-edit guard still asks before the page unloads.
        onReload={() => window.location.reload()}
        dismissedNotice={dismissedNotice}
        onDismissNotice={(message) => {
          setDismissedNotice(message);
          // The pressed 닫기 leaves: the keyboard goes on from the page.
          document
            .getElementById("workbench-main")
            ?.focus({ preventScroll: true });
        }}
      >
        {currentProfile && otherTabProfile && (
          <OtherTabProfileNotice
            current={currentProfile.name}
            other={otherTabProfile.name}
            // A click outside an object being edited passes the unsaved-edit
            // guard first, like the profile dialog.
            onSwitch={() => selectProfile(otherTabProfile)}
            onDismiss={dismissOtherTabProfile}
          />
        )}
      </SystemNoticesView>
    </div>
  );
}
