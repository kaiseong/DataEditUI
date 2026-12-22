"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuCheck,
  LuCircleAlert,
  LuCircleDot,
  LuGitBranch,
  LuMerge,
  LuX,
} from "react-icons/lu";
import { Hint } from "@/components/workbench/hint";
import { useProfile } from "@/components/workbench/profile-context";
import { MergeJobProgress } from "@/components/workbench/merge-job-progress";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import {
  listDatasets,
  listMergeJobs,
  isActiveJob,
  mergeDatasets,
  previewMerge,
  type DatasetSummary,
  type Job,
} from "@/lib/workbench-api";
import {
  MAX_MERGE_SOURCES,
  compatibleWithFirst,
  mergeBlocked,
  mergeChecks,
  mergeEditNotes,
  mergeFormFields,
  mergePreviewKeys,
  mergePreviewState,
  mergeStartBlocker,
  moveItem,
  robotTypeFollowsSources,
  robotTypeNote,
  sharedRobotType,
  sourceRobotTypes,
  type LoadedMergePreview,
  type MergeFormFields,
} from "@/lib/merge-checks";
import { OUTPUT_NAME_RULE, outputNameProblem } from "@/lib/name-rules";
import { pollDelay, usePolling } from "@/lib/use-polling";

const MERGE_ACTIVE_POLL_MS = 2000;
const MERGE_IDLE_POLL_MS = 10_000;

