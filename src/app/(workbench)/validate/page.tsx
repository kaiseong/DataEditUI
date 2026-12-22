"use client";

import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { LuRefreshCw, LuShieldCheck } from "react-icons/lu";
import { useProfile } from "@/components/workbench/profile-context";
import { ValidationRunCard } from "@/components/workbench/validation-run-card";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import { bandDatasetLine } from "@/lib/workbench-navigation";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import { DatasetPicker } from "@/components/workbench/dataset-picker";
import {
  convertDatasetToV21,
  deleteDatasetValidation,
  isActiveJob,
  listDatasetValidations,
  validateDataset,
  type ValidationMode,
  type ValidationRun,
} from "@/lib/workbench-api";
import { pollDelay, usePolling } from "@/lib/use-polling";
import { RequestIntents } from "@/lib/delivery-jobs";
import {
  OUTPUT_NAME_RULE,
  outputNameProblem,
  suggestedOutputName,
} from "@/lib/name-rules";

/** A running check is followed closely; finished history rarely changes. */
const ACTIVE_POLL_MS = 2500;
const IDLE_POLL_MS = 30_000;
const ERROR_POLL_MS = 5000;

export default function ValidatePage() {
  return (
    <Suspense
      fallback={
        <div className="workbench-page">
          <WorkbenchBand />
          검증 기록을 준비하는 중…
        </div>
      }
    >
      <ValidateContent />
    </Suspense>
  );
}

