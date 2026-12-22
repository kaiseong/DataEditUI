import { expect, test } from "bun:test";
import {
  DEFAULT_CURATION_FORM,
  DEFAULT_TRIM,
  MAX_TRIM_OVERRIDES,
  curationFormFromRecipe,
  curationRecipeError,
  curationRecipeUpdate,
  formatTrimOverrides,
  parseCurationDraft,
  parseTrimOverrides,
  requestEvalPercent,
  usableEvalPercent,
  sameCurationForm,
  serializeCurationDraft,
} from "../curation-form";
import { WorkbenchApiError, type CurationRecipe } from "../workbench-api";

const recipe: CurationRecipe = {
  id: "recipe",
  dataset_id: "source",
  dataset_fingerprint: "revision",
  profile_id: "owner",
  name: "컵 집기",
  selection_mode: "unflagged",
  operation: "train_eval_split",
  trim_config: {
    enabled: true,
    recompute_statistics: true,
    method: "legacy_motion",
    state_epsilon: 0.001,
    threshold: 0.05,
    hold_time_s: 1,
    margin_s: 2,
    start_hold_time_s: null,
    end_hold_time_s: 0.7,
    start_margin_s: null,
    end_margin_s: 1.5,
    dimensions: ["joint_0", "joint_1"],
    episode_overrides: {
      "12": { start_frame: 3, end_frame: 40 },
      "4": { start_frame: 10, end_frame: 120 },
    },
  },
  include_annotations: true,
  relative_action: { enabled: true, dimensions: ["joint_0"], chunk_size: 30 },
  split_config: {
    method: "explicit",
    eval_percent: 20,
    seed: 7,
    eval_episode_indices: [100, 101, 102, 103, 7],
  },
  created_at: "",
  updated_at: "",
  archived_at: null,
};

test("a saved recipe fills the form with every setting", () => {
  const form = curationFormFromRecipe(recipe, "컵 집기 복사본");
  expect(form).toEqual({
    name: "컵 집기 복사본",
    selectionMode: "unflagged",
    operation: "train_eval_split",
    splitMethod: "explicit",
    explicitEval: "100-103, 7",
    evalPercent: 20,
    splitSeed: 7,
    trimConfig: {
      ...recipe.trim_config,
      dimensions: [],
      episode_overrides: {},
    },
    trimDimensions: "joint_0, joint_1",
    trimOverrides: "4: 10-120\n12: 3-40",
    includeAnnotations: true,
    relativeActionEnabled: true,
    relativeActionDimensions: ["joint_0"],
    relativeActionChunkSize: 30,
  });
  // The form's manual ranges read back to the stored ones.
  expect(parseTrimOverrides(form.trimOverrides).overrides).toEqual(
    recipe.trim_config.episode_overrides,
  );
});

test("an older recipe keeps its meaning in the form", () => {
  const form = curationFormFromRecipe(
    {
      ...recipe,
      operation: "delete_flagged",
      selection_mode: "all",
      trim_config: { ...recipe.trim_config, recompute_statistics: undefined },
    },
    "old",
  );
  // A Flag-delete recipe is the subset without Flagged episodes.
  expect(form.operation).toBe("subset");
  expect(form.selectionMode).toBe("unflagged");
  // A recipe without the option recomputes statistics.
  expect(form.trimConfig.recompute_statistics).toBe(true);
});

test("saving an older Flag-delete recipe keeps its operation unless another is picked", () => {
  const legacy = { operation: "delete_flagged" } as const;
  const asLoaded = {
    name: "old",
    selection_mode: "unflagged",
    operation: "subset",
    include_annotations: false,
  } as const;
  // Unchanged selection: the stored operation and selection stay.
  expect(curationRecipeUpdate(legacy, asLoaded)).toEqual({
    name: "old",
    include_annotations: false,
  });
  // Another selection or a split is a real change and is sent.
  expect(
    curationRecipeUpdate(legacy, { ...asLoaded, selection_mode: "all" }),
  ).toEqual({ ...asLoaded, selection_mode: "all" });
  expect(
    curationRecipeUpdate(legacy, {
      ...asLoaded,
      operation: "train_eval_split",
    }),
  ).toEqual({ ...asLoaded, operation: "train_eval_split" });
  // Other recipes send their selection as it is.
  expect(curationRecipeUpdate({ operation: "subset" }, asLoaded)).toBe(
    asLoaded,
  );
});

