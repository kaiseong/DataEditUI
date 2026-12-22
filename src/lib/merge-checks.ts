import { OUTPUT_NAME_MISSING } from "./name-rules";
import type {
  DatasetSummary,
  MergePreview,
  MergeSourceEdits,
} from "./workbench-api";

export type MergeCheck = {
  key: "count" | "format" | "storage" | "robot";
  status: "ok" | "warn" | "block" | "pending";
  label: string;
  detail: string;
};

type Source = Pick<
  DatasetSummary,
  "codebase_version" | "fps" | "storage_area" | "robot_type"
>;

/** The server's limit on sources per merge (DatasetMergeCreate). */
export const MAX_MERGE_SOURCES = 50;

/** What the merge screen can be opened with (a merge's "다시 열기"). */
export type MergeFormFields = {
  /** Dataset ids in merge order. */
  sources: string[];
  outputName: string;
  robotType: string;
  excludeFlagged: boolean;
};

/** The merge screen filled in with `fields`. */
export function mergeFormHref(fields: MergeFormFields): string {
  const parameters = new URLSearchParams();
  for (const id of fields.sources) parameters.append("source", id);
  if (fields.outputName) parameters.set("output_name", fields.outputName);
  if (fields.robotType) parameters.set("robot_type", fields.robotType);
  if (fields.excludeFlagged) parameters.set("exclude_flagged", "1");
  return `/merge?${parameters}`;
}

/** The fields a merge screen address carries; null when it names no sources. */
export function mergeFormFields(
  search: Pick<URLSearchParams, "get" | "getAll">,
): MergeFormFields | null {
  const sources = [
    ...new Set(search.getAll("source").filter((id) => id.trim())),
  ];
  if (!sources.length) return null;
  return {
    sources,
    outputName: search.get("output_name") ?? "",
    robotType: search.get("robot_type") ?? "",
    excludeFlagged: search.get("exclude_flagged") === "1",
  };
}

/**
 * What the browser can tell before the merge job runs. The format check mirrors
 * the server rule (same codebase version and FPS); the storage check is advice:
 * raw recordings keep lerobot's feature order while derived datasets sort
 * features, so mixing them fails late. Merged v3.0 outputs can also describe
 * their videos differently: the server refuses those at the request.
 */
export function mergeChecks(selected: readonly Source[]): MergeCheck[] {
  if (selected.length < 2) {
    return [
      {
        key: "count",
        status: "pending",
        label: "원본 2개 이상",
        detail: `${selected.length}개 선택됨`,
      },
    ];
  }
  if (selected.length > MAX_MERGE_SOURCES) {
    return [
      {
        key: "count",
        status: "block",
        label: `원본 2–${MAX_MERGE_SOURCES}개`,
        detail: `한 번에 ${MAX_MERGE_SOURCES}개까지 합칠 수 있습니다(지금 ${selected.length}개). 나눠서 합친 뒤 결과끼리 다시 합치세요.`,
      },
    ];
  }
  const [first] = selected;
  const sameFormat = selected.every(
    (item) =>
      item.codebase_version === first.codebase_version &&
      item.fps === first.fps,
  );
  const areas = new Set(selected.map((item) => item.storage_area));
  const robots = new Set(selected.map((item) => item.robot_type ?? "—"));
  return [
    {
      key: "count",
      status: "ok",
      label: "원본 2개 이상",
      detail: `${selected.length}개 선택됨`,
    },
    {
      key: "format",
      status: sameFormat ? "ok" : "block",
      label: "코드베이스 버전 · FPS",
      detail: sameFormat
        ? `${first.codebase_version ?? "?"} · ${first.fps ?? "?"} FPS`
        : "버전이나 FPS가 다른 데이터셋이 있습니다. 같은 것끼리만 합칠 수 있습니다.",
    },
    {
      key: "storage",
      status: areas.size > 1 ? "warn" : "ok",
      label: "원본 · 작업본 구성",
      detail:
        areas.size > 1
          ? "원본과 작업본이 섞여 있어 실패할 수 있습니다. 원본끼리 모두 합친 뒤 그 결과를 가공하거나, 모두 같은 방법으로 가공한 뒤 합치세요. 이미 합친 v3.0 데이터셋은 합치기 전의 데이터셋들로 바꿔 고르세요."
          : areas.has("raw")
            ? "모두 원본"
            : "모두 작업본",
    },
    {
      key: "robot",
      status: robots.size > 1 ? "warn" : "ok",
      label: "로봇 타입",
      detail:
        robots.size > 1
          ? `여러 값: ${[...robots].join(", ")} · v3.0 데이터셋은 값이 다르면 합치기가 실패할 수 있습니다. 그 밖에는 출력의 robot_type을 직접 정하세요`
          : [...robots][0],
    },
  ];
}

