/**
 * Recent PC delivery targets kept in this browser: address, port,
 * account and the folder the dataset went into. Never the password.
 */
export type PcTarget = {
  host: string;
  port: number;
  username: string;
  /** The folder the dataset folder goes into: "~" or "~/datasets". */
  parent: string;
};

type Store = Pick<Storage, "getItem" | "setItem">;

const PC_TARGETS_KEY = "datasetui.v1.pc-targets";
const PC_TARGET_LIMIT = 5;

function localStore(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isTarget(value: unknown): value is PcTarget {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.host === "string" &&
    typeof item.port === "number" &&
    Number.isInteger(item.port) &&
    typeof item.username === "string" &&
    typeof item.parent === "string" &&
    (item.parent === "~" || item.parent.startsWith("~/"))
  );
}

/** The folder a `~/…/name` destination puts the dataset into. */
export function parentFolder(destination: string): string {
  const value = destination.trim().replace(/\/+$/, "");
  const cut = value.lastIndexOf("/");
  return cut <= 1 ? "~" : value.slice(0, cut);
}

/** `~/…/name` for a dataset going into `parent`. */
export function destinationFor(parent: string, name: string): string {
  return `${parent.replace(/\/+$/, "") || "~"}/${name}`;
}

export function samePcTarget(a: PcTarget, b: PcTarget): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.username === b.username &&
    a.parent === b.parent
  );
}

/** The recently used targets, newest first; empty without storage. */
export function readPcTargets(store: Store | null = localStore()): PcTarget[] {
  try {
    const value: unknown = JSON.parse(store?.getItem(PC_TARGETS_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter(isTarget).slice(0, PC_TARGET_LIMIT)
      : [];
  } catch {
    return [];
  }
}

/** Puts `target` first among the recent targets and returns the list. */
export function rememberPcTarget(
  target: PcTarget,
  store: Store | null = localStore(),
): PcTarget[] {
  const next = [
    target,
    ...readPcTargets(store).filter((item) => !samePcTarget(item, target)),
  ].slice(0, PC_TARGET_LIMIT);
  try {
    store?.setItem(PC_TARGETS_KEY, JSON.stringify(next));
  } catch {
    /* A browser without storage just has no recent targets. */
  }
  return next;
}

export function pcTargetLabel(target: PcTarget): string {
  return `${target.username}@${target.host}${target.port === 22 ? "" : `:${target.port}`} · ${target.parent}`;
}

/**
 * IPv4 blocks the server takes as a PC address: Python's private networks
 * minus loopback, link-local, multicast, unspecified and reserved ones
 * (models._validate_pc_target).
 */
const PRIVATE_IPV4: ReadonlyArray<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.0.170", 31],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
];
const NOT_PRIVATE_IPV4 = new Set(["0.0.0.0", "192.0.0.9", "192.0.0.10"]);

function ipv4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  // Python refuses leading zeros ("192.168.01.5").
  if (parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part))) return null;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}

export const PC_HOST_RULE =
  "사내망 IP 주소(예: 192.168.0.51). 컴퓨터 이름은 쓸 수 없습니다.";
export const PC_USERNAME_RULE =
  "PC 로그인 계정: 영문이나 _로 시작, 영문·숫자와 _ . - 만, 64자 이하";
export const PC_DESTINATION_RULE =
  "~/ 로 시작하는 계정 홈 폴더 안의 경로. 마지막 폴더가 새로 만들어집니다.";

/** Why the server would refuse this PC address, or null. */
export function pcHostProblem(host: string): string | null {
  const value = host.trim();
  if (!value) return "PC의 IP 주소를 입력하세요.";
  // IPv6 addresses are left to the server.
  if (value.includes(":")) return null;
  const address = ipv4Number(value);
  if (address === null)
    return "IP 주소(예: 192.168.0.51)로 입력하세요. 컴퓨터 이름이나 앞자리 0은 쓸 수 없습니다.";
  const inside = PRIVATE_IPV4.some(([base, prefix]) => {
    const size = 2 ** (32 - prefix);
    const start = ipv4Number(base)!;
    return address >= start && address < start + size;
  });
  return inside && !NOT_PRIVATE_IPV4.has(value)
    ? null
    : "사내망 IP(10.x.x.x, 172.16–31.x.x, 192.168.x.x)만 쓸 수 있습니다.";
}

export function pcPortProblem(port: number): string | null {
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? null
    : "포트는 1–65535 사이 정수입니다(SSH 기본 22).";
}

export function pcUsernameProblem(username: string): string | null {
  const value = username.trim();
  if (!value) return "PC 로그인 계정을 입력하세요.";
  if (value.length > 64) return "계정은 64자 이하입니다.";
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value)
    ? null
    : "계정은 영문이나 _로 시작하고 영문·숫자와 _ . - 만 쓸 수 있습니다.";
}

export function pcDestinationProblem(destination: string): string | null {
  const value = destination.trim();
  if (!value) return "저장 위치를 입력하세요.";
  if (!value.startsWith("~/"))
    return "저장 위치는 ~/ 로 시작해야 합니다(계정 홈 폴더 안).";
  if (value.length > 1000) return "저장 위치는 1000자 이하입니다.";
  const parts = value.slice(2).split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    return "빈 폴더 이름(// 또는 끝의 /), '.', '..'은 쓸 수 없습니다.";
  if (parts.some((part) => part.length > 255))
    return "폴더 이름 하나는 255자 이하입니다.";
  return null;
}