export default function MergePage() {
  const { datasetId } = useDatasetContext();
  const { currentProfile, openProfileDialog } = useProfile();
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const seedDataset = useRef("");
  useEffect(() => {
    if (datasetId && seedDataset.current !== datasetId) {
      seedDataset.current = datasetId;
      setSelected((current) =>
        current.includes(datasetId) ? current : [datasetId, ...current],
      );
    }
  }, [datasetId]);
  const [outputName, setOutputName] = useState("");
  const [robotType, setRobotType] = useState("");
  // Empty or the sources' common value: the field follows the selected
  // sources. A different typed value stays.
  const robotTypeFollows = useRef(true);
  // Off by default: flagged episodes stay in unless asked.
  const [excludeFlagged, setExcludeFlagged] = useState(false);
  // "/merge?source=…&output_name=…" (a merge's 다시 열기 in the job record)
  // fills the form once per filled-in set: another dataset chosen in the rail
  // (?dataset=) keeps what was typed since. Nothing is sent before the screen
  // shows the Task edits and Flags it would apply. Declared before the
  // robot_type effect below, so a filled value is not cleared.
  const search = useSearchParams();
  const addressFields = mergeFormFields(search);
  const filledKey = addressFields ? JSON.stringify(addressFields) : "";
  const filledFrom = useRef("");
  useEffect(() => {
    if (!filledKey || filledFrom.current === filledKey) return;
    filledFrom.current = filledKey;
    const fields = JSON.parse(filledKey) as MergeFormFields;
    setSelected(fields.sources);
    setOutputName(fields.outputName);
    robotTypeFollows.current = !fields.robotType;
    setRobotType(fields.robotType);
    setExcludeFlagged(fields.excludeFlagged);
  }, [filledKey]);
  const [preview, setPreview] = useState<LoadedMergePreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [onlyCompatible, setOnlyCompatible] = useState(true);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 25;
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [pollError, setPollError] = useState(false);
  const [loadedProfileId, setLoadedProfileId] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const submittingRef = useRef(false);
  // The answer to 합치기 시작 is brought into view under the button.
  const messageRef = useRef<HTMLParagraphElement>(null);
  const [answered, setAnswered] = useState(0);
  useEffect(() => {
    if (answered) messageRef.current?.scrollIntoView({ block: "nearest" });
  }, [answered]);
  const pendingIntent = useRef<{ signature: string; key: string } | null>(null);
  const profileId = currentProfile?.id;
  const latestProfileId = useRef(profileId);
  useEffect(() => {
    latestProfileId.current = profileId;
    setMessage(null);
  }, [profileId]);
  const visibleJobs = jobs.filter(
    (job) => job.profile_id === profileId && job.kind === "datasets.merge",
  );
  const hasActiveOutput = visibleJobs.some(
    (job) =>
      isActiveJob(job.status) && job.payload.output_name === outputName.trim(),
  );

  useEffect(() => {
    let active = true;
    void listDatasets()
      .then(
        (items) =>
          active &&
          setDatasets(
            items.filter(
              (item) => item.available && item.readiness === "ready",
            ),
          ),
      )
      .catch(
        () => active && setMessage("데이터셋 목록을 불러오지 못했습니다."),
      );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => setPollError(false), [profileId]);

  // Every 2 s while a merge runs, every 10 s otherwise; never while hidden.
  usePolling(
    async (signal) => {
      try {
        const loaded = await listMergeJobs(profileId!, signal);
        if (signal.aborted) return null;
        setJobs(loaded);
        setLoadedProfileId(profileId!);
        setPollError(false);
        return pollDelay(
          loaded.some((job) => isActiveJob(job.status)),
          MERGE_ACTIVE_POLL_MS,
          MERGE_IDLE_POLL_MS,
        );
      } catch {
        if (signal.aborted) return null;
        setPollError(true);
        return MERGE_ACTIVE_POLL_MS;
      }
    },
    `${profileId}:${refresh}`,
    Boolean(profileId),
  );

  // selection order is merge order
  const selectedDatasets = useMemo(
    () =>
      selected
        .map((id) => datasets.find((item) => item.id === id))
        .filter((item): item is DatasetSummary => Boolean(item)),
    [datasets, selected],
  );
  // What is shown is what is sent: an id that is not a ready dataset (a stale
  // ?dataset= link) never reaches the request or shifts the order buttons.
  const mergeIds = selectedDatasets.map((item) => item.id);
  const droppedCount =
    datasets.length > 0 ? selected.length - mergeIds.length : 0;
  const checks = useMemo(
    () => mergeChecks(selectedDatasets),
    [selectedDatasets],
  );
  const compatible = !checks.some((check) => check.status === "block");
  // What the server will apply and refuse, for exactly this request.
  const previewKeys = mergePreviewKeys(profileId ?? "", mergeIds, outputName);
  const previewKey = previewKeys.key;
  useEffect(() => {
    const [owner, ids, name] = JSON.parse(previewKey) as [
      string,
      string[],
      string,
    ];
    setPreviewFailed(false);
    // Over the limit the server refuses the preview too: the count check
    // alone says why.
    if (!owner || ids.length < 2 || ids.length > MAX_MERGE_SOURCES) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      previewMerge(owner, ids, name, controller.signal)
        .then((value) =>
          setPreview({
            ...mergePreviewKeys(owner, ids, name),
            value,
          }),
        )
        .catch(() => {
          if (!controller.signal.aborted) setPreviewFailed(true);
        });
    }, 400);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [previewKey, previewAttempt]);
  // Overrides and Flags stay on screen while only the output name changes.
  const { problems, edits, flagged, excluding } = mergePreviewState(
    preview,
    previewKeys,
    excludeFlagged,
  );
  // Nothing is sent before this selection's overrides and Flags are shown.
  const overLimit = mergeIds.length > MAX_MERGE_SOURCES;
  const editsPending =
    Boolean(profileId) && mergeIds.length >= 2 && !overLimit && !edits;
  const overridesApplied = edits?.task_overrides_applied !== false;
  const editNotes = edits
    ? mergeEditNotes(
        edits.sources,
        new Map(selectedDatasets.map((item) => [item.id, item.name])),
      )
    : [];
  const sharedRobot = sharedRobotType(selectedDatasets);
  useEffect(() => {
    if (robotTypeFollows.current) setRobotType(sharedRobot ?? "");
  }, [sharedRobot]);
  const robotNote = robotTypeNote(robotType, edits?.robot_type ?? sharedRobot);
  const robotChoices = sourceRobotTypes(selectedDatasets);
  const outputProblem = outputNameProblem(outputName);
  const startBlocker = mergeStartBlocker({
    checks,
    editsPending,
    previewFailed,
    serverProblems: problems,
    outputProblem,
    robotType,
    activeOutput: hasActiveOutput,
  });
  const sourceEpisodes = selectedDatasets.reduce(
    (sum, item) => sum + (item.total_episodes ?? 0),
    0,
  );
  const needle = query.trim().toLowerCase();
  // A new search or filter starts from the first page. Ticking a row does
  // not: the row being ticked must stay under the pointer.
  useEffect(() => setPage(0), [needle, onlyCompatible]);
  const pickable = datasets.filter(
    (item) =>
      (!needle ||
        `${item.name} ${item.robot_type ?? ""}`
          .toLowerCase()
          .includes(needle)) &&
      (!onlyCompatible ||
        selected.includes(item.id) ||
        compatibleWithFirst(item, selectedDatasets[0])),
  );
  // The first tick can narrow the list; never show a page past its end.
  const shownPage = Math.min(
    page,
    Math.max(0, Math.ceil(pickable.length / PAGE_SIZE) - 1),
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submittingRef.current || startBlocker) return;
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setMessage(null);
    try {
      const signature = JSON.stringify([
        currentProfile.id,
        mergeIds,
        outputName.trim(),
        robotType.trim(),
        excluding,
      ]);
      if (pendingIntent.current?.signature !== signature) {
        pendingIntent.current = { signature, key: crypto.randomUUID() };
      }
      const job = await mergeDatasets(
        currentProfile.id,
        mergeIds,
        outputName.trim(),
        robotType.trim(),
        pendingIntent.current.key,
        excluding,
      );
      pendingIntent.current = null;
      if (latestProfileId.current !== currentProfile.id) return;
      setJobs((current) => [
        job,
        ...current.filter((item) => item.id !== job.id),
      ]);
      setRefresh((value) => value + 1);
      setMessage(
        `합치기 요청이 접수됐습니다. 아래에서 진행 상태를 확인하세요. (${job.id.slice(0, 8)})`,
      );
    } catch (error) {
      if (latestProfileId.current !== currentProfile.id) return;
      setMessage(
        error instanceof Error
          ? error.message
          : "합치기를 시작하지 못했습니다.",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      setAnswered((value) => value + 1);
    }
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand line="데이터셋을 순서대로 이어 새 데이터셋을 만듭니다." />
      <form className="merge-layout" onSubmit={submit}>
        <section className="merge-picker" aria-label="원본 선택">
          <div className="merge-picker__toolbar">
            <input
              type="search"
              className="workbench-input"
              placeholder="데이터셋·로봇 검색"
              aria-label="데이터셋 검색"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <label className="workbench-checkbox">
              <input
                type="checkbox"
                checked={onlyCompatible}
                onChange={(event) => setOnlyCompatible(event.target.checked)}
              />{" "}
              선택한 것과 같은 버전·FPS만
            </label>
            <span className="merge-picker__count">
              {pickable.length} / {datasets.length}개
            </span>
          </div>
          <div className="merge-rows" role="group" aria-label="데이터셋 목록">
            <div className="merge-row merge-row--head" aria-hidden>
              <span />
              <span>데이터셋</span>
              <span>종류</span>
              <span>버전 · FPS</span>
              <span className="merge-row__num">에피소드</span>
            </div>
            {pickable
              .slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE)
              .map((dataset) => (
                <label key={dataset.id} className="merge-row">
                  <input
                    type="checkbox"
                    checked={selected.includes(dataset.id)}
                    onChange={(event) =>
                      setSelected((current) =>
                        event.target.checked
                          ? [...current, dataset.id]
                          : current.filter((id) => id !== dataset.id),
                      )
                    }
                  />
                  <strong title={dataset.relative_path}>{dataset.name}</strong>
                  <span
                    className={`source-badge source-badge--${dataset.storage_area}`}
                  >
                    {dataset.storage_area === "raw" ? (
                      <LuCircleDot aria-hidden />
                    ) : (
                      <LuGitBranch aria-hidden />
                    )}
                    {dataset.storage_area === "raw" ? "원본" : "작업본"}
                  </span>
                  <span>
                    {dataset.codebase_version ?? "—"} · {dataset.fps ?? "—"} FPS
                  </span>
                  <span className="merge-row__num">
                    {(dataset.total_episodes ?? 0).toLocaleString("ko-KR")}
                  </span>
                </label>
              ))}
            {pickable.length === 0 && (
              <p className="merge-rows__empty">
                {datasets.length === 0
                  ? "열람 가능한 데이터셋을 불러오는 중이거나 없습니다."
                  : "조건에 맞는 데이터셋이 없습니다. 검색어나 호환 필터를 바꿔 보세요."}
              </p>
            )}
            {pickable.length > PAGE_SIZE && (
              <footer className="dataset-list__footer">
                <span>
                  {shownPage * PAGE_SIZE + 1}–
                  {Math.min((shownPage + 1) * PAGE_SIZE, pickable.length)} /{" "}
                  {pickable.length}
                </span>
                <div>
                  <button
                    type="button"
                    className="workbench-button"
                    disabled={shownPage === 0}
                    onClick={() => setPage(shownPage - 1)}
                    aria-label="이전 페이지"
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className="workbench-button"
                    disabled={(shownPage + 1) * PAGE_SIZE >= pickable.length}
                    onClick={() => setPage(shownPage + 1)}
                    aria-label="다음 페이지"
                  >
                    ›
                  </button>
                </div>
              </footer>
            )}
          </div>
        </section>

        <aside className="merge-card" aria-label="합치기 설정">
          <div className="merge-card__title">
            <strong>선택 순서 · {selectedDatasets.length}개</strong>
            <span>위아래 버튼으로 순서를 바꿉니다</span>
          </div>
          {selectedDatasets.length === 0 ? (
            <p className="merge-rows__empty">왼쪽에서 두 개 이상 고르세요.</p>
          ) : (
            <ol className="merge-order">
              {selectedDatasets.map((dataset, index) => (
                <li key={dataset.id}>
                  <span className="merge-order__index">{index + 1}</span>
                  <span className="merge-order__name" title={dataset.name}>
                    {dataset.name}
                  </span>
                  <span className="merge-order__meta">
                    {(dataset.total_episodes ?? 0).toLocaleString("ko-KR")} EP
                  </span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`${dataset.name} 위로`}
                    disabled={index === 0}
                    onClick={() =>
                      setSelected(moveItem(mergeIds, index, index - 1))
                    }
                  >
                    <LuArrowUp aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`${dataset.name} 아래로`}
                    disabled={index === selectedDatasets.length - 1}
                    onClick={() =>
                      setSelected(moveItem(mergeIds, index, index + 1))
                    }
                  >
                    <LuArrowDown aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`${dataset.name} 빼기`}
                    onClick={() =>
                      setSelected((current) =>
                        current.filter((id) => id !== dataset.id),
                      )
                    }
                  >
                    <LuX aria-hidden />
                  </button>
                </li>
              ))}
            </ol>
          )}
          {droppedCount > 0 && (
            <small
              className="merge-checks__note merge-checks__note--warn"
              role="note"
            >
              <LuCircleAlert aria-hidden />
              <span>
                링크로 넘어온 데이터셋 {droppedCount}개는 사용 준비가 되지 않아
                (확인 중·파일 없음) 목록에서 뺐습니다.
              </span>
            </small>
          )}

          <div className="merge-checks" aria-label="호환 검사">
            <strong>
              호환 검사{" "}
              <Hint label="호환 검사 시점">
                버전·FPS·feature 이름·자료형·영상 정보·출력 이름은 요청 전에
                서버가 확인하고, feature 순서와 timestamp 자료형은 합치기 작업이
                시작할 때 확인합니다.
              </Hint>
            </strong>
            {checks.map((check) => (
              <div
                key={check.key}
                className="merge-check"
                data-status={check.status}
              >
                {check.status === "ok" ? (
                  <LuCheck aria-label="통과" />
                ) : (
                  <LuCircleAlert
                    aria-label={check.status === "block" ? "불가" : "주의"}
                  />
                )}
                <span>{check.label}</span>
                <small>{check.detail}</small>
              </div>
            ))}
            {problems.map((problem) => (
              <div key={problem} className="merge-check" data-status="block">
                <LuCircleAlert aria-label="불가" />
                <span>서버 확인</span>
                <small>{problem}</small>
              </div>
            ))}
          </div>

          <div className="merge-checks" aria-label="Task 수정과 Flag">
            <strong>Task 수정 · Flag</strong>
            {!edits ? (
              <small className="merge-checks__note" role="status">
                {mergeIds.length < 2
                  ? "원본을 2개 이상 고르면 원본별 Task 수정과 Flag를 보여 줍니다."
                  : overLimit
                    ? `원본을 ${MAX_MERGE_SOURCES}개 이하로 줄이면 원본별 Task 수정과 Flag를 보여 줍니다.`
                    : !profileId
                      ? "사용자를 고르면 그 사용자의 Task 수정과 Flag를 보여 줍니다."
                      : previewFailed
                        ? "원본별 Task 수정과 Flag를 확인하지 못했습니다. 확인되어야 합치기를 시작할 수 있습니다."
                        : "원본별 Task 수정과 Flag를 확인하는 중… 확인되면 합치기를 시작할 수 있습니다."}
              </small>
            ) : editNotes.length === 0 ? (
              <small className="merge-checks__note">
                이 사용자가 고친 Task 문장이나 Flag가 없습니다. 원본 그대로
                합칩니다.
              </small>
            ) : (
              editNotes.map((note) => (
                <div
                  key={note.datasetId}
                  className="merge-check merge-check--source"
                  data-status={note.flags && !excluding ? "warn" : "ok"}
                >
                  {note.flags && !excluding ? (
                    <LuCircleAlert aria-label="Flag 포함" />
                  ) : (
                    <LuCheck aria-label="반영" />
                  )}
                  <span title={note.name}>{note.name}</span>
                  <small>
                    {[
                      note.overrides &&
                        `${note.overrides} → ${overridesApplied ? "결과에 반영" : "반영하지 않음(서버 설정)"}`,
                      note.flags &&
                        `${note.flags} → ${excluding ? "빼고 합침" : "그대로 포함"}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                </div>
              ))
            )}
            {!edits && previewFailed && profileId && mergeIds.length >= 2 && (
              <button
                type="button"
                className="workbench-button"
                onClick={() => setPreviewAttempt((value) => value + 1)}
              >
                다시 확인
              </button>
            )}
            {flagged > 0 && (
              <label className="workbench-checkbox">
                <input
                  type="checkbox"
                  checked={excludeFlagged}
                  onChange={(event) => setExcludeFlagged(event.target.checked)}
                />{" "}
                Flag된 에피소드 {flagged.toLocaleString("ko-KR")}개 빼고 합치기
              </label>
            )}
            <small className="merge-checks__note">
              {overridesApplied
                ? "고친 Task 문장은 결과에 반영합니다."
                : "이 서버는 고친 Task 문장을 결과에 반영하지 않습니다(관리자 설정)."}
            </small>
          </div>

          <label className="merge-field">
            <span>새 데이터셋 이름</span>
            <input
              className="workbench-input"
              value={outputName}
              onChange={(event) => setOutputName(event.target.value)}
              required
              aria-invalid={Boolean(outputName && outputProblem)}
              aria-describedby="merge-output-rule"
            />
            <small
              id="merge-output-rule"
              className="field-rule"
              data-problem={outputName && outputProblem ? "true" : undefined}
            >
              {(outputName && outputProblem) || OUTPUT_NAME_RULE}
            </small>
          </label>
          <label className="merge-field">
            <span>로봇 종류 (robot_type)</span>
            <input
              className="workbench-input"
              value={robotType}
              list="merge-robot-types"
              onChange={(event) => {
                robotTypeFollows.current = robotTypeFollowsSources(
                  event.target.value,
                  sharedRobot,
                );
                setRobotType(event.target.value);
              }}
              placeholder={
                robotChoices.length > 1 ? "원본 값 중 하나를 고르세요" : "rby1"
              }
              required
            />
            {/* The sources' own values; they differ when there are several. */}
            <datalist id="merge-robot-types">
              {robotChoices.map((value) => (
                <option key={value} value={value} />
              ))}
            </datalist>
            {robotChoices.length > 1 && !robotType.trim() && (
              <small className="merge-checks__note" role="note">
                원본의 로봇 종류가 서로 다릅니다({robotChoices.join(", ")}).
                결과에 쓸 값을 고르거나 입력하세요.
              </small>
            )}
            {robotNote && (
              <small className="merge-checks__note" role="note">
                {robotNote}
              </small>
            )}
          </label>
          <div className="merge-summary">
            <span>결과</span>
            <strong>
              {(sourceEpisodes - (excluding ? flagged : 0)).toLocaleString(
                "ko-KR",
              )}{" "}
              에피소드 ·{" "}
              {excluding
                ? "프레임 수는 작업 후 확정"
                : `${selectedDatasets
                    .reduce((sum, item) => sum + (item.total_frames ?? 0), 0)
                    .toLocaleString("ko-KR")} 프레임`}
            </strong>
          </div>
          <div className="merge-save">
            <button
              className="workbench-button workbench-button--primary"
              disabled={
                submitting ||
                hasActiveOutput ||
                editsPending ||
                mergeBlocked(checks) ||
                !compatible ||
                problems.length > 0 ||
                Boolean(outputProblem) ||
                !robotType.trim()
              }
            >
              <LuMerge aria-hidden />{" "}
              {submitting
                ? "시작 중…"
                : hasActiveOutput
                  ? "같은 출력 이름의 합치기 진행 중"
                  : editsPending
                    ? previewFailed
                      ? "Task 수정·Flag를 다시 확인하세요"
                      : "Task 수정·Flag 확인 중"
                    : "합치기 시작"}
            </button>
            {startBlocker && !submitting && (
              <small className="merge-checks__note" role="status">
                {startBlocker}
              </small>
            )}
            {message && (
              <p
                ref={messageRef}
                className="workbench-live-message"
                aria-live="polite"
              >
                {message}
              </p>
            )}
          </div>
        </aside>
      </form>
      <section className="merge-job-list" aria-label="합치기 진행 상황">
        <div className="merge-card__title">
          <h2>합치기 진행 상황</h2>
          <span>
            진행 중인 작업은 펼쳐져 있고, 끝난 작업은 최근 5건만 접혀 있습니다 ·{" "}
            <Link href="/jobs" className="underline">
              작업 기록에서 모두 보기
            </Link>
          </span>
        </div>
        {!profileId && (
          <p>사용자를 선택하면 해당 사용자의 작업이 표시됩니다.</p>
        )}
        {pollError && (
          <p role="alert">
            {loadedProfileId === profileId
              ? "작업 상태 연결이 지연되고 있습니다. 마지막 확인 상태를 유지하며 다시 시도합니다."
              : "작업 목록을 불러오지 못했습니다. 자동으로 다시 시도합니다."}
          </p>
        )}
        {profileId && !pollError && visibleJobs.length === 0 && (
          <p>
            {loadedProfileId === profileId
              ? "아직 표시할 합치기 작업이 없습니다."
              : "합치기 작업을 불러오는 중입니다."}
          </p>
        )}
        {visibleJobs
          .filter((job) => isActiveJob(job.status))
          .map((job) => (
            <div key={job.id} className="merge-job-active">
              <MergeJobProgress
                job={job}
                datasets={datasets}
                currentProfileId={profileId}
                onJobUpdate={(updated) =>
                  setJobs((current) =>
                    current.map((item) =>
                      item.id === updated.id ? updated : item,
                    ),
                  )
                }
                stale={pollError}
              />
            </div>
          ))}
        {visibleJobs
          .filter((job) => !isActiveJob(job.status))
          .slice(0, 5)
          .map((job) => (
            <details key={job.id} className="merge-job-folded">
              <summary>
                <strong>
                  {String(job.payload.output_name ?? job.id.slice(0, 8))}
                </strong>
                <span data-status={job.status}>
                  {job.status === "succeeded"
                    ? "완료"
                    : job.status === "cancelled"
                      ? "취소됨"
                      : "실패"}
                </span>
                <time dateTime={job.created_at}>
                  {new Date(job.created_at).toLocaleString("ko-KR", {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </summary>
              <MergeJobProgress
                job={job}
                datasets={datasets}
                currentProfileId={profileId}
                stale={pollError}
              />
            </details>
          ))}
      </section>
    </div>
  );
}
