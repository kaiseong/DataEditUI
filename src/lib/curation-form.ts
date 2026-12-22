import type {
  CurationOperation,
  CurationRecipe,
  CurationRecipeChange,
  CurationSelectionMode,
  TrainEvalSplitConfig,
  TrimConfig,
} from "./workbench-api";
import { WorkbenchApiError } from "./workbench-api";
import { formatEpisodeList } from "./curation-presentation";

/** The curation page's recipe form; list fields are kept as typed. */
export type CurationForm = {
  name: string;
  selectionMode: CurationSelectionMode;
  operation: CurationOperation;
  splitMethod: TrainEvalSplitConfig["method"];
  explicitEval: string;
  evalPercent: number;
  splitSeed: number;
  /** Its dimensions and episode_overrides come from the two text fields. */
  trimConfig: TrimConfig;
  trimDimensions: string;
  trimOverrides: string;
  includeAnnotations: boolean;
  relativeActionEnabled: boolean;
  relativeActionDimensions: string[];
  relativeActionChunkSize: number;
};

export const DEFAULT_TRIM: TrimConfig = {
  enabled: false,
  recompute_statistics: false,
  method: "stationary",
  state_epsilon: 0.0005,
  threshold: 0.02,
  hold_time_s: 0.5,
  margin_s: 1,
  start_hold_time_s: 0.5,
  end_hold_time_s: 0.5,
  start_margin_s: 1,
  end_margin_s: 1,
  dimensions: [],
  episode_overrides: {},
};

export const DEFAULT_CURATION_FORM: CurationForm = {
  name: "",
  selectionMode: "all",
  operation: "subset",
  splitMethod: "explicit",
  explicitEval: "",
  evalPercent: 20,
  splitSeed: 0,
  trimConfig: DEFAULT_TRIM,
  trimDimensions: "",
  trimOverrides: "",
  includeAnnotations: false,
  relativeActionEnabled: false,
  relativeActionDimensions: [],
  relativeActionChunkSize: 50,
};

/** A saved recipe's settings as the form shows them, under `name`. */
export function curationFormFromRecipe(
  recipe: CurationRecipe,
  name: string,
): CurationForm {
  // The form cannot make a Flag-delete recipe; its episodes are the
  // unflagged subset.
  const legacy = recipe.operation === "delete_flagged";
  return {
    name,
    selectionMode: legacy ? "unflagged" : recipe.selection_mode,
    operation: legacy ? "subset" : recipe.operation,
    splitMethod: recipe.split_config.method,
    explicitEval: formatEpisodeList(
      recipe.split_config.eval_episode_indices ?? [],
    ),
    evalPercent: recipe.split_config.eval_percent,
    splitSeed: recipe.split_config.seed,
    trimConfig: {
      ...recipe.trim_config,
      // Recipes saved before the option recomputed statistics.
      recompute_statistics: recipe.trim_config.recompute_statistics ?? true,
      dimensions: [],
      episode_overrides: {},
    },
    trimDimensions: recipe.trim_config.dimensions.join(", "),
    trimOverrides: formatTrimOverrides(recipe.trim_config.episode_overrides),
    includeAnnotations: recipe.include_annotations,
    relativeActionEnabled: recipe.relative_action.enabled,
    relativeActionDimensions: [...recipe.relative_action.dimensions],
    relativeActionChunkSize: recipe.relative_action.chunk_size ?? 50,
  };
}

/**
 * The change a save of the edited `recipe` sends. A Flag-delete recipe shows
 * in the form as the unflagged subset it selects; saved without another
 * selection or operation picked, it keeps its stored operation and selection
 * instead of being rewritten as a subset.
 */
export function curationRecipeUpdate(
  recipe: Pick<CurationRecipe, "operation">,
  change: CurationRecipeChange,
): CurationRecipeChange {
  if (
    recipe.operation !== "delete_flagged" ||
    change.operation !== "subset" ||
    change.selection_mode !== "unflagged"
  )
    return change;
  const kept = { ...change };
  delete kept.operation;
  delete kept.selection_mode;
  return kept;
}

/** Most manual ranges one recipe may hold (the API's limit). */
export const MAX_TRIM_OVERRIDES = 500;

/**
 * Manual Trim ranges, one "episode: start-end" per line, in frames: the start
 * frame is kept, the end frame is the first one cut (4: 10-120 keeps 10–119).
 */