function ValidateContent() {
  const searchParams = useSearchParams();
  const requestedJob = searchParams.get("job") ?? "";
  const focusedJob = useRef("");
  const { currentProfile, openProfileDialog } = useProfile();
  const {
    datasetId,
    dataset: selected,
    loading: datasetLoading,
    error: datasetError,
  } = useDatasetContext();
  const [mode, setMode] = useState<ValidationMode>("quick");
  const [runs, setRuns] = useState<ValidationRun[]>([]);
  const [outputName, setOutputName] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [pollError, setPollError] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState("");
  const deletedIds = useRef(new Set<string>());
  // One key per conversion or check request until the server accepts it.
  const [intents] = useState(() => new RequestIntents());
  const visibleRuns = runs.filter((run) => run.dataset_id === datasetId);

  useEffect(() => {
    setMessage(null);
  }, [datasetId]);
  // The v2.1 name starts from the dataset's own, in letters the server takes.
  const selectedName = selected?.id === datasetId ? selected.name : undefined;
  useEffect(() => {
    setOutputName(
      selectedName ? suggestedOutputName(selectedName, "-v21") : "",
    );
  }, [datasetId, selectedName]);
  const outputProblem = outputNameProblem(outputName);

  useEffect(() => {
    if (
      !requestedJob ||
      focusedJob.current === requestedJob ||
      !runs.some((run) => run.job_id === requestedJob)
    )
      return;
    const element = document.getElementById(`validation-${requestedJob}`);
    if (element) {
      element.scrollIntoView({ block: "center" });
      focusedJob.current = requestedJob;
    }
  }, [requestedJob, runs]);

  useEffect(() => setPollError(false), [datasetId]);

  // Summary list (no duplicate raw result, first issues only); a card loads
  // the full issue list when it is opened.
  usePolling(
    async (signal) => {
      try {
        const loaded = await listDatasetValidations(datasetId, {
          detail: "summary",
          signal,
        });
        if (signal.aborted) return null;
        setRuns(loaded.filter((run) => !deletedIds.current.has(run.job_id)));
        setPollError(false);
        setHistoryLoaded(datasetId);
        return pollDelay(
          loaded.some((run) => isActiveJob(run.status)),
          ACTIVE_POLL_MS,
          IDLE_POLL_MS,
        );
      } catch {
        if (signal.aborted) return null;
        setPollError(true);
        return ERROR_POLL_MS;
      }
    },
    `${datasetId}:${refresh}`,
    Boolean(datasetId),
  );

  async function runValidation(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    setSubmitting(true);
    setMessage(null);
    try {
      // A press after a failed or timed-out request of the same check reuses
      // its key: a first request the server accepted late stays one job.
      const job = await validateDataset(
        datasetId,
        currentProfile.id,
        mode,
        intents.key(
          "check",
          JSON.stringify([
            currentProfile.id,
            datasetId,
            selected?.fingerprint,
            mode,
          ]),
        ),
      );
      intents.accepted("check");
      setMessage(
        `검사 요청이 접수됐습니다. 아래에서 진행 상태를 확인하세요. (${job.id.slice(0, 8)})`,
      );
      setRuns((current) => [
        {
          job_id: job.id,
          dataset_id: datasetId,
          dataset_fingerprint: selected?.fingerprint ?? "",
          mode,
          created_at: job.created_at,
          status: job.status,
          result: null,
          error_code: job.error_code,
          error_message: null,
          started_at: job.started_at,
          progress: null,
          finished_at: null,
        },
        ...current.filter((run) => run.job_id !== job.id),
      ]);
      setRefresh((value) => value + 1);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "검증을 시작하지 못했습니다.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function deleteRun(run: ValidationRun) {
    await deleteDatasetValidation(run.dataset_id, run.job_id);
    deletedIds.current.add(run.job_id);
    setRuns((current) => current.filter((item) => item.job_id !== run.job_id));
    setMessage("검사 기록을 삭제했습니다. 데이터셋 원본은 그대로입니다.");
  }

  async function convert() {
    if (submitting || outputProblem) return;
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    setSubmitting(true);
    setMessage(null);
    try {
      const name = outputName.trim();
      const job = await convertDatasetToV21(
        datasetId,
        currentProfile.id,
        name,
        intents.key(
          "v21",
          JSON.stringify([
            currentProfile.id,
            datasetId,
            selected?.fingerprint,
            name,
          ]),
        ),
      );
      intents.accepted("v21");
      setMessage(`v2.1 변환을 시작했습니다. (${job.id.slice(0, 8)})`);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "변환을 시작하지 못했습니다.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand
        name={selected?.name}
        line={bandDatasetLine(selected, {
          datasetId,
          loading: datasetLoading,
          error: datasetError,
        })}
        wait={datasetId ? { datasetId } : null}
      />
      <form className="validation-form" onSubmit={runValidation}>
        <div className="validation-form__fields">
          <DatasetPicker disabled={submitting} />
          <label>
            <span>검사 수준</span>
            <select
              value={mode}
              onChange={(event) =>
                setMode(event.target.value as ValidationMode)
              }
            >
              <option value="quick">빠른 검사</option>
              <option value="full">전체 검사</option>
              <option value="export_gate">
                내보내기 검사 · 전체 검사 + 파일 무결성
              </option>
            </select>
          </label>
        </div>
        <p className="validation-form__help">
          {mode === "quick"
            ? "처음·마지막 에피소드의 구조만 확인합니다."
            : mode === "full"
              ? "모든 에피소드·영상과 통계를 비교합니다."
              : "전체 검사에 더해 파일 내용까지 확인합니다."}
        </p>
        <button
          className="workbench-button workbench-button--primary"
          disabled={
            !selected?.available || selected.readiness !== "ready" || submitting
          }
        >
          <LuShieldCheck aria-hidden />{" "}
          {submitting ? "요청 접수 중…" : "검사 시작"}
        </button>
        {submitting && (
          <div className="validation-progress" data-active="true">
            <div
              className="validation-progress__track"
              role="progressbar"
              aria-label="요청 접수 중"
            >
              <span />
            </div>
          </div>
        )}
        {selected?.codebase_version === "v3.0" && (
          <div className="validation-conversion">
            <label>
              <span>v2.1 출력 이름</span>
              <input
                value={outputName}
                onChange={(event) => setOutputName(event.target.value)}
                placeholder={`${selected.name}-v21`}
                aria-invalid={Boolean(outputName && outputProblem)}
                aria-describedby="v21-output-rule"
              />
              <small
                id="v21-output-rule"
                className="field-rule"
                data-problem={outputName && outputProblem ? "true" : undefined}
              >
                {(outputName && outputProblem) || OUTPUT_NAME_RULE}
              </small>
            </label>
            <button
              type="button"
              className="workbench-button"
              onClick={() => void convert()}
              disabled={submitting || Boolean(outputProblem)}
            >
              <LuRefreshCw aria-hidden /> v2.1 작업본 만들기
            </button>
          </div>
        )}
        <p className="workbench-live-message" aria-live="polite">
          {message}
        </p>
      </form>
      <section className="validation-history" aria-label="검증 기록">
        <h2>선택한 데이터셋의 검증 기록</h2>
        {pollError && (
          <p role="alert">
            검증 기록 연결이 지연되고 있습니다. 마지막 확인 기록을 유지하며 다시
            시도합니다.
          </p>
        )}
        {!datasetId && (
          <p>데이터셋을 선택하면 검사 범위와 기록을 확인할 수 있습니다.</p>
        )}
        {datasetId && !pollError && historyLoaded !== datasetId && (
          <p role="status">검증 기록을 불러오는 중…</p>
        )}
        {datasetId &&
          !pollError &&
          historyLoaded === datasetId &&
          visibleRuns.length === 0 && <p>아직 검증 기록이 없습니다.</p>}
        {requestedJob &&
          historyLoaded === datasetId &&
          !visibleRuns.some((run) => run.job_id === requestedJob) && (
            <p role="status">
              요청한 검증 기록이 이 목록에 없습니다. 삭제되었거나 최근 조회
              범위를 벗어났을 수 있습니다.
            </p>
          )}
        {visibleRuns.map((run) => (
          <div key={run.job_id} id={`validation-${run.job_id}`}>
            <ValidationRunCard
              run={run}
              stale={pollError}
              currentFingerprint={
                selected?.id === datasetId ? selected.fingerprint : null
              }
              onDelete={deleteRun}
            />
          </div>
        ))}
      </section>
    </div>
  );
}
