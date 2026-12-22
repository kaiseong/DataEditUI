"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCopy,
  LuEraser,
  LuFlag,
  LuHistory,
  LuLayers3,
  LuMessageSquareText,
  LuPencil,
  LuScissors,
  LuSplit,
  LuWandSparkles,
  LuPlay,
  LuSave,
  LuMove3D,
  LuTrash2,
} from "react-icons/lu";
import { useProfile } from "@/components/workbench/profile-context";
import { CurationRunSummary } from "@/components/workbench/curation/run-summary";
import { RelativeScratchEstimate } from "@/components/workbench/curation/relative-scratch-estimate";
import { TrimPreview } from "@/components/workbench/curation/trim-preview";
import "@/components/workbench/curation/curation.css";
import {
  createCurationRecipe,
  getDataset,
  getDatasetInfo,
  getEpisodeFlags,
  listCurationRecipes,
  listJobs,
  runCurationRecipe,
  updateCurationRecipe,
  type CurationRecipe,
  type CurationOperation,
  type CurationSelectionMode,
  type DatasetSummary,
  type EpisodeFlags,
  type TrimConfig,
  type TrainEvalSplitConfig,
} from "@/lib/workbench-api";
import {
  DEFAULT_CURATION_FORM,
  curationDraftKey,
  curationFormFromRecipe,
  curationRecipeError,
  curationRecipeUpdate,
  parseCurationDraft,
  parseTrimOverrides,
  requestEvalPercent,
  sameCurationForm,
  usableEvalPercent,
  serializeCurationDraft,
  type CurationForm,
} from "@/lib/curation-form";
import {
  buildRelativeActionConfig,
  filterValidRelativeDimensions,
  parseRelativeActionMetadata,
  type RelativeActionMetadata,
} from "@/lib/relative-action";
import { RequestIntents } from "@/lib/delivery-jobs";
import { registeredDatasetViewerPath } from "@/utils/versionUtils";
import { datasetMetaLine } from "@/lib/workbench-navigation";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import {
  CREATABLE_CURATION_OPERATIONS,
  curationOperationLabel,
  effectiveCurationSelectionMode,
  supportsStationaryTrim,
  trimMethodLabel,
  curationSelectionCount,
  curationSelectedEpisodes,
  evenlySpacedEpisodes,
  parseExplicitEval,
  radiansWithDegrees,
  validateExplicitEval,
  curationOutputName,
  curationRunPaces,
  type CurationRunPace,
  runRefusalOffersReload,
} from "@/lib/curation-presentation";

const MODES: Array<{
  value: CurationSelectionMode;
  label: string;
  description: string;
}> = [
  {
    value: "all",
    label: "전체 에피소드",
    description: "",
  },
  {
    value: "flagged",
    label: "Flag만",
    description: "내가 Flag한 에피소드만",
  },
  {
    value: "unflagged",
    label: "Flag 제외",
    description: "내가 Flag한 에피소드는 빼고",
  },
];