export function parseTrimOverrides(value: string): {
  overrides: TrimConfig["episode_overrides"];
  error: string | null;
} {
  const overrides: TrimConfig["episode_overrides"] = {};
  const lines = value.split("\n");
  for (const [position, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const where = `${position + 1}번째 줄 ‘${line}’`;
    const match = /^(\d+)\s*:\s*(\d+)\s*-\s*(\d+)$/.exec(line);
    if (!match)
      return {
        overrides: {},
        error: `${where}: 수동 범위는 ‘에피소드: 시작-끝’ 형식으로 입력하세요.`,
      };
    const [episode, start, end] = match.slice(1).map(Number);
    if (![episode, start, end].every(Number.isSafeInteger))
      return { overrides: {}, error: `${where}: 번호가 너무 큽니다.` };
    if (end <= start)
      return {
        overrides: {},
        error: `${where}: 끝 프레임은 시작 프레임보다 커야 합니다 (끝 프레임은 남기지 않습니다).`,
      };
    overrides[String(episode)] = { start_frame: start, end_frame: end };
  }
  if (Object.keys(overrides).length > MAX_TRIM_OVERRIDES)
    return {
      overrides: {},
      error: `수동 범위는 에피소드 ${MAX_TRIM_OVERRIDES}개까지 지정할 수 있습니다.`,
    };
  return { overrides, error: null };
}

/** Stored manual ranges as parseTrimOverrides reads them, by episode. */
export function formatTrimOverrides(
  overrides: TrimConfig["episode_overrides"],
): string {
  return Object.entries(overrides)
    .map(([episode, range]) => [Number(episode), range] as const)
    .sort((a, b) => a[0] - b[0])
    .map(
      ([episode, range]) =>
        `${episode}: ${range.start_frame}-${range.end_frame}`,
    )
    .join("\n");
}

/** The unsaved form of this dataset and user, kept in this browser. */
export function curationDraftKey(datasetId: string, profileId: string): string {
  return `datasetui:curation-draft:v1:${datasetId}:${profileId}`;
}

export type CurationDraft = {
  form: CurationForm;
  /** The recipe being edited; null while the form makes a new one. */
  editingRecipeId: string | null;
};

export function serializeCurationDraft(draft: CurationDraft): string {
  return JSON.stringify({ version: 1, ...draft });
}

/** A stored draft; fields that do not fit keep the form's defaults. */
export function parseCurationDraft(raw: string | null): CurationDraft | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.form))
    return null;
  const stored = value.form;
  const form = { ...DEFAULT_CURATION_FORM } as Record<string, unknown>;
  for (const [key, fallback] of Object.entries(DEFAULT_CURATION_FORM)) {
    if (key === "trimConfig") continue;
    const candidate = stored[key];
    if (Array.isArray(fallback)) {
      if (
        Array.isArray(candidate) &&
        candidate.every((item) => typeof item === "string")
      )
        form[key] = candidate;
    } else if (typeof candidate === typeof fallback) {
      form[key] = candidate;
    }
  }
  for (const [key, allowed] of Object.entries(FORM_CHOICES))
    if (!allowed.includes(form[key] as string))
      form[key] = DEFAULT_CURATION_FORM[key as keyof typeof FORM_CHOICES];
  form.trimConfig = storedTrim(stored.trimConfig);
  return {
    form: form as CurationForm,
    editingRecipeId:
      typeof value.editingRecipeId === "string" ? value.editingRecipeId : null,
  };
}

const FORM_CHOICES: Record<
  "selectionMode" | "operation" | "splitMethod",
  readonly string[]
> = {
  selectionMode: ["all", "flagged", "unflagged"],
  operation: ["subset", "train_eval_split"],
  splitMethod: ["explicit", "random", "flagged"],
};

const OPTIONAL_TRIM_FIELDS = new Set([
  "start_hold_time_s",
  "end_hold_time_s",
  "start_margin_s",
  "end_margin_s",
]);

function storedTrim(value: unknown): TrimConfig {
  if (!isRecord(value)) return DEFAULT_TRIM;
  const trim = { ...DEFAULT_TRIM } as Record<string, unknown>;
  for (const [key, fallback] of Object.entries(DEFAULT_TRIM)) {
    if (key === "dimensions" || key === "episode_overrides") continue;
    const candidate = value[key];
    if (
      typeof candidate === typeof fallback ||
      (candidate === null && OPTIONAL_TRIM_FIELDS.has(key))
    )
      trim[key] = candidate;
  }
  if (trim.method !== "stationary" && trim.method !== "legacy_motion")
    trim.method = DEFAULT_TRIM.method;
  return trim as TrimConfig;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The Eval ratio a recipe request carries: the ratio box may be empty (no
 * ratio), but the server takes only a number, so a recipe that does
 * not split at random keeps the default.
 */
export function requestEvalPercent(evalPercent: number): number {
  return Number.isFinite(evalPercent)
    ? evalPercent
    : DEFAULT_CURATION_FORM.evalPercent;
}

/**
 * True for an Eval ratio a random split can use (0–100 %). An empty box or a
 * ratio outside the range gives no Train / Eval counts, only the range notice.
 */
export function usableEvalPercent(evalPercent: number): boolean {
  return Number.isFinite(evalPercent) && evalPercent >= 0 && evalPercent <= 100;
}

/** True when two forms hold the same settings. */
export function sameCurationForm(a: CurationForm, b: CurationForm): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A recipe request's failure in the page's words. */
export function curationRecipeError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (error instanceof WorkbenchApiError && error.status === 409) {
    if (error.message === "A recipe with this name already exists")
      return "같은 이름의 Recipe가 이미 있습니다. 대소문자·전각 문자만 다른 이름과 숨긴 Recipe도 같은 이름으로 봅니다. 다른 이름을 쓰거나 숨긴 Recipe를 복구하세요.";
    if (error.message === "The recipe belongs to a different dataset revision")
      return "이전 원본 리비전에 저장된 Recipe라 바꿀 수 없습니다. ‘불러오기’로 현재 리비전의 새 Recipe를 만드세요.";
  }
  return error.message;
}
