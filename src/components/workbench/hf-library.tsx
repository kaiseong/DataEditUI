"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  LuCheck,
  LuCircleAlert,
  LuCircleCheck,
  LuCircleDashed,
  LuClock,
  LuCloudDownload,
  LuGitBranch,
  LuLoaderCircle,
  LuOctagonX,
  LuRefreshCw,
  LuRotateCw,
  LuSearch,
  LuServerOff,
  LuShieldCheck,
  LuTriangleAlert,
  LuX,
} from "react-icons/lu";
import EmptyState from "@/components/workbench/empty-state";
import { useProfile } from "@/components/workbench/profile-context";
import { useBandHost } from "@/components/workbench/workbench-band";
import { usePolling } from "@/lib/use-polling";
import {
  deleteHuggingFaceDataset,
  getDeliveryCapabilities,
  importHuggingFaceDataset,
  listActiveTeamJobs,
  listHuggingFaceDatasets,
  listHuggingFaceRevisions,
  type HuggingFaceDataset,
  type HuggingFaceDatasetStatus,
  type HuggingFaceRevision,
} from "@/lib/workbench-api";

/** Status refresh while an import or deletion runs (it also reads team jobs). */
const HF_POLL_MS = 5000;

const STATUS: Record<
  HuggingFaceDatasetStatus,
  { label: string; action: string; icon: typeof LuCheck }
> = {
  not_downloaded: {
    label: "가져오지 않음",
    action: "가져오기",
    icon: LuCircleDashed,
  },
  queued: { label: "대기 중", action: "대기 중", icon: LuClock },
  downloading: {
    label: "가져오는 중",
    action: "가져오는 중",
    icon: LuLoaderCircle,
  },
  ready: { label: "열람 가능", action: "revision 보기", icon: LuCircleCheck },
  update_available: {
    label: "업데이트 있음",
    action: "새 revision",
    icon: LuRefreshCw,
  },
  incomplete: {
    label: "확인 필요",
    action: "다시 가져오기",
    icon: LuTriangleAlert,
  },
  validation_failed: {
    label: "검증 실패",
    action: "다시 시도",
    icon: LuCircleAlert,
  },
};