test("manual ranges are frames with the end frame cut, checked per line", () => {
  expect(parseTrimOverrides(" 4 : 10 - 120 \n\n04: 1-2")).toEqual({
    overrides: { "4": { start_frame: 1, end_frame: 2 } },
    error: null,
  });
  expect(parseTrimOverrides("")).toEqual({ overrides: {}, error: null });
  const malformed = parseTrimOverrides("4: 10-120\n7 10-20");
  expect(malformed.overrides).toEqual({});
  expect(malformed.error).toContain("2번째 줄 ‘7 10-20’");
  expect(parseTrimOverrides("4: 20-20").error).toContain("끝 프레임은");
  expect(parseTrimOverrides("4: 0-99999999999999999999").error).toContain(
    "너무 큽니다",
  );
  const many = Array.from(
    { length: MAX_TRIM_OVERRIDES + 1 },
    (_, episode) => `${episode}: 0-1`,
  ).join("\n");
  expect(parseTrimOverrides(many).error).toContain(`${MAX_TRIM_OVERRIDES}개`);
  expect(formatTrimOverrides({})).toBe("");
});

test("a draft comes back as stored and bad fields fall back to defaults", () => {
  const form = curationFormFromRecipe(recipe, "draft");
  expect(
    parseCurationDraft(
      serializeCurationDraft({ form, editingRecipeId: "recipe" }),
    ),
  ).toEqual({ form, editingRecipeId: "recipe" });
  const damaged = parseCurationDraft(
    JSON.stringify({
      version: 1,
      editingRecipeId: 5,
      form: {
        name: 3,
        selectionMode: "everything",
        operation: "delete_flagged",
        explicitEval: "1-3",
        relativeActionDimensions: ["a", 1],
        trimConfig: {
          enabled: true,
          method: "other",
          threshold: "0.1",
          start_margin_s: null,
          state_epsilon: null,
          extra: true,
        },
      },
    }),
  );
  expect(damaged?.editingRecipeId).toBeNull();
  expect(damaged?.form).toEqual({
    ...DEFAULT_CURATION_FORM,
    explicitEval: "1-3",
    trimConfig: { ...DEFAULT_TRIM, enabled: true, start_margin_s: null },
  });
  for (const raw of [null, "", "{", "[]", JSON.stringify({ form: {} })])
    expect(parseCurationDraft(raw)).toBeNull();
});

test("forms compare by their settings", () => {
  expect(
    sameCurationForm(DEFAULT_CURATION_FORM, { ...DEFAULT_CURATION_FORM }),
  ).toBe(true);
  expect(
    sameCurationForm(DEFAULT_CURATION_FORM, {
      ...DEFAULT_CURATION_FORM,
      explicitEval: "1",
    }),
  ).toBe(false);
});

test("recipe conflicts are explained in Korean", () => {
  expect(
    curationRecipeError(
      new WorkbenchApiError("A recipe with this name already exists", 409),
      "fallback",
    ),
  ).toContain("숨긴 Recipe");
  expect(
    curationRecipeError(
      new WorkbenchApiError(
        "The recipe belongs to a different dataset revision",
        409,
      ),
      "fallback",
    ),
  ).toContain("불러오기");
  expect(curationRecipeError(new Error("other"), "fallback")).toBe("other");
  expect(curationRecipeError("text", "fallback")).toBe("fallback");
});

test("an empty Eval ratio is sent as the default ratio", () => {
  expect(requestEvalPercent(Number.NaN)).toBe(
    DEFAULT_CURATION_FORM.evalPercent,
  );
  expect(requestEvalPercent(Number.POSITIVE_INFINITY)).toBe(
    DEFAULT_CURATION_FORM.evalPercent,
  );
  expect(requestEvalPercent(0)).toBe(0);
  expect(requestEvalPercent(12.5)).toBe(12.5);
});

test("a ratio outside 0–100 % gives no Train / Eval counts", () => {
  for (const usable of [0, 12.5, 100])
    expect(usableEvalPercent(usable)).toBe(true);
  for (const unusable of [Number.NaN, -1, 100.1, 150])
    expect(usableEvalPercent(unusable)).toBe(false);
});
