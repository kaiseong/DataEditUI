import type {
  MaintenanceNotice,
  QueueWorkers,
  SystemHealth,
} from "@/lib/workbench-api";

/** Release stamp of the code running in this tab (next.config.ts, set at build time). */
export const WEB_BUILD = process.env.NEXT_PUBLIC_DATASETUI_BUILD ?? "";
export const WEB_RELEASE = process.env.NEXT_PUBLIC_DATASETUI_RELEASE ?? "";

export const HEALTH_CHECK_MS = 30_000;
/** While the server is unreachable (a restart during an update), retry
 * sooner. */
export const OFFLINE_RETRY_MS = 5_000;

export type SystemStatus = {
  /** last health answer; kept while the server is unreachable */
  health: SystemHealth | null;
  /** null until the first check */
  reachable: boolean | null;
  /** the update notice, kept through the restart it announced */
  notice: MaintenanceNotice | null;
  /** web build the server serves now; null when unknown */
  servedBuild: string | null;
};

export const INITIAL_SYSTEM_STATUS: SystemStatus = {
  health: null,
  reachable: null,
  notice: null,
  servedBuild: null,
};

/** Merge one check into the previous status. health = null: the check failed. */
export function nextSystemStatus(
  previous: SystemStatus,
  health: SystemHealth | null,
  servedBuild: string | null,
  now: number = Date.now(),
): SystemStatus {
  const reachable = Boolean(health?.ok);
  return {
    health: health ?? previous.health,
    reachable,
    notice: health ? (health.notice ?? null) : keptNotice(previous.notice, now),
    servedBuild: servedBuild ?? previous.servedBuild,
  };
}

/** While the server is unreachable the notice stays, but not past its own expiry. */
function keptNotice(
  notice: MaintenanceNotice | null,
  now: number,
): MaintenanceNotice | null {
  if (!notice) return null;
  const until = Date.parse(notice.until);
  // An unreadable time keeps it; the server drops it once it answers again.
  return Number.isNaN(until) || until > now ? notice : null;
}

export function nextCheckDelay(status: SystemStatus): number {
  return status.reachable === false ? OFFLINE_RETRY_MS : HEALTH_CHECK_MS;
}

const QUEUE_LABELS: Record<string, string> = {
  cpu: "CPU 처리",
  io: "전송·내보내기",
  "io-light": "빠른 파일 작업",
  "io-rerender": "다시 렌더링",
  "converter-v21": "v2.1 변환",
  gpu: "GPU 분할",
  "gpu-interactive": "GPU 샘플(우선)",
};

/** Plain name of a job queue ("io-light" -> "빠른 파일 작업"). */
export function queueLabel(queue: string): string {
  return QUEUE_LABELS[queue] ?? queue;
}

export function unservedQueues(health: SystemHealth | null): QueueWorkers[] {
  return health?.queues?.filter((row) => !row.served) ?? [];
}

export type SystemBadgeState = {
  tone: "checking" | "ok" | "warn" | "offline";
  label: string;
  title: string;
};

export function systemBadgeState(status: SystemStatus): SystemBadgeState {
  if (status.reachable === null) {
    return { tone: "checking", label: "확인 중", title: "서버 상태 확인 중" };
  }
  if (!status.reachable) {
    return status.notice
      ? {
          tone: "offline",
          label: "업데이트 중 · 자동 재시도",
          title: "서버를 업데이트하는 중입니다. 5초마다 다시 연결합니다.",
        }
      : {
          tone: "offline",
          label: "연결 끊김 · 자동 재시도",
          title:
            "서버에 연결할 수 없습니다(재시작 중일 수 있습니다). 5초마다 다시 연결합니다.",
        };
  }
  const missing = unservedQueues(status.health);
  if (missing.length > 0) {
    const names = missing.map((row) => queueLabel(row.queue));
    return {
      tone: "warn",
      label: "작업자 없음",
      title: `${names.join(", ")} 작업을 처리할 작업자가 없습니다. 이 작업은 작업자가 다시 뜰 때까지 대기합니다.`,
    };
  }
  return { tone: "ok", label: "서버 연결됨", title: "DatasetUI 서버 연결됨" };
}

/** The version names of the server (with its commit) and of this tab's screen;
 * null when neither has one. */
export function versionText(
  health: SystemHealth | null,
  webRelease: string,
): string | null {
  const server = health?.version?.release ?? "";
  const commit = health?.version?.commit;
  const parts = [
    server && `서버 ${server}${commit ? ` (${commit})` : ""}`,
    webRelease && `화면 ${webRelease}`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The server now serves another web build than the one running in this tab. */
export function isNewWebBuild(current: string, served: string | null): boolean {
  return Boolean(current && served && served !== current);
}