export function mergeBlocked(checks: readonly MergeCheck[]): boolean {
  return checks.some(
    (check) => check.status === "block" || check.status === "pending",
  );
}

/** Keep the picker to datasets that share the first selection's format. */
export function compatibleWithFirst(
  dataset: Source,
  first: Source | undefined,
): boolean {
  if (!first) return true;
  return (
    dataset.codebase_version === first.codebase_version &&
    dataset.fps === first.fps
  );
}

export function moveItem<T>(
  items: readonly T[],
  from: number,
  to: number,
): T[] {
  if (to < 0 || to >= items.length || from === to) return [...items];
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** One source's line in the merge screen: what the merge applies to it. */
export type MergeEditNote = {
  datasetId: string;
  name: string;
  /** Task overrides the merge applies, e.g. `Task 수정 3개 에피소드 · "pick the cup"`. */
  overrides: string | null;
  /** Flagged episodes, e.g. `Flag 2개`; null when none. */
  flags: string | null;
};

export function mergeEditNotes(
  sources: readonly MergeSourceEdits[],
  names: ReadonlyMap<string, string>,
): MergeEditNote[] {
  return sources
    .filter((source) => source.task_overrides > 0 || source.flagged > 0)
    .map((source) => {
      const shown = source.override_tasks.map((task) => `"${task}"`).join(", ");
      const more = source.override_task_count - source.override_tasks.length;
      return {
        datasetId: source.dataset_id,
        name: names.get(source.dataset_id) ?? source.dataset_id.slice(0, 8),
        overrides:
          source.task_overrides > 0
            ? `Task 수정 ${source.task_overrides.toLocaleString("ko-KR")}개 에피소드 · ${shown}${more > 0 ? ` 외 ${more}개 문장` : ""}`
            : null,
        flags:
          source.flagged > 0
            ? `Flag ${source.flagged.toLocaleString("ko-KR")}개`
            : null,
      };
    });
}

export function flaggedEpisodes(sources: readonly MergeSourceEdits[]): number {
  return sources.reduce((sum, source) => sum + source.flagged, 0);
}

/** A merge preview and the request it was loaded for. */
export type LoadedMergePreview = {
  /** Profile, sources and output name: what the server would refuse. */
  key: string;
  /** Profile and sources: task overrides, Flags and robot_type. */
  editsKey: string;
  value: MergePreview;
};

export function mergePreviewKeys(
  profileId: string,
  datasetIds: readonly string[],
  outputName: string,
): { key: string; editsKey: string } {
  return {
    key: JSON.stringify([profileId, datasetIds, outputName.trim()]),
    editsKey: JSON.stringify([profileId, datasetIds]),
  };
}

/**
 * What the merge screen shows and sends for the request on screen.
 * The server's problems belong to the exact request (output name included).
 * Task overrides and Flags depend on the sources only: a preview loaded
 * before the output name was typed still counts, so typing the name never
 * drops a ticked Flag exclusion. `excluding` is what the request sends;
 * `edits` is null until this selection's preview has loaded.
 */
export function mergePreviewState(
  loaded: LoadedMergePreview | null,
  keys: { key: string; editsKey: string },
  excludeFlagged: boolean,
): {
  problems: string[];
  edits: MergePreview | null;
  flagged: number;
  excluding: boolean;
} {
  const edits = loaded?.editsKey === keys.editsKey ? loaded.value : null;
  const flagged = edits ? flaggedEpisodes(edits.sources) : 0;
  return {
    problems: loaded?.key === keys.key ? loaded.value.problems : [],
    edits,
    flagged,
    excluding: excludeFlagged && flagged > 0,
  };
}

/** The robot_type every selected dataset records, or null when they differ. */
export function sharedRobotType(
  selected: readonly Pick<DatasetSummary, "robot_type">[],
): string | null {
  const values = new Set(selected.map((item) => item.robot_type ?? ""));
  const [value] = values;
  return values.size === 1 && value ? value : null;
}

/** The sources' distinct robot types, to choose from when they differ. */
export function sourceRobotTypes(
  selected: readonly Pick<DatasetSummary, "robot_type">[],
): string[] {
  return [
    ...new Set(
      selected
        .map((item) => item.robot_type?.trim() ?? "")
        .filter((value) => value),
    ),
  ];
}

/**
 * What still keeps "합치기 시작" off, said under the button, or null.
 * Checked in the order a person fills the form.
 */
export function mergeStartBlocker({
  checks,
  editsPending,
  previewFailed,
  serverProblems,
  outputProblem,
  robotType,
  activeOutput,
}: {
  checks: readonly MergeCheck[];
  editsPending: boolean;
  previewFailed: boolean;
  serverProblems: readonly string[];
  outputProblem: string | null;
  robotType: string;
  activeOutput: boolean;
}): string | null {
  const count = checks.find((check) => check.key === "count");
  if (count && count.status !== "ok")
    return count.status === "pending"
      ? "원본을 2개 이상 고르세요."
      : count.detail;
  const blocked = checks.find((check) => check.status === "block");
  if (blocked) return `${blocked.label}: ${blocked.detail}`;
  if (serverProblems.length) return `서버 확인: ${serverProblems[0]}`;
  if (outputProblem)
    return outputProblem === OUTPUT_NAME_MISSING
      ? outputProblem
      : `새 데이터셋 이름: ${outputProblem}`;
  if (!robotType.trim()) return "로봇 종류를 입력하거나 고르세요.";
  if (activeOutput)
    return "같은 출력 이름의 합치기가 진행 중입니다. 끝나기를 기다리거나 이름을 바꾸세요.";
  if (editsPending)
    return previewFailed
      ? "원본별 Task 수정·Flag를 확인하지 못했습니다. '다시 확인'을 누르세요."
      : "원본별 Task 수정·Flag를 확인하는 중입니다.";
  return null;
}

/**
 * Whether the robot_type field keeps following the selected sources:
 * while it is empty or holds their common value. A different value typed by
 * the person stays when the selection changes; robotTypeNote explains it.
 */
export function robotTypeFollowsSources(
  value: string,
  sourceRobotType: string | null,
): boolean {
  const typed = value.trim();
  return !typed || typed === sourceRobotType;
}

/**
 * A warning when the output's robot_type differs from the sources' own: the
 * official LeRobot merge refuses it before copying anything, the other merge
 * paths write the new value.
 */
export function robotTypeNote(
  robotType: string,
  sourceRobotType: string | null,
): string | null {
  const value = robotType.trim();
  if (!value || !sourceRobotType || value === sourceRobotType) return null;
  return `원본의 robot_type은 ${sourceRobotType}입니다. 공식 LeRobot 합치기 엔진으로 처리되면 복사 전에 실패하고, 그 밖에는 출력의 robot_type만 ${value}로 바뀝니다.`;
}