/** A browser storage read; private windows and blocked storage give null. */
function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export default function CurateDatasetPage() {
  const parameters = useParams<{ datasetId: string }>();
  const datasetId = decodeURIComponent(parameters.datasetId);
  const {
    currentProfile,
    loading: profileLoading,
    openProfileDialog,
  } = useProfile();
  const [dataset, setDataset] = useState<DatasetSummary | null>(null);
  const [flags, setFlags] = useState<EpisodeFlags | null>(null);
  // This user's recipes for the dataset, hidden ones and those saved for
  // earlier revisions too: the page lists those two groups apart.
  const [allRecipes, setAllRecipes] = useState<CurationRecipe[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(DEFAULT_CURATION_FORM.name);
  const [selectionMode, setSelectionMode] = useState<CurationSelectionMode>(
    DEFAULT_CURATION_FORM.selectionMode,
  );
  const [operation, setOperation] = useState<CurationOperation>(
    DEFAULT_CURATION_FORM.operation,
  );
  const [splitMethod, setSplitMethod] = useState<
    TrainEvalSplitConfig["method"]
  >(DEFAULT_CURATION_FORM.splitMethod);
  const [explicitEval, setExplicitEval] = useState(
    DEFAULT_CURATION_FORM.explicitEval,
  );
  const [evalPercent, setEvalPercent] = useState(
    DEFAULT_CURATION_FORM.evalPercent,
  );
  const [splitSeed, setSplitSeed] = useState(DEFAULT_CURATION_FORM.splitSeed);
  const [trimConfig, setTrimConfig] = useState<TrimConfig>(
    DEFAULT_CURATION_FORM.trimConfig,
  );
  const [trimDimensions, setTrimDimensions] = useState(
    DEFAULT_CURATION_FORM.trimDimensions,
  );
  const [trimOverrides, setTrimOverrides] = useState(
    DEFAULT_CURATION_FORM.trimOverrides,
  );
  const [includeAnnotations, setIncludeAnnotations] = useState(
    DEFAULT_CURATION_FORM.includeAnnotations,
  );
  const [relativeActionEnabled, setRelativeActionEnabled] = useState(
    DEFAULT_CURATION_FORM.relativeActionEnabled,
  );
  const [relativeActionDimensions, setRelativeActionDimensions] = useState<
    string[]
  >(DEFAULT_CURATION_FORM.relativeActionDimensions);
  const [relativeActionChunkSize, setRelativeActionChunkSize] = useState(
    DEFAULT_CURATION_FORM.relativeActionChunkSize,
  );
  // The saved recipe the form changes; null while it makes a new one.
  const [editingRecipeId, setEditingRecipeId] = useState<string | null>(null);
  // The form as last loaded, saved or cleared: input past it is unsaved.
  const [formBaseline, setFormBaseline] = useState<CurationForm>(
    DEFAULT_CURATION_FORM,
  );
  const [trimDetailsOpen, setTrimDetailsOpen] = useState(false);
  const [relativeMetadata, setRelativeMetadata] =
    useState<RelativeActionMetadata | null>(null);
  const [relativeMetadataLoading, setRelativeMetadataLoading] = useState(false);
  const [relativeMetadataError, setRelativeMetadataError] = useState<
    string | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  // Recipes whose run request waits for its answer: each card stays busy
  // until its own answer comes (another card's answer does not free it).
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // One key per run request until the server accepts it: a press after a
  // failed or timed-out request of the same run does not make a second job.
  const [runIntents] = useState(() => new RequestIntents());
  const [outputNames, setOutputNames] = useState<Record<string, string>>({});
  // `restore`: the recipe just hidden, which the notice can bring back.
  const [notice, setNotice] = useState<{
    text: string;
    restore?: CurationRecipe;
  } | null>(null);
  // What became of each recipe's last save or run, shown in its card under
  // its run button: the page top is out of view or under the
  // band by then. A card keeps its answer until it is run again or the list
  // is reloaded; another card's answer does not touch it.
  const [cardNotes, setCardNotes] = useState<
    Readonly<
      Record<string, { tone: "ok" | "error"; text: string; reload?: boolean }>
    >
  >({});
  // The card whose answer came last: brought into view.
  const [lastNote, setLastNote] = useState<{ recipeId: string } | null>(null);
  const noteElements = useRef(new Map<string, HTMLElement>());
  // A refused save, shown at the save row where it was pressed.
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveErrorRef = useRef<HTMLDivElement>(null);
  // Earlier runs of this dataset, for the run summary's time estimate.
  const [pastRuns, setPastRuns] = useState<
    readonly CurationRunPace[] | "failed" | null
  >(null);
  const loadRevision = useRef(0);
  // The revision the page shows, for the Flag refresh to notice a new one.
  const shownFingerprint = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const skipDraftSave = useRef(false);
  const profileId = currentProfile?.id ?? null;

  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    if (!currentProfile) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    // The cards' answers were about the list as it was.
    setCardNotes({});
    try {
      const [loadedDataset, loadedFlags, loadedRecipes] = await Promise.all([
        getDataset(datasetId),
        getEpisodeFlags(datasetId, currentProfile.id),
        listCurationRecipes(datasetId, currentProfile.id, {
          includeArchived: true,
          includeOtherRevisions: true,
        }),
      ]);
      if (revision !== loadRevision.current) return;
      shownFingerprint.current = loadedDataset.fingerprint;
      setDataset(loadedDataset);
      setFlags(loadedFlags);
      setAllRecipes(loadedRecipes);
      // A kept draft may name a recipe since hidden or of an old revision.
      setEditingRecipeId((current) =>
        loadedRecipes.some(
          (recipe) =>
            recipe.id === current &&
            !recipe.archived_at &&
            recipe.dataset_fingerprint === loadedDataset.fingerprint,
        )
          ? current
          : null,
      );
    } catch (requestError) {
      if (revision !== loadRevision.current) return;
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Curation 정보를 불러오지 못했습니다.",
      );
    } finally {
      if (revision === loadRevision.current) setLoading(false);
    }
  }, [currentProfile, datasetId]);

  useEffect(() => {
    shownFingerprint.current = null;
    setDataset(null);
    setFlags(null);
    setAllRecipes([]);
    setOutputNames({});
    setNotice(null);
    setSaveError(null);
    void load();
    return () => {
      loadRevision.current += 1;
    };
  }, [load]);

  // Read once per dataset: the team's latest succeeded runs of it. Without
  // them the summary says so instead of guessing.
  useEffect(() => {
    const controller = new AbortController();
    setPastRuns(null);
    listJobs(undefined, controller.signal, {
      kind: "curation.materialize",
      status: "succeeded",
      datasetId,
      detail: "summary",
      limit: 20,
    })
      .then((jobs) => {
        if (!controller.signal.aborted) setPastRuns(curationRunPaces(jobs));
      })
      .catch(() => {
        if (!controller.signal.aborted) setPastRuns("failed");
      });
    return () => controller.abort();
  }, [datasetId]);

  // Flags changed in another tab or window show once this page is in front
  // again; a new dataset revision reloads the page's data. A failed refresh
  // keeps the Flags shown (the next return tries again, a run reads the
  // server's Flags at that moment).
  useEffect(() => {
    if (!profileId) return;
    let active = true;
    let running = false;
    const refresh = () => {
      if (running || document.hidden || !shownFingerprint.current) return;
      running = true;
      getEpisodeFlags(datasetId, profileId)
        .then((loaded) => {
          if (!active) return;
          if (loaded.dataset_fingerprint !== shownFingerprint.current)
            void load();
          else setFlags(loaded);
        })
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [datasetId, profileId, load]);

  const applyForm = useCallback((form: CurationForm) => {
    setName(form.name);
    setSelectionMode(form.selectionMode);
    setOperation(form.operation);
    setSplitMethod(form.splitMethod);
    setExplicitEval(form.explicitEval);
    setEvalPercent(form.evalPercent);
    setSplitSeed(form.splitSeed);
    setTrimConfig(form.trimConfig);
    setTrimDimensions(form.trimDimensions);
    setTrimOverrides(form.trimOverrides);
    setIncludeAnnotations(form.includeAnnotations);
    setRelativeActionEnabled(form.relativeActionEnabled);
    setRelativeActionDimensions(form.relativeActionDimensions);
    setRelativeActionChunkSize(form.relativeActionChunkSize);
  }, []);

  // The form of this dataset and user comes back from this browser after a
  // reload or a slip; another dataset or user starts from its own draft.
  const draftKey = profileId ? curationDraftKey(datasetId, profileId) : null;
  useEffect(() => {
    // The save below would otherwise store this render's (old) form first.
    skipDraftSave.current = true;
    const draft = draftKey ? parseCurationDraft(readStorage(draftKey)) : null;
    applyForm(draft?.form ?? DEFAULT_CURATION_FORM);
    setEditingRecipeId(draft?.editingRecipeId ?? null);
    setFormBaseline(DEFAULT_CURATION_FORM);
  }, [draftKey, applyForm]);

  useEffect(() => {
    let cancelled = false;
    setRelativeMetadata(null);
    setRelativeMetadataError(null);
    if (!currentProfile) {
      setRelativeMetadataLoading(false);
      return () => {
        cancelled = true;
      };
    }

    setRelativeMetadataLoading(true);
    void getDatasetInfo(datasetId)
      .then((info) => {
        if (cancelled) return;
        const parsed = parseRelativeActionMetadata(info);
        setRelativeMetadata(parsed);
        setRelativeMetadataError(parsed.error);
      })
      .catch((requestError: unknown) => {
        if (cancelled) return;
        setRelativeMetadata(null);
        setRelativeMetadataError(
          requestError instanceof Error
            ? requestError.message
            : "Relative Action 메타데이터를 불러오지 못했습니다.",
        );
      })
      .finally(() => {
        if (!cancelled) setRelativeMetadataLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [currentProfile, datasetId]);

  useEffect(() => {
    if (!relativeMetadata) return;
    setRelativeActionDimensions((current) =>
      filterValidRelativeDimensions(current, relativeMetadata.dimensions),
    );
  }, [relativeMetadata]);

  const selectedCount = useMemo(
    () =>
      selectionCount(
        selectionMode,
        dataset?.total_episodes,
        flags?.episode_indices.length,
      ),
    [dataset?.total_episodes, flags?.episode_indices.length, selectionMode],
  );
  const explicitInput = useMemo(
    () => parseExplicitEval(explicitEval),
    [explicitEval],
  );
  const explicitIndices = explicitInput.indices;
  const explicitError =
    operation === "train_eval_split" && splitMethod === "explicit"
      ? (explicitInput.error ??
        validateExplicitEval(
          explicitIndices,
          dataset?.total_episodes,
          selectionMode,
          flags?.episode_indices,
        ))
      : null;
  const overridesInput = useMemo(
    () => parseTrimOverrides(trimOverrides),
    [trimOverrides],
  );
  const recipes = useMemo(
    () =>
      allRecipes.filter(
        (recipe) =>
          !recipe.archived_at &&
          recipe.dataset_fingerprint === dataset?.fingerprint,
      ),
    [allRecipes, dataset?.fingerprint],
  );
  const hiddenRecipes = useMemo(
    () =>
      allRecipes.filter(
        (recipe) =>
          recipe.archived_at &&
          recipe.dataset_fingerprint === dataset?.fingerprint,
      ),
    [allRecipes, dataset?.fingerprint],
  );
  const earlierRecipes = useMemo(
    () =>
      dataset
        ? allRecipes.filter(
            (recipe) =>
              !recipe.archived_at &&
              recipe.dataset_fingerprint !== dataset.fingerprint,
          )
        : [],
    [allRecipes, dataset],
  );
  const editingRecipe =
    recipes.find((recipe) => recipe.id === editingRecipeId) ?? null;
  const form = useMemo<CurationForm>(
    () => ({
      name,
      selectionMode,
      operation,
      splitMethod,
      explicitEval,
      evalPercent,
      splitSeed,
      trimConfig,
      trimDimensions,
      trimOverrides,
      includeAnnotations,
      relativeActionEnabled,
      relativeActionDimensions,
      relativeActionChunkSize,
    }),
    [
      name,
      selectionMode,
      operation,
      splitMethod,
      explicitEval,
      evalPercent,
      splitSeed,
      trimConfig,
      trimDimensions,
      trimOverrides,
      includeAnnotations,
      relativeActionEnabled,
      relativeActionDimensions,
      relativeActionChunkSize,
    ],
  );
  const formChanged = !sameCurationForm(form, formBaseline);

  // Kept per dataset and user in this browser only; an empty form leaves
  // nothing behind.
  useEffect(() => {
    if (skipDraftSave.current) {
      skipDraftSave.current = false;
      return;
    }
    if (!draftKey) return;
    try {
      if (!editingRecipeId && sameCurationForm(form, DEFAULT_CURATION_FORM))
        window.localStorage.removeItem(draftKey);
      else
        window.localStorage.setItem(
          draftKey,
          serializeCurationDraft({ form, editingRecipeId }),
        );
    } catch {
      // Storage blocked or full: the form still works, it is just not kept.
    }
  }, [draftKey, form, editingRecipeId]);
  const splitUniverseCount =
    splitMethod === "flagged" ? dataset?.total_episodes : selectedCount;
  const selectionRuleIgnored =
    operation === "train_eval_split" && splitMethod === "flagged";
  const evalCount =
    operation === "train_eval_split" &&
    splitUniverseCount !== null &&
    splitUniverseCount !== undefined
      ? splitMethod === "flagged"
        ? (flags?.episode_indices.length ?? 0)
        : splitMethod === "explicit"
          ? explicitError
            ? null
            : explicitIndices.length
          : usableEvalPercent(evalPercent)
            ? roundedEvalCount(splitUniverseCount, evalPercent)
            : null
      : null;
  const trainCount =
    evalCount === null ||
    splitUniverseCount === null ||
    splitUniverseCount === undefined
      ? null
      : splitUniverseCount - evalCount;
  const formSelectionMode = effectiveCurationSelectionMode({
    operation,
    selection_mode: selectionMode,
    split_config: { method: splitMethod },
  });
  const selectedEpisodes = useMemo(
    () =>
      dataset?.total_episodes === null ||
      dataset?.total_episodes === undefined ||
      !flags
        ? null
        : curationSelectedEpisodes(
            formSelectionMode,
            dataset.total_episodes,
            flags.episode_indices,
          ),
    [dataset?.total_episodes, flags, formSelectionMode],
  );
  const trimPreviewSample = useMemo(
    () => evenlySpacedEpisodes(selectedEpisodes ?? [], 8),
    [selectedEpisodes],
  );
  const compatibleRelativeDimensions =
    relativeMetadata?.dimensions.filter((dimension) => dimension.compatible) ??
    [];
  const relativeSelectionInvalid =
    relativeActionEnabled &&
    (relativeMetadataLoading ||
      Boolean(relativeMetadataError) ||
      compatibleRelativeDimensions.length === 0 ||
      relativeActionDimensions.length === 0 ||
      !Number.isInteger(relativeActionChunkSize) ||
      relativeActionChunkSize < 1 ||
      relativeActionChunkSize > 1024);
  const stationaryTrimUnsupported =
    trimConfig.enabled &&
    trimConfig.method === "stationary" &&
    !supportsStationaryTrim(dataset?.codebase_version);
  const stationaryEpsilonInvalid =
    trimConfig.enabled &&
    trimConfig.method === "stationary" &&
    (!Number.isFinite(trimConfig.state_epsilon) ||
      trimConfig.state_epsilon <= 0);

  // The Trim settings as a recipe stores them; throws on invalid manual ranges.
  function buildTrimConfig(): TrimConfig {
    if (overridesInput.error) throw new Error(overridesInput.error);
    return {
      ...trimConfig,
      recompute_statistics:
        relativeActionEnabled || (trimConfig.recompute_statistics ?? true),
      dimensions:
        trimConfig.method === "stationary"
          ? []
          : trimDimensions
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
      episode_overrides: overridesInput.overrides,
    };
  }

  /** Fills the form with a saved recipe: to change it, or for a new one. */
  function loadRecipe(recipe: CurationRecipe, use: "edit" | "copy" | "new") {
    const next = curationFormFromRecipe(
      recipe,
      use === "copy" ? `${recipe.name} 복사본` : recipe.name,
    );
    if (
      formChanged &&
      !sameCurationForm(form, next) &&
      !window.confirm(
        "작성 중인 입력을 이 Recipe의 설정으로 바꿉니다. 계속할까요?",
      )
    )
      return;
    applyForm(next);
    setFormBaseline(next);
    setEditingRecipeId(use === "edit" ? recipe.id : null);
    setTrimDetailsOpen(Boolean(next.trimOverrides));
    setError(null);
    setSaveError(null);
    setNotice(null);
    formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /** Back to an empty form for a new recipe (asks first when input would go). */
  function clearForm(question: string) {
    if (
      formChanged &&
      !sameCurationForm(form, DEFAULT_CURATION_FORM) &&
      !window.confirm(question)
    )
      return;
    applyForm(DEFAULT_CURATION_FORM);
    setFormBaseline(DEFAULT_CURATION_FORM);
    setEditingRecipeId(null);
    setTrimDetailsOpen(false);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!currentProfile || !name.trim()) return;
    if (explicitError) {
      setSaveError(explicitError);
      return;
    }
    if (overridesInput.error) {
      setSaveError(overridesInput.error);
      setTrimDetailsOpen(true);
      return;
    }
    if (stationaryTrimUnsupported) {
      setSaveError(
        "State 정지 판정 Trim은 v3.0 데이터셋에서만 사용할 수 있습니다. 고급 설정에서 움직임 판정을 선택하세요.",
      );
      return;
    }
    if (stationaryEpsilonInvalid) {
      setSaveError("State 허용 오차는 0보다 큰 유한한 값이어야 합니다.");
      return;
    }
    if (
      operation === "train_eval_split" &&
      splitMethod === "random" &&
      !usableEvalPercent(evalPercent)
    ) {
      setSaveError("Eval 비율(0–100 %)을 입력하세요.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const recipe = {
        name: name.trim(),
        selection_mode: selectionMode,
        operation,
        trim_config: buildTrimConfig(),
        include_annotations: includeAnnotations,
        relative_action: buildRelativeActionConfig(
          relativeActionEnabled,
          relativeActionDimensions,
          relativeMetadata?.dimensions ?? [],
          relativeActionChunkSize,
        ),
        split_config: {
          method: operation === "train_eval_split" ? splitMethod : "random",
          eval_percent: requestEvalPercent(evalPercent),
          seed: splitSeed,
          ...(operation === "train_eval_split" && splitMethod === "explicit"
            ? { eval_episode_indices: explicitIndices }
            : {}),
        } satisfies TrainEvalSplitConfig,
      };
      const saved = editingRecipe
        ? await updateCurationRecipe(
            editingRecipe.id,
            currentProfile.id,
            curationRecipeUpdate(editingRecipe, recipe),
          )
        : await createCurationRecipe(
            datasetId,
            currentProfile.id,
            recipe.name,
            recipe.selection_mode,
            recipe.operation,
            recipe.trim_config,
            recipe.include_annotations,
            recipe.relative_action,
            recipe.split_config,
          );
      showRecipe(saved);
      setEditingRecipeId(null);
      setName("");
      setFormBaseline({ ...form, name: "" });
      setNotice(null);
      showCardNote(
        saved.id,
        "ok",
        editingRecipe
          ? `‘${saved.name}’ Recipe를 수정했습니다. 이미 시작한 작업은 실행 순간의 설정을 그대로 씁니다.`
          : `‘${saved.name}’ Recipe를 저장했습니다. 출력 이름을 확인하고 위의 ‘새 데이터셋 만들기’로 실행하세요.`,
      );
    } catch (requestError) {
      setSaveError(
        curationRecipeError(
          requestError,
          editingRecipe
            ? "Recipe를 수정하지 못했습니다."
            : "Recipe를 저장하지 못했습니다.",
        ),
      );
    } finally {
      setSaving(false);
    }
  }

  /** A recipe's own answer in its card; the latest one is brought into view. */
  function showCardNote(
    recipeId: string,
    tone: "ok" | "error",
    text: string,
    reload = false,
  ) {
    setCardNotes((current) => ({
      ...current,
      [recipeId]: { tone, text, reload },
    }));
    setLastNote({ recipeId });
  }

  function forgetCardNote(recipeId: string) {
    setCardNotes((current) => {
      if (!(recipeId in current)) return current;
      const next = { ...current };
      delete next[recipeId];
      return next;
    });
  }

  async function executeRecipe(recipe: CurationRecipe) {
    if (!currentProfile || runningIds.has(recipe.id)) return;
    // 다시 불러오기 is offered unless the person's own input is the cause
    // (an empty or rejected output name): a reload would only clear it.
    const refuse = (text: string, reload = true) => {
      setError(null);
      showCardNote(recipe.id, "error", text, reload);
    };
    const issue = recipeRunIssue(recipe);
    if (issue) {
      refuse(issue);
      return;
    }
    if (
      recipe.trim_config.enabled &&
      recipe.trim_config.method === "stationary" &&
      !supportsStationaryTrim(dataset?.codebase_version)
    ) {
      refuse(
        "이 Recipe의 State 정지 판정 Trim은 v3.0 데이터셋에서만 실행할 수 있습니다.",
      );
      return;
    }
    const outputName = curationOutputName(
      outputNames[recipe.id] ?? dataset?.name ?? "dataset",
    );
    if (!outputName) {
      refuse("출력 이름을 입력하세요.", false);
      return;
    }
    const profileId = currentProfile.id;
    setRunningIds((current) => new Set(current).add(recipe.id));
    setError(null);
    setNotice(null);
    forgetCardNote(recipe.id);
    try {
      const job = await runCurationRecipe(
        recipe.id,
        profileId,
        outputName,
        runIntents.key(
          recipe.id,
          JSON.stringify([profileId, recipe.updated_at, outputName]),
        ),
      );
      runIntents.accepted(recipe.id);
      showCardNote(
        recipe.id,
        "ok",
        `작업을 시작했습니다 (작업 ${job.id.slice(0, 8)}). 진행률과 남은 시간은 화면 왼쪽 아래 작업 도크에서 볼 수 있습니다. 끝난 뒤에는 작업 도크의 ‘최근 완료·실패 작업’이나 작업 기록에서 출력 데이터셋을 열 수 있습니다.`,
      );
    } catch (requestError) {
      refuse(
        requestError instanceof Error
          ? requestError.message
          : "Recipe 실행을 시작하지 못했습니다.",
        runRefusalOffersReload(requestError),
      );
    } finally {
      setRunningIds((current) => {
        const next = new Set(current);
        next.delete(recipe.id);
        return next;
      });
    }
  }

  // The card whose answer came last is brought into view when it is below
  // the screen.
  useEffect(() => {
    if (lastNote)
      noteElements.current
        .get(lastNote.recipeId)
        ?.scrollIntoView({ block: "nearest" });
  }, [lastNote]);

  // A refused save is brought into view at the save row.
  useEffect(() => {
    if (saveError) saveErrorRef.current?.scrollIntoView({ block: "nearest" });
  }, [saveError]);

  function showRecipe(saved: CurationRecipe) {
    setAllRecipes((current) => [
      saved,
      ...current.filter((item) => item.id !== saved.id),
    ]);
  }

  // Hiding keeps the recipe on the server: the notice and the hidden list
  // bring it back.
  async function deleteRecipe(recipe: CurationRecipe) {
    if (!currentProfile) return;
    setDeletingId(recipe.id);
    setError(null);
    forgetCardNote(recipe.id);
    try {
      const hidden = await updateCurationRecipe(recipe.id, currentProfile.id, {
        archived: true,
      });
      showRecipe(hidden);
      if (editingRecipeId === recipe.id) setEditingRecipeId(null);
      setNotice({
        text: `‘${recipe.name}’ Recipe를 목록에서 숨겼습니다. 아래 ‘숨긴 Recipe’에서도 되살릴 수 있습니다.`,
        restore: hidden,
      });
    } catch (requestError) {
      setError(
        curationRecipeError(requestError, "Recipe를 삭제하지 못했습니다."),
      );
    } finally {
      setDeletingId(null);
    }
  }

  async function restoreRecipe(recipe: CurationRecipe) {
    if (!currentProfile) return;
    setRestoringId(recipe.id);
    setError(null);
    forgetCardNote(recipe.id);
    try {
      showRecipe(
        await updateCurationRecipe(recipe.id, currentProfile.id, {
          archived: false,
        }),
      );
      setNotice({ text: `‘${recipe.name}’ Recipe를 되살렸습니다.` });
    } catch (requestError) {
      setError(
        curationRecipeError(requestError, "Recipe를 되살리지 못했습니다."),
      );
    } finally {
      setRestoringId(null);
    }
  }

  function recipeRunIssue(recipe: CurationRecipe): string | null {
    if (loading || !dataset || !flags)
      return "원본과 선택 범위를 확인 중입니다.";
    if (recipe.dataset_fingerprint !== dataset.fingerprint)
      return "원본 리비전이 변경되었습니다. 현재 원본으로 Recipe를 다시 저장하세요.";
    if (
      recipe.operation === "train_eval_split" &&
      recipe.split_config.method === "explicit"
    )
      return validateExplicitEval(
        recipe.split_config.eval_episode_indices ?? [],
        dataset.total_episodes,
        recipe.selection_mode,
        flags.episode_indices,
      );
    if (
      recipe.operation === "train_eval_split" &&
      recipe.split_config.method === "flagged" &&
      (!flags.episode_indices.length ||
        flags.episode_indices.length === dataset.total_episodes)
    )
      return "기존 Flag 분할에는 Train과 Eval이 각각 하나 이상 필요합니다.";
    if (
      selectionCount(
        effectiveCurationSelectionMode(recipe),
        dataset.total_episodes,
        flags.episode_indices.length,
      ) === 0
    )
      return "실행 시 선택할 에피소드가 없습니다. 검토 Flag 또는 선택 규칙을 확인하세요.";
    return null;
  }

  if (!profileLoading && !currentProfile) {
    return (
      <div className="workbench-page">
        <section className="curation-empty">
          <LuFlag aria-hidden />
          <h1>사용자를 먼저 선택하세요</h1>
          <p>Flag와 Recipe는 사용자별로 따로 저장됩니다.</p>
          <button
            type="button"
            className="workbench-button workbench-button--primary"
            onClick={openProfileDialog}
          >
            사용자 선택
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="workbench-page curation-page">
      <WorkbenchBand
        name={dataset?.name}
        line={dataset ? datasetMetaLine(dataset) : undefined}
        wait={{ datasetId }}
        tools={
          dataset && (
            <Link
              href={registeredDatasetViewerPath(dataset.id)}
              className="workbench-button"
            >
              <LuPlay aria-hidden /> 에피소드 보기에서 Flag · 언어 주석 편집
            </Link>
          )
        }
      />

      {error && (
        <div className="curation-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => void load()}>
            다시 불러오기
          </button>
        </div>
      )}
      {notice && (
        <div className="curation-notice" role="status">
          <span>{notice.text}</span>
          {notice.restore && (
            <button
              type="button"
              onClick={() =>
                notice.restore && void restoreRecipe(notice.restore)
              }
              disabled={restoringId === notice.restore.id}
            >
              <LuArchiveRestore aria-hidden /> 되돌리기
            </button>
          )}
        </div>
      )}

      <section className="curation-ledger" aria-label="현재 선택 상태">
        <div>
          <small>사용자</small>
          <strong>{currentProfile?.name ?? "확인 중"}</strong>
        </div>
        <div title="리비전 = meta/info.json의 메타데이터 지문(SHA-256 앞 10자). info.json이 바뀌면 Flag·주석·Recipe가 새 리비전으로 따로 저장됩니다.">
          <small>리비전</small>
          <strong className="font-mono">
            {dataset?.fingerprint.slice(0, 10) ?? "—"}
          </strong>
        </div>
        <div className="curation-ledger__flag">
          <small>Flag</small>
          <strong>{flags?.episode_indices.length ?? "—"}</strong>
        </div>
        <div>
          <small>전체 에피소드</small>
          <strong>{dataset?.total_episodes ?? "—"}</strong>
        </div>
      </section>

      <div className="curation-grid">
        <form
          ref={formRef}
          className="curation-builder"
          onSubmit={handleSubmit}
        >
          {editingRecipe && (
            <div className="curation-edit-banner" role="status">
              <LuPencil aria-hidden />
              <span>
                <strong>‘{editingRecipe.name}’ 수정 중</strong>
                <small>
                  저장하면 이 Recipe의 설정을 바꿉니다. 이미 시작한 작업은 실행
                  순간의 설정을 그대로 씁니다.
                </small>
              </span>
              <button
                type="button"
                onClick={() =>
                  clearForm(
                    "저장하지 않은 수정을 버리고 빈 입력으로 돌아갑니다. 계속할까요?",
                  )
                }
              >
                수정 취소
              </button>
            </div>
          )}
          <div className="curation-section-title">
            <h2>어떤 결과가 필요한가요?</h2>
          </div>
          <fieldset className="curation-mode-grid" disabled={loading}>
            <legend className="sr-only">만들 결과</legend>
            {CREATABLE_CURATION_OPERATIONS.map((item) => (
              <label
                key={item.value}
                className={operation === item.value ? "is-selected" : ""}
              >
                <input
                  type="radio"
                  name="operation"
                  checked={operation === item.value}
                  onChange={() => setOperation(item.value)}
                />
                <span className="curation-mode-marker" aria-hidden />
                <strong>{item.label}</strong>
                <small>{item.description}</small>
              </label>
            ))}
          </fieldset>
          <div className="curation-section-title">
            <h2>에피소드 선택 규칙</h2>
          </div>

          <fieldset
            className="curation-mode-grid"
            disabled={loading || selectionRuleIgnored}
          >
            <legend className="sr-only">에피소드 선택 규칙</legend>
            {MODES.map((mode) => (
              <label
                key={mode.value}
                className={selectionMode === mode.value ? "is-selected" : ""}
              >
                <input
                  type="radio"
                  name="selection-mode"
                  value={mode.value}
                  checked={selectionMode === mode.value}
                  onChange={() => setSelectionMode(mode.value)}
                />
                <span className="curation-mode-marker" aria-hidden />
                <strong>{mode.label}</strong>
                {mode.description && <small>{mode.description}</small>}
              </label>
            ))}
          </fieldset>
          {selectionRuleIgnored && (
            <p className="curation-selection-note" role="note">
              Flag 기준 Train/Eval은 위 선택 규칙을 사용하지 않고 전체
              에피소드에서 Flag를 Eval, 나머지를 Train으로 나눕니다.
            </p>
          )}

          {operation === "train_eval_split" && (
            <section
              className="curation-split-panel"
              aria-labelledby="split-method-title"
            >
              <div>
                <strong id="split-method-title">분할 방식</strong>
                <small>
                  Eval은 검토 Flag가 아니라 별도로 정합니다. 위에서 선택한 범위
                  안에서 분할합니다.
                </small>
              </div>
              <div className="curation-split-methods">
                <label
                  className={splitMethod === "explicit" ? "is-selected" : ""}
                >
                  <input
                    type="radio"
                    name="split-method"
                    checked={splitMethod === "explicit"}
                    onChange={() => setSplitMethod("explicit")}
                  />
                  <span>Eval 직접 지정</span>
                </label>
                <label
                  className={splitMethod === "random" ? "is-selected" : ""}
                >
                  <input
                    type="radio"
                    name="split-method"
                    checked={splitMethod === "random"}
                    onChange={() => setSplitMethod("random")}
                  />
                  <span>랜덤 비율</span>
                </label>
              </div>
              {splitMethod === "explicit" && (
                <label className="curation-explicit-field">
                  <span>Eval 에피소드 번호 (0부터 시작)</span>
                  <textarea
                    value={explicitEval}
                    onChange={(event) => setExplicitEval(event.target.value)}
                    placeholder="예: 1, 4, 12 또는 100-299 · 쉼표·공백·줄바꿈으로 구분"
                    rows={3}
                    aria-invalid={Boolean(explicitError)}
                    aria-describedby="explicit-eval-help"
                  />
                  <small id="explicit-eval-help">
                    번호와 범위(100-299 또는 100~299, 양 끝 포함)를 쓸 수
                    있습니다. Recipe에는 펼친 번호 목록을 저장하고, 나머지 선택
                    에피소드는 Train입니다. 중복·범위 밖 번호는 자동 제외하지
                    않습니다.
                  </small>
                  {!explicitInput.error && explicitIndices.length > 0 && (
                    <p className="curation-relative-status" aria-live="polite">
                      입력한 Eval 번호 {explicitIndices.length.toLocaleString()}
                      개
                    </p>
                  )}
                  {explicitError && (
                    <p
                      className="curation-relative-status is-error"
                      role="alert"
                    >
                      {explicitError}
                    </p>
                  )}
                </label>
              )}
              {splitMethod === "random" && (
                <div className="curation-split-controls">
                  <label>
                    <span>Eval 비율</span>
                    <div>
                      <input
                        type="range"
                        min="0"
                        max="100"
                        step="0.1"
                        value={Number.isFinite(evalPercent) ? evalPercent : 0}
                        onChange={(event) =>
                          setEvalPercent(Number(event.target.value))
                        }
                        aria-label="Eval 비율"
                      />
                      <input
                        type="number"
                        required
                        min="0"
                        max="100"
                        step="0.1"
                        value={Number.isFinite(evalPercent) ? evalPercent : ""}
                        onChange={(event) =>
                          // An empty box is no ratio, not 0 %.
                          setEvalPercent(event.target.valueAsNumber)
                        }
                        aria-label="Eval 비율 퍼센트"
                        aria-invalid={!usableEvalPercent(evalPercent)}
                      />
                      <span>%</span>
                    </div>
                  </label>
                  <label>
                    <span>랜덤 시드</span>
                    <input
                      type="number"
                      required
                      min="0"
                      max="2147483647"
                      step="1"
                      value={splitSeed}
                      onChange={(event) =>
                        setSplitSeed(Number(event.target.value))
                      }
                    />
                    <small>
                      같은 에피소드 목록·비율·시드는 같은 분할을 만듭니다.
                    </small>
                  </label>
                </div>
              )}
              <div className="curation-split-preview" aria-live="polite">
                <span>선택 범위 {splitUniverseCount ?? "—"}</span>
                <strong>Train {trainCount ?? "—"}</strong>
                <strong>Eval {evalCount ?? "—"}</strong>
              </div>
              {splitMethod === "random" && !usableEvalPercent(evalPercent) && (
                <p className="curation-relative-status is-error" role="alert">
                  Eval 비율(0–100 %)을 입력하세요.
                </p>
              )}
              {splitMethod === "random" && (
                <small className="curation-split-rounding">
                  Eval 수 = floor(선택 수 × 비율 ÷ 100 + 0.5). 0%와 100%는 빈 쪽
                  데이터셋을 만들지 않습니다.
                </small>
              )}
            </section>
          )}

          <div className="curation-section-title">
            <h2>앞뒤 정지 구간 Trim</h2>
          </div>
          <div className="curation-trim-panel">
            <label className="curation-trim-toggle">
              <input
                type="checkbox"
                checked={trimConfig.enabled}
                onChange={(event) =>
                  setTrimConfig((current) => ({
                    ...current,
                    enabled: event.target.checked,
                  }))
                }
              />
              <LuScissors aria-hidden />
              <span>
                <strong>자동 Trim 사용</strong>
                <small>
                  앞·뒤의 정지 구간만 자릅니다. 중간 정지는 남습니다.
                </small>
              </span>
            </label>
            {trimConfig.enabled && (
              <>
                <p className="curation-relative-status">
                  선택한 방식: {trimMethodLabel(trimConfig.method)} · 남을
                  구간은 아래 미리보기로 실행 전에 확인할 수 있습니다.
                </p>
                <TrimPreview
                  datasetId={datasetId}
                  sample={trimPreviewSample}
                  buildConfig={buildTrimConfig}
                  configKey={JSON.stringify([
                    trimConfig,
                    trimDimensions,
                    trimOverrides,
                  ])}
                />
                {stationaryTrimUnsupported && (
                  <p className="curation-relative-status is-error" role="alert">
                    현재 원본은 State 정지 판정 Trim을 지원하지 않습니다(v3.0
                    전용). 고급 설정에서 움직임 판정을 선택하세요.
                  </p>
                )}
                <details
                  className="curation-advanced"
                  open={trimDetailsOpen}
                  onToggle={(event) =>
                    setTrimDetailsOpen(event.currentTarget.open)
                  }
                >
                  <summary>Trim 고급 설정 · 방식, 여유 시간, 수동 범위</summary>
                  <div className="curation-trim-fields">
                    <label className="curation-trim-toggle curation-trim-wide">
                      <input
                        type="checkbox"
                        checked={
                          relativeActionEnabled ||
                          (trimConfig.recompute_statistics ?? true)
                        }
                        disabled={relativeActionEnabled}
                        onChange={(event) =>
                          setTrimConfig((current) => ({
                            ...current,
                            recompute_statistics: event.target.checked,
                          }))
                        }
                      />
                      <span>
                        <strong>분포 통계 재계산</strong>
                        <small>
                          {relativeActionEnabled
                            ? "Relative 출력의 정규화 정보 생성에는 통계 재계산이 필요합니다."
                            : "선택 사항 · 생략해도 프레임 수·인덱스·영상 구간은 갱신합니다. 학습 전 최종 데이터로 norm_stats를 계산하세요."}
                        </small>
                      </span>
                    </label>
                    <fieldset className="curation-trim-methods curation-trim-wide">
                      <legend>Trim 판정 방식</legend>
                      <label
                        className={
                          trimConfig.method === "stationary"
                            ? "is-selected"
                            : ""
                        }
                      >
                        <input
                          type="radio"
                          name="trim-method"
                          checked={trimConfig.method === "stationary"}
                          onChange={() =>
                            setTrimConfig((current) => ({
                              ...current,
                              method: "stationary",
                            }))
                          }
                        />
                        <strong>{trimMethodLabel("stationary")}</strong>
                        <small>
                          observation.state 전체 차원을 첫·마지막 프레임과 비교
                        </small>
                      </label>
                      <label
                        className={
                          trimConfig.method === "legacy_motion"
                            ? "is-selected"
                            : ""
                        }
                      >
                        <input
                          type="radio"
                          name="trim-method"
                          checked={trimConfig.method === "legacy_motion"}
                          onChange={() =>
                            setTrimConfig((current) => ({
                              ...current,
                              method: "legacy_motion",
                            }))
                          }
                        />
                        <strong>{trimMethodLabel("legacy_motion")}</strong>
                        <small>
                          정규화한 Action·State 변화량과 지속 시간 사용 · 영상을
                          다시 인코딩합니다(시간 증가, 화질 소폭 손실). v3.0
                          원본은 영상 파일 하나에 여러 에피소드가 들어 있어 모든
                          에피소드를, v2.x 원본은 잘린 에피소드만 다시
                          인코딩합니다. v3.0→v3.0에서는 State 정지 판정을
                          권장합니다.
                        </small>
                      </label>
                    </fieldset>
                    {trimConfig.method === "stationary" ? (
                      <>
                        <label>
                          <span>State 허용 오차 (절대 단위)</span>
                          <input
                            type="number"
                            required
                            min="0.000000001"
                            step="any"
                            value={trimConfig.state_epsilon}
                            onChange={(event) =>
                              setTrimConfig((current) => ({
                                ...current,
                                state_epsilon: event.target.valueAsNumber,
                              }))
                            }
                            aria-invalid={stationaryEpsilonInvalid}
                          />
                          <small>
                            현재 {radiansWithDegrees(trimConfig.state_epsilon)}{" "}
                            (회전 관절 기준) · 기본 0.0005 rad ≈ 0.029° · 모든
                            state 차이가 이 값 이하면 정지로 봅니다.
                          </small>
                        </label>
                        {stationaryEpsilonInvalid && (
                          <p
                            className="curation-trim-status is-error"
                            role="alert"
                          >
                            State 허용 오차에 0보다 큰 값을 입력하세요(기본
                            0.0005). 이 값이 있어야 Recipe를 저장할 수 있습니다.
                          </p>
                        )}
                        <div className="curation-trim-note curation-trim-wide">
                          <strong>
                            무재인코딩 · 원본 코덱과 영상 바이트 유지
                          </strong>
                          <p>
                            v3.0 영상 파일 전체를 그대로 복사하고 에피소드의
                            재생 구간만 조정합니다. 잘라낸 구간도 파일 안에는
                            남으므로 저장 용량은 줄지 않습니다. 분포 통계
                            재계산을 선택하면 남은 프레임 기준으로 통계를
                            계산합니다.
                          </p>
                        </div>
                        {stationaryTrimUnsupported && (
                          <p
                            className="curation-trim-status is-error curation-trim-wide"
                            role="alert"
                          >
                            현재 데이터셋은{" "}
                            {dataset?.codebase_version ?? "버전 미확인"}
                            입니다. State 정지 판정은 영상 구간 참조를 지원하는
                            v3.0에서만 사용할 수 있습니다. 움직임 판정을
                            선택하면 v2에서도 실행할 수 있습니다.
                          </p>
                        )}
                      </>
                    ) : (
                      <label>
                        <span>정규화 임계값</span>
                        <input
                          type="number"
                          min="0"
                          max="10"
                          step="0.005"
                          value={trimConfig.threshold}
                          onChange={(event) =>
                            setTrimConfig((current) => ({
                              ...current,
                              threshold: Number(event.target.value),
                            }))
                          }
                        />
                      </label>
                    )}
                    {(["start", "end"] as const).map((side) => (
                      <div className="curation-trim-wide" key={side}>
                        <strong>
                          {side === "start" ? "앞 구간" : "뒤 구간"}
                        </strong>
                        <div className="curation-trim-fields">
                          {trimConfig.method === "legacy_motion" && (
                            <label>
                              <span>
                                {side === "start" ? "앞" : "뒤"} 움직임 판정
                                시간 (초)
                              </span>
                              <input
                                type="number"
                                required
                                min="0.1"
                                max="30"
                                step="0.1"
                                value={
                                  trimConfig[`${side}_hold_time_s`] ??
                                  trimConfig.hold_time_s
                                }
                                onChange={(event) =>
                                  setTrimConfig((current) => ({
                                    ...current,
                                    [`${side}_hold_time_s`]: Number(
                                      event.target.value,
                                    ),
                                  }))
                                }
                              />
                              <small>
                                이 시간 이상 이어진 움직임으로 경계를 찾습니다.
                              </small>
                            </label>
                          )}
                          <label>
                            <span>
                              {side === "start" ? "앞" : "뒤"} 여유 시간 (초)
                            </span>
                            <input
                              type="number"
                              required
                              min="0"
                              max="60"
                              step="0.1"
                              value={
                                trimConfig[`${side}_margin_s`] ??
                                trimConfig.margin_s
                              }
                              onChange={(event) =>
                                setTrimConfig((current) => ({
                                  ...current,
                                  [`${side}_margin_s`]: Number(
                                    event.target.value,
                                  ),
                                }))
                              }
                            />
                            <small>
                              {trimConfig.method === "stationary"
                                ? side === "start"
                                  ? "첫 비정지 프레임 전"
                                  : "마지막 비정지 프레임 후"
                                : side === "start"
                                  ? "움직임 시작 전"
                                  : "움직임 종료 후"}{" "}
                              남길 시간입니다. 0이면 여유 없이 자릅니다.
                            </small>
                          </label>
                        </div>
                      </div>
                    ))}
                    {trimConfig.method === "legacy_motion" && (
                      <label className="curation-trim-wide">
                        <span>사용할 Action·State 차원 (선택)</span>
                        <input
                          value={trimDimensions}
                          onChange={(event) =>
                            setTrimDimensions(event.target.value)
                          }
                          placeholder="비우면 공통 차원 자동 선택 · 예: joint_0, joint_1"
                        />
                      </label>
                    )}
                    <label className="curation-trim-wide">
                      <span>에피소드별 수동 범위 (선택) · 단위: 프레임</span>
                      <textarea
                        value={trimOverrides}
                        onChange={(event) =>
                          setTrimOverrides(event.target.value)
                        }
                        placeholder={
                          "한 줄에 하나씩 ‘에피소드: 시작-끝’ 프레임\n예: 4: 10-120 → 10–119 프레임을 남김"
                        }
                        rows={3}
                        aria-invalid={Boolean(overridesInput.error)}
                        aria-describedby="trim-overrides-help"
                      />
                      <small id="trim-overrides-help">
                        시작 프레임은 남기고 끝 프레임부터 자릅니다(끝 제외).
                        적은 에피소드는 자동 판정 대신 이 범위를 씁니다.
                      </small>
                      {overridesInput.error && (
                        <p
                          className="curation-relative-status is-error"
                          role="alert"
                        >
                          {overridesInput.error}
                        </p>
                      )}
                    </label>
                  </div>
                </details>
              </>
            )}
          </div>

          <div className="curation-selection-preview">
            <LuLayers3 aria-hidden />
            <span>
              현재 기준 <strong>{selectedCount ?? "—"}</strong>개 에피소드 선택
            </span>
          </div>

          <div className="curation-section-title">
            <h2>Annotation 반영</h2>
          </div>
          <div className="curation-trim-panel">
            <label className="curation-trim-toggle">
              <input
                type="checkbox"
                checked={includeAnnotations}
                onChange={(event) =>
                  setIncludeAnnotations(event.target.checked)
                }
              />
              <LuMessageSquareText aria-hidden />
              <span>
                <strong>Annotation 포함</strong>
                <small>
                  언어 주석 탭에서 저장한 task 문장과 주석을 넣습니다.
                </small>
              </span>
            </label>
          </div>

          <div className="curation-section-title">
            <h2>Relative Action</h2>
          </div>
          <div className="curation-trim-panel">
            <label className="curation-trim-toggle">
              <input
                type="checkbox"
                checked={relativeActionEnabled}
                onChange={(event) =>
                  setRelativeActionEnabled(event.target.checked)
                }
              />
              <LuMove3D aria-hidden />
              <span>
                <strong>Relative Action 프로필 포함</strong>
                <small>
                  학습할 때 action[t+k] − state[t]로 바꿉니다. 원본 값은 그대로
                  둡니다.
                </small>
              </span>
            </label>
            {relativeActionEnabled && (
              <>
                <p className="curation-relative-status">
                  {relativeActionDimensions.length}개 Relative 차원 선택 · 아래
                  설정에서 호환 차원을 지정하세요. 통계 재계산과 학습 코드
                  연결이 필요합니다.
                </p>
                <details className="curation-advanced">
                  <summary>Relative Action 고급 설정 · 차원과 chunk</summary>
                  <div className="curation-relative-config">
                    <div className="curation-relative-toolbar">
                      <div>
                        <strong>Action 차원</strong>
                        <small>
                          체크한 차원은 Relative, 나머지는 Absolute로
                          유지됩니다.
                        </small>
                      </div>
                      <div>
                        <button
                          type="button"
                          onClick={() =>
                            setRelativeActionDimensions(
                              compatibleRelativeDimensions.map(
                                (dimension) => dimension.name,
                              ),
                            )
                          }
                          disabled={
                            relativeMetadataLoading ||
                            compatibleRelativeDimensions.length === 0
                          }
                        >
                          호환 차원 전체 선택
                        </button>
                        <button
                          type="button"
                          onClick={() => setRelativeActionDimensions([])}
                          disabled={relativeActionDimensions.length === 0}
                        >
                          선택 해제
                        </button>
                      </div>
                    </div>

                    <p className="curation-relative-status">
                      출력에 Relative 통계와 공식 processor 설정을 포함합니다.
                      학습 코드에는 자동 적용되지 않으므로 출력의
                      RELATIVE_TRAINING.md에 따라 연결해야 합니다.
                    </p>

                    {relativeMetadataLoading ? (
                      <p className="curation-relative-status">
                        Action · State 메타데이터 확인 중…
                      </p>
                    ) : relativeMetadataError ? (
                      <p
                        className="curation-relative-status is-error"
                        role="alert"
                      >
                        {relativeMetadataError}
                      </p>
                    ) : (
                      <div className="curation-relative-dimensions">
                        {relativeMetadata?.dimensions.map((dimension) => {
                          const checked = relativeActionDimensions.includes(
                            dimension.name,
                          );
                          return (
                            <label
                              key={`${dimension.index}:${dimension.name}`}
                              className={checked ? "is-relative" : ""}
                              title={dimension.reason ?? undefined}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!dimension.compatible}
                                onChange={(event) =>
                                  setRelativeActionDimensions((current) =>
                                    event.target.checked
                                      ? [...current, dimension.name]
                                      : current.filter(
                                          (name) => name !== dimension.name,
                                        ),
                                  )
                                }
                              />
                              <span className="font-mono">
                                {dimension.name}
                              </span>
                              <strong>
                                {dimension.compatible
                                  ? checked
                                    ? "Relative"
                                    : "Absolute"
                                  : "사용 불가"}
                              </strong>
                              {dimension.reason && (
                                <small>{dimension.reason}</small>
                              )}
                            </label>
                          );
                        })}
                      </div>
                    )}

                    <label className="curation-relative-chunk">
                      <span>Action chunk 길이</span>
                      <input
                        type="number"
                        min={1}
                        max={1024}
                        step={1}
                        value={relativeActionChunkSize}
                        onChange={(event) =>
                          setRelativeActionChunkSize(event.target.valueAsNumber)
                        }
                      />
                      <small>
                        기준 state[t]에서 앞으로 변환할 action 수 · 기본 50
                      </small>
                    </label>
                    {relativeMetadata && !relativeMetadataError && (
                      <RelativeScratchEstimate
                        datasetId={datasetId}
                        actionWidth={relativeMetadata.dimensions.length}
                        chunkSize={relativeActionChunkSize}
                        episodes={selectedEpisodes}
                        trimmed={trimConfig.enabled}
                        split={operation === "train_eval_split"}
                      />
                    )}
                    {relativeSelectionInvalid && !relativeMetadataLoading && (
                      <p className="curation-relative-status is-error">
                        Recipe 저장 전 호환 가능한 Relative 차원을 하나 이상
                        선택하고 chunk 길이를 1–1024 정수로 입력하세요.
                      </p>
                    )}
                  </div>
                </details>
              </>
            )}
          </div>

          <div className="curation-section-title">
            <h2>Recipe 이름</h2>
          </div>
          <div className="curation-save-row">
            <label>
              <span className="sr-only">Recipe 이름</span>
              <input
                className="workbench-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="예: 컵 집기 학습·평가용"
                maxLength={100}
                autoComplete="off"
              />
            </label>
            <button
              type="submit"
              className="workbench-button workbench-button--primary"
              disabled={
                saving ||
                loading ||
                !name.trim() ||
                relativeSelectionInvalid ||
                stationaryTrimUnsupported ||
                stationaryEpsilonInvalid ||
                Boolean(explicitError)
              }
            >
              <LuSave aria-hidden />{" "}
              {saving
                ? "저장 중…"
                : editingRecipe
                  ? "변경 저장"
                  : "Recipe 저장"}
            </button>
            <button
              type="button"
              className="workbench-button"
              onClick={() =>
                clearForm(
                  "입력한 설정을 모두 지우고 기본값으로 돌립니다. 계속할까요?",
                )
              }
              disabled={
                saving ||
                (!editingRecipe &&
                  sameCurationForm(form, DEFAULT_CURATION_FORM))
              }
              title="폼을 기본값으로 되돌립니다. 저장된 Recipe는 바뀌지 않습니다."
            >
              <LuEraser aria-hidden /> 입력 초기화
            </button>
          </div>
          {saveError && (
            <div ref={saveErrorRef} className="curation-error" role="alert">
              <span>{saveError}</span>
            </div>
          )}
        </form>

        <aside className="curation-recipes">
          <div className="curation-recipes__heading">
            <h2>저장된 Recipe</h2>
            <span>{recipes.length}</span>
          </div>
          {loading ? (
            <div className="curation-recipe-placeholder">불러오는 중…</div>
          ) : recipes.length === 0 ? (
            <div className="curation-recipe-placeholder">
              <LuArchive aria-hidden />
              <p>아직 저장된 Recipe가 없습니다.</p>
            </div>
          ) : (
            <div className="curation-recipe-list">
              {recipes.map((recipe) => (
                <article key={recipe.id}>
                  <div>
                    <span>
                      {modeLabel(effectiveCurationSelectionMode(recipe))}
                    </span>
                    <time dateTime={recipe.updated_at}>
                      {formatDate(recipe.updated_at)}
                    </time>
                  </div>
                  <h3>{recipe.name}</h3>
                  {recipe.operation === "train_eval_split" &&
                    recipe.split_config.method === "flagged" && (
                      <p>기존 Flag 기반 Recipe · 검토 Flag를 Eval로 사용</p>
                    )}
                  <p>
                    {recipe.operation === "train_eval_split"
                      ? splitRecipeSummary(
                          recipe,
                          dataset?.total_episodes,
                          flags,
                        )
                      : `현재 기준 ${
                          selectionCount(
                            effectiveCurationSelectionMode(recipe),
                            dataset?.total_episodes,
                            flags?.episode_indices.length,
                          ) ?? "—"
                        }개 선택`}
                  </p>
                  <div className="curation-recipe-tags">
                    <span>
                      {recipe.operation === "train_eval_split" ? (
                        <LuSplit aria-hidden />
                      ) : (
                        <LuLayers3 aria-hidden />
                      )}
                      {curationOperationLabel(recipe.operation)}
                    </span>
                    {recipe.trim_config.enabled && (
                      <span>
                        <LuScissors aria-hidden /> Trim ·{" "}
                        {trimMethodLabel(recipe.trim_config.method)}
                        {" · 분포 통계 "}
                        {recipe.relative_action.enabled ||
                        (recipe.trim_config.recompute_statistics ?? true)
                          ? "재계산"
                          : "생략"}
                      </span>
                    )}
                    {recipe.include_annotations && (
                      <span>
                        <LuMessageSquareText aria-hidden /> Annotation
                      </span>
                    )}
                    {recipe.relative_action.enabled && (
                      <>
                        <span>
                          <LuMove3D aria-hidden /> Relative:{" "}
                          {recipe.relative_action.dimensions.join(", ")}
                        </span>
                        <span>
                          chunk {recipe.relative_action.chunk_size ?? 50} ·
                          action[t+k] − state[t]
                        </span>
                      </>
                    )}
                  </div>
                  <label className="curation-output-name">
                    <span>출력 이름</span>
                    <input
                      value={outputNames[recipe.id] ?? dataset?.name ?? ""}
                      onChange={(event) =>
                        setOutputNames((current) => ({
                          ...current,
                          [recipe.id]: event.target.value,
                        }))
                      }
                      maxLength={96}
                    />
                  </label>
                  <CurationRunSummary
                    recipe={recipe}
                    dataset={dataset}
                    flags={flags}
                    outputName={outputNames[recipe.id] ?? dataset?.name ?? ""}
                    pastRuns={pastRuns}
                  />
                  {recipeRunIssue(recipe) && (
                    <p
                      className="curation-relative-status is-error"
                      role="note"
                    >
                      {recipeRunIssue(recipe)}
                    </p>
                  )}
                  <button
                    type="button"
                    className="curation-run-button"
                    onClick={() => void executeRecipe(recipe)}
                    disabled={
                      runningIds.has(recipe.id) ||
                      Boolean(recipeRunIssue(recipe)) ||
                      !curationOutputName(
                        outputNames[recipe.id] ?? dataset?.name ?? "",
                      ) ||
                      (recipe.trim_config.enabled &&
                        recipe.trim_config.method === "stationary" &&
                        !supportsStationaryTrim(dataset?.codebase_version))
                    }
                  >
                    <LuWandSparkles aria-hidden />
                    {runningIds.has(recipe.id)
                      ? "시작 중…"
                      : "새 데이터셋 만들기"}
                  </button>
                  {cardNotes[recipe.id] && (
                    <div
                      ref={(element) => {
                        if (element)
                          noteElements.current.set(recipe.id, element);
                        else noteElements.current.delete(recipe.id);
                      }}
                      className={
                        cardNotes[recipe.id].tone === "ok"
                          ? "curation-notice"
                          : "curation-error"
                      }
                      role={
                        cardNotes[recipe.id].tone === "ok" ? "status" : "alert"
                      }
                    >
                      <span>{cardNotes[recipe.id].text}</span>
                      {cardNotes[recipe.id].reload && (
                        <button type="button" onClick={() => void load()}>
                          다시 불러오기
                        </button>
                      )}
                    </div>
                  )}
                  {recipe.trim_config.enabled &&
                    recipe.trim_config.method === "stationary" &&
                    !supportsStationaryTrim(dataset?.codebase_version) && (
                      <p className="curation-trim-status is-error" role="note">
                        State 정지 판정 Trim Recipe는 v3.0 데이터셋에서만 실행할
                        수 있습니다.
                      </p>
                    )}
                  <div className="curation-recipe-actions">
                    <button
                      type="button"
                      onClick={() => loadRecipe(recipe, "edit")}
                      aria-pressed={editingRecipe?.id === recipe.id}
                      title="이 Recipe의 설정을 왼쪽 폼에 불러와 고친 뒤 같은 Recipe로 저장합니다."
                    >
                      <LuPencil aria-hidden />
                      {editingRecipe?.id === recipe.id
                        ? "수정 중"
                        : "불러와서 수정"}
                    </button>
                    <button
                      type="button"
                      onClick={() => loadRecipe(recipe, "copy")}
                      title="이 Recipe의 설정을 새 Recipe로 저장할 수 있게 폼에 불러옵니다."
                    >
                      <LuCopy aria-hidden /> 복제
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteRecipe(recipe)}
                      disabled={deletingId === recipe.id}
                      title="목록에서 숨기며 서버에는 남깁니다. ‘숨긴 Recipe’에서 되살릴 수 있습니다."
                    >
                      <LuTrash2 aria-hidden />
                      {deletingId === recipe.id ? "삭제 중…" : "삭제"}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
          {hiddenRecipes.length > 0 && (
            <details className="curation-recipe-archive">
              <summary>숨긴 Recipe {hiddenRecipes.length}개</summary>
              <ul>
                {hiddenRecipes.map((recipe) => (
                  <li key={recipe.id}>
                    <span>{recipe.name}</span>
                    <time dateTime={recipe.archived_at ?? recipe.updated_at}>
                      {formatDate(recipe.archived_at ?? recipe.updated_at)}
                    </time>
                    <button
                      type="button"
                      onClick={() => void restoreRecipe(recipe)}
                      disabled={restoringId === recipe.id}
                    >
                      <LuArchiveRestore aria-hidden />
                      {restoringId === recipe.id ? "되살리는 중…" : "되살리기"}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {earlierRecipes.length > 0 && (
            <details className="curation-recipe-archive">
              <summary>이전 리비전 Recipe {earlierRecipes.length}개</summary>
              <p>
                원본이 바뀌기 전에 저장한 Recipe입니다. 고치거나 실행할 수 없고,
                불러와서 현재 리비전의 새 Recipe로 저장할 수 있습니다. Eval
                번호와 수동 범위는 새 원본에 맞는지 다시 확인하세요.
              </p>
              <ul>
                {earlierRecipes.map((recipe) => (
                  <li key={recipe.id}>
                    <span>{recipe.name}</span>
                    <span className="font-mono">
                      {recipe.dataset_fingerprint.slice(0, 10)}
                    </span>
                    <button
                      type="button"
                      onClick={() => loadRecipe(recipe, "new")}
                    >
                      <LuHistory aria-hidden /> 불러오기
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </aside>
      </div>
    </div>
  );
}

function selectionCount(
  mode: CurationSelectionMode,
  total: number | null | undefined,
  flagged: number | undefined,
) {
  return curationSelectionCount(mode, total, flagged);
}

function roundedEvalCount(total: number, evalPercent: number) {
  return Math.floor((total * evalPercent) / 100 + 0.5);
}

function splitRecipeSummary(
  recipe: CurationRecipe,
  total: number | null | undefined,
  flags: EpisodeFlags | null,
) {
  const flagged = flags?.episode_indices.length;
  if (
    recipe.split_config.method === "explicit" &&
    validateExplicitEval(
      recipe.split_config.eval_episode_indices ?? [],
      total,
      effectiveCurationSelectionMode(recipe),
      flags?.episode_indices,
    )
  )
    return "Eval 분할 전 선택 범위를 다시 확인하세요.";
  const universe =
    recipe.split_config.method === "flagged"
      ? total
      : selectionCount(recipe.selection_mode, total, flagged);
  if (universe === null || universe === undefined) return "분할 수 계산 중";
  const evaluation =
    recipe.split_config.method === "flagged"
      ? (flagged ?? 0)
      : recipe.split_config.method === "explicit"
        ? (recipe.split_config.eval_episode_indices?.length ?? 0)
        : roundedEvalCount(universe, recipe.split_config.eval_percent);
  const method =
    recipe.split_config.method === "flagged"
      ? "기존 Flag 기준"
      : recipe.split_config.method === "explicit"
        ? "Eval 직접 지정"
        : `랜덤 ${recipe.split_config.eval_percent}% · seed ${recipe.split_config.seed}`;
  return `${method} · Train ${universe - evaluation} / Eval ${evaluation}`;
}

function modeLabel(mode: CurationSelectionMode) {
  return MODES.find((item) => item.value === mode)?.label ?? mode;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}