export default function HuggingFaceLibrary() {
  const { currentProfile, openProfileDialog } = useProfile();
  const [datasets, setDatasets] = useState<HuggingFaceDataset[]>([]);
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<HuggingFaceDataset | null>(null);
  const [revisions, setRevisions] = useState<HuggingFaceRevision[]>([]);
  const [revision, setRevision] = useState<HuggingFaceRevision | null>(null);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const importIntent = useRef<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HuggingFaceDataset | null>(
    null,
  );
  const [deletingNames, setDeletingNames] = useState<string[]>([]);
  const [deleteConfigured, setDeleteConfigured] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  // The repository name typed again: a permanent delete needs it.
  const [deleteConfirmName, setDeleteConfirmName] = useState("");
  const [submittingDelete, setSubmittingDelete] = useState(false);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const deleteIntent = useRef<string | null>(null);
  const deleteInFlight = useRef(false);
  // 목록 새로 확인 lives in the page band (one element, moved there).
  const bandHost = useBandHost();

  useEffect(() => {
    let active = true;
    void getDeliveryCapabilities()
      .then((capabilities) => {
        if (active) setDeleteConfigured(capabilities.hf_delete_configured);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const load = useCallback(
    async (search = submittedQuery, { fresh = false } = {}) => {
      setError(null);
      try {
        const [items, jobs] = await Promise.all([
          // Without `fresh` the server reuses Hugging Face's list for a
          // minute; import statuses come from the registry on every call.
          listHuggingFaceDatasets(search, undefined, { fresh }),
          listActiveTeamJobs(),
        ]);
        setDatasets(items);
        setDeletingNames(
          jobs
            .filter((job) => job.kind === "hf.delete")
            .map((job) => String(job.payload.dataset_name)),
        );
      } catch (requestError) {
        setError(
          requestError instanceof Error
            ? requestError.message
            : "Hugging Face 목록을 불러오지 못했습니다.",
        );
      } finally {
        setLoading(false);
      }
    },
    [submittedQuery],
  );

  useEffect(() => {
    // Opening the tab or a new search asks Hugging Face itself, so a
    // repository deleted or uploaded meanwhile (here or elsewhere) shows at
    // once; only the status polls below reuse the server's list.
    void load(undefined, { fresh: true });
  }, [load]);

  const deletionRunning = deletingNames.length > 0;
  const wasDeleting = useRef(false);
  useEffect(() => {
    // The last poll of a deletion can read the list just before the
    // repository went away while its job already shows done: ask once more
    // when no deletion is left.
    if (wasDeleting.current && !deletionRunning)
      void load(undefined, { fresh: true });
    wasDeleting.current = deletionRunning;
  }, [deletionRunning, load]);

  const importing = datasets.some((dataset) =>
    ["queued", "downloading"].includes(dataset.status),
  );
  // A deletion changes Hugging Face's list itself, so it is asked again
  // while one runs; an import only changes statuses. Not while the tab is
  // hidden; showing it again reads at once.
  usePolling(
    async () => {
      await load(undefined, { fresh: deletionRunning });
      return HF_POLL_MS;
    },
    `${submittedQuery}:${deletionRunning}`,
    deletionRunning || importing,
    { firstDelayMs: HF_POLL_MS },
  );

  async function openImport(dataset: HuggingFaceDataset) {
    setSelected(dataset);
    importIntent.current = null;
    setRevision(null);
    setRevisions([]);
    setMessage("");
    setLoadingRevisions(true);
    dialogRef.current?.showModal();
    try {
      const loaded = await listHuggingFaceRevisions(dataset.name);
      setRevisions(loaded);
      setRevision(loaded[0] ?? null);
    } catch (requestError) {
      setMessage(
        requestError instanceof Error
          ? requestError.message
          : "revision 목록을 불러오지 못했습니다.",
      );
    } finally {
      setLoadingRevisions(false);
    }
  }

  async function handleImport() {
    if (!selected || !revision || submitting) return;
    if (!currentProfile) {
      dialogRef.current?.close();
      openProfileDialog();
      return;
    }
    setSubmitting(true);
    setMessage("원본 revision을 안전하게 가져오고 있습니다…");
    // The key must stay within the API's 120-character limit, so it carries
    // only the commit SHA and a UUID; with a 40-character dataset name as well
    // it would be past the limit (422).
    importIntent.current ??= `hf-import-${revision.commit_sha}-${crypto.randomUUID()}`;
    try {
      await importHuggingFaceDataset(
        currentProfile.id,
        selected.name,
        revision,
        importIntent.current,
      );
      importIntent.current = null;
      dialogRef.current?.close();
      setMessage("");
      setDatasets((current) =>
        current.map((item) =>
          item.name === selected.name ? { ...item, status: "queued" } : item,
        ),
      );
    } catch (requestError) {
      const safeMessage =
        requestError instanceof Error
          ? requestError.message
          : "가져오기 작업을 시작하지 못했습니다.";
      if (dialogRef.current?.open) setMessage(safeMessage);
      else setError(safeMessage);
    } finally {
      setSubmitting(false);
    }
  }

  function openDelete(dataset: HuggingFaceDataset) {
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    setDeleteTarget(dataset);
    setDeleteError("");
    setDeleteConfirmName("");
    deleteIntent.current = null;
    deleteDialogRef.current?.showModal();
  }

  async function handleDelete() {
    if (!deleteTarget || !currentProfile || deleteInFlight.current) return;
    if (!hfDeleteConfirmed(deleteTarget, deleteConfirmName)) return;
    deleteInFlight.current = true;
    setSubmittingDelete(true);
    setDeleteError("");
    try {
      deleteIntent.current ??= `hf-delete-${crypto.randomUUID()}`;
      await deleteHuggingFaceDataset(
        currentProfile.id,
        deleteTarget,
        deleteIntent.current,
      );
      setDeletingNames((current) => [...current, deleteTarget.name]);
      deleteDialogRef.current?.close();
      deleteIntent.current = null;
      void load(undefined, { fresh: true });
    } catch (requestError) {
      setDeleteError(
        requestError instanceof Error
          ? requestError.message
          : "삭제 요청을 접수하지 못했습니다.",
      );
    } finally {
      deleteInFlight.current = false;
      setSubmittingDelete(false);
    }
  }

  function handleSearch(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setSubmittedQuery(query.trim());
  }

  return (
    <div className="hf-library">
      {bandHost &&
        createPortal(
          <button
            type="button"
            className="workbench-button"
            onClick={() => void load(undefined, { fresh: true })}
          >
            <LuRotateCw aria-hidden /> 목록 새로 확인
          </button>,
          bandHost,
        )}

      <div className="hf-trust-note">
        <LuShieldCheck aria-hidden />
        <span>
          rainbowrobotics 조직만 표시됩니다. 접근 토큰은 서버 안에서만
          사용합니다.
        </span>
      </div>

      <form
        className="library-toolbar hf-search"
        onSubmit={handleSearch}
        role="search"
      >
        <label className="library-search">
          <LuSearch aria-hidden />
          <span className="sr-only">Hugging Face 데이터셋 검색</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="데이터셋 이름으로 검색"
            maxLength={100}
          />
        </label>
        <button type="submit" className="workbench-button">
          검색
        </button>
      </form>

      {loading ? (
        <div
          className="library-skeleton"
          aria-label="Hugging Face 목록 불러오는 중"
        >
          {[0, 1, 2].map((item) => (
            <div key={item} />
          ))}
        </div>
      ) : error ? (
        <EmptyState
          icon={<LuServerOff />}
          title="Hugging Face에 연결할 수 없습니다"
          description={error}
          action={
            <button
              type="button"
              className="workbench-button"
              onClick={() => void load(undefined, { fresh: true })}
            >
              다시 시도
            </button>
          }
        />
      ) : datasets.length === 0 ? (
        <EmptyState
          icon={<LuSearch />}
          title="데이터셋을 찾지 못했습니다"
          description="검색어를 바꾸거나 조직에 공개된 데이터셋을 확인하세요."
        />
      ) : (
        <section
          className="hf-dataset-grid"
          aria-label="Hugging Face 데이터셋 목록"
        >
          {datasets.map((dataset) => {
            const status = STATUS[dataset.status];
            const StatusIcon = status.icon;
            const active =
              dataset.status === "queued" || dataset.status === "downloading";
            const deleting = deletingNames.includes(dataset.name);
            return (
              <article className="hf-dataset-card" key={dataset.repo_id}>
                <div className="hf-dataset-card__top">
                  <span className={`hf-status hf-status--${dataset.status}`}>
                    <StatusIcon aria-hidden />
                    {status.label}
                  </span>
                  <code>{dataset.latest_commit_sha.slice(0, 8)}</code>
                </div>
                <h2>{dataset.name}</h2>
                <p>
                  {dataset.private ? "비공개 팀 데이터셋" : "공개 팀 데이터셋"}
                </p>
                <div className="hf-dataset-card__meta">
                  <span>
                    {dataset.downloads.toLocaleString("ko-KR")} downloads
                  </span>
                  <span>{formatDate(dataset.last_modified)}</span>
                </div>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={active || deleting}
                  onClick={() => void openImport(dataset)}
                >
                  {active ? (
                    <LuLoaderCircle className="animate-spin" aria-hidden />
                  ) : dataset.status === "ready" ? (
                    <LuCheck aria-hidden />
                  ) : (
                    <LuCloudDownload aria-hidden />
                  )}
                  {status.action}
                </button>
                {deleting ? (
                  <p className="hf-dataset-card__deleting" role="status">
                    <LuLoaderCircle className="animate-spin" aria-hidden />{" "}
                    Hugging Face 삭제 대기·진행 중
                  </p>
                ) : (
                  // A permanent delete sits one step inside, away from
                  // the import button.
                  <details className="hf-dataset-card__manage">
                    <summary>관리</summary>
                    <button
                      type="button"
                      className="workbench-button workbench-button--danger"
                      disabled={active || !deleteConfigured}
                      title={
                        !deleteConfigured
                          ? "서버의 Hugging Face 쓰기 토큰 설정이 필요합니다."
                          : undefined
                      }
                      onClick={() => openDelete(dataset)}
                    >
                      <LuOctagonX aria-hidden /> Hugging Face에서 영구 삭제…
                    </button>
                  </details>
                )}
              </article>
            );
          })}
        </section>
      )}

      <dialog
        ref={dialogRef}
        className="profile-dialog hf-import-dialog"
        onClose={() => {
          setSelected(null);
          setMessage("");
        }}
        aria-labelledby="hf-import-title"
      >
        <div className="flex items-start justify-between gap-6">
          <div>
            <h2 id="hf-import-title" className="text-xl font-semibold">
              revision 선택
            </h2>
            <p className="mt-2 text-sm text-[var(--text-muted)]">
              {selected?.name}의 선택된 commit을 원본으로 보존합니다.
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => dialogRef.current?.close()}
            aria-label="닫기"
          >
            <LuX aria-hidden />
          </button>
        </div>

        <label className="hf-revision-field">
          <span>
            <LuGitBranch aria-hidden /> revision
          </span>
          <select
            value={revision ? `${revision.kind}:${revision.name}` : ""}
            disabled={loadingRevisions || revisions.length === 0}
            onChange={(event) => {
              const next = revisions.find(
                (item) => `${item.kind}:${item.name}` === event.target.value,
              );
              setRevision(next ?? null);
              importIntent.current = null;
            }}
          >
            {revisions.map((item) => (
              <option
                key={`${item.kind}:${item.name}`}
                value={`${item.kind}:${item.name}`}
              >
                {item.name} · {item.commit_sha.slice(0, 12)}
              </option>
            ))}
          </select>
        </label>

        <div className="hf-import-dialog__footer">
          <p aria-live="polite">
            {loadingRevisions ? "revision 확인 중…" : message}
          </p>
          <button
            type="button"
            className="workbench-button workbench-button--primary"
            disabled={!revision || loadingRevisions || submitting}
            onClick={() => void handleImport()}
          >
            {submitting ? (
              <LuLoaderCircle className="animate-spin" aria-hidden />
            ) : (
              <LuCloudDownload aria-hidden />
            )}
            {submitting ? "작업 접수 중…" : "선택한 revision 가져오기"}
          </button>
        </div>
      </dialog>
      <dialog
        ref={deleteDialogRef}
        className="profile-dialog"
        aria-labelledby="hf-delete-title"
        onCancel={(event) => {
          if (submittingDelete) event.preventDefault();
        }}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteError("");
          setDeleteConfirmName("");
        }}
      >
        <h2 id="hf-delete-title" className="text-xl font-semibold">
          정말 Hugging Face에서 삭제할까요?
        </h2>
        <p className="mt-4">
          <strong>{deleteTarget?.repo_id}</strong>
        </p>
        <p className="mt-3 text-sm text-[var(--text-muted)]">
          원격 데이터셋 저장소 전체가 영구 삭제됩니다. 이 작업은 되돌릴 수
          없습니다. 이미 NAS에 가져온 복사본은 유지됩니다. 확인 이후 원격
          revision이 바뀌면 삭제하지 않습니다.
        </p>
        <label className="hf-delete-confirm">
          <span>
            확인을 위해 저장소 이름 <code>{deleteTarget?.name}</code>을
            입력하세요
          </span>
          <input
            value={deleteConfirmName}
            onChange={(event) => setDeleteConfirmName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleDelete();
              }
            }}
            autoComplete="off"
            spellCheck={false}
            disabled={submittingDelete}
          />
        </label>
        {deleteError && (
          <p role="alert" className="mt-3">
            {deleteError}
          </p>
        )}
        <div className="hf-import-dialog__footer">
          <button
            autoFocus
            type="button"
            className="workbench-button"
            disabled={submittingDelete}
            onClick={() => deleteDialogRef.current?.close()}
          >
            취소
          </button>
          <button
            type="button"
            className="workbench-button workbench-button--danger"
            disabled={
              submittingDelete ||
              !deleteTarget ||
              !hfDeleteConfirmed(deleteTarget, deleteConfirmName)
            }
            onClick={() => void handleDelete()}
          >
            <LuOctagonX aria-hidden />{" "}
            {submittingDelete ? "접수 중…" : "원격 데이터셋 영구 삭제"}
          </button>
        </div>
      </dialog>
    </div>
  );
}

/** A permanent delete needs the repository name typed exactly. */
export function hfDeleteConfirmed(
  target: Pick<HuggingFaceDataset, "name">,
  typed: string,
): boolean {
  return typed.trim() === target.name;
}

function formatDate(value: string | null) {
  if (!value) return "업데이트 시각 없음";
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" }).format(
    new Date(value),
  );
}
