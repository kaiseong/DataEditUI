"use client";

import Link from "next/link";
import { useState } from "react";
import {
  LuBot,
  LuChevronDown,
  LuCircleAlert,
  LuCircleCheck,
  LuDisc,
  LuFileWarning,
  LuFolderX,
  LuGitBranch,
  LuListChecks,
  LuPlay,
  LuTriangleAlert,
} from "react-icons/lu";
import type {
  DatasetReadiness,
  DatasetSummary,
  DatasetTrashEntry,
} from "@/lib/workbench-api";
import { registeredDatasetViewerPath } from "@/utils/versionUtils";
import { datasetOverviewPath } from "@/lib/dataset-navigation";
import {
  fileCheckWarning,
  formatBytes,
  formatRegisteredDate,
  MISSING_LABEL,
  READINESS_LABELS,
  scanErrorText,
} from "@/lib/library-presentation";
import { DatasetNameEditor, MiddleCutName } from "./dataset-name-editor";
import { DatasetDeleteControl } from "./dataset-delete-control";
import { DatasetUsageSummary } from "./dataset-usage-summary";
import { DatasetValidationSummary } from "./dataset-validation-summary";

const READINESS_ICONS: Record<DatasetReadiness, typeof LuCircleCheck> = {
  ready: LuCircleCheck,
  incomplete: LuTriangleAlert,
  unsupported: LuCircleAlert,
  invalid: LuCircleAlert,
};

export default function DatasetRow({
  dataset,
  onRenamed,
  currentProfileId,
  onRequireProfile,
  onDeleted,
  onRefresh,
  selected,
  onSelectedChange,
  pathHint,
}: {
  dataset: DatasetSummary;
  onRenamed: (dataset: DatasetSummary) => void;
  currentProfileId?: string;
  onRequireProfile?: () => void;
  onDeleted?: (entry: DatasetTrashEntry) => void;
  onRefresh?: () => Promise<void>;
  /** When provided, the row shows a selection checkbox (bulk trash). */
  selected?: boolean;
  onSelectedChange?: (selected: boolean) => void;
  /** Shown dimmed after the name when another row has the same name. */
  pathHint?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const StatusIcon = READINESS_ICONS[dataset.readiness];
  const selectable = onSelectedChange !== undefined;
  // Counted at the last scan; the readiness stays as it is.
  const fileWarning = dataset.available ? fileCheckWarning(dataset) : null;

  return (
    <article
      className={`dataset-row dataset-row--${dataset.readiness}${
        selected ? " dataset-row--selected" : ""
      }`}
    >
      <div className="dataset-row__summary">
        {selectable && (
          // The label is the 24px target around the 16px box.
          <label className="dataset-row__pick">
            <input
              type="checkbox"
              className="dataset-row__select"
              checked={Boolean(selected)}
              disabled={!dataset.available}
              onChange={(event) => onSelectedChange(event.target.checked)}
              aria-label={`${dataset.name} 선택`}
              title={
                dataset.available ? undefined : "파일을 찾을 수 없는 데이터셋"
              }
            />
          </label>
        )}
        <div className="dataset-row__identity" title={dataset.relative_path}>
          {dataset.available ? (
            <DatasetNameEditor dataset={dataset} onRenamed={onRenamed} />
          ) : (
            // A dataset whose folder is gone is shown read-only.
            <span className="dataset-row__name" title={dataset.name}>
              <MiddleCutName name={dataset.name} />
            </span>
          )}
          {pathHint && (
            <small className="dataset-row__path-hint">{pathHint}</small>
          )}
          {fileWarning && (
            <small
              className="dataset-row__file-warning"
              title={fileWarning.lines.join("\n")}
            >
              <LuFileWarning aria-hidden /> {fileWarning.badge}
            </small>
          )}
        </div>

        <span className={`source-badge source-badge--${dataset.storage_area}`}>
          {dataset.storage_area === "raw" ? (
            <LuDisc aria-hidden />
          ) : (
            <LuGitBranch aria-hidden />
          )}
          {dataset.storage_area === "raw" ? "원본" : "작업본"}
        </span>

        <span className="dataset-row__metric dataset-row__metric--version">
          <small>버전</small>
          <strong>{dataset.codebase_version ?? "—"}</strong>
        </span>
        <span className="dataset-row__metric dataset-row__metric--episodes">
          <small>에피소드</small>
          <strong>{formatCount(dataset.total_episodes)}</strong>
        </span>
        <span className="dataset-row__metric dataset-row__metric--frames">
          <small>프레임</small>
          <strong>{formatCount(dataset.total_frames)}</strong>
        </span>
        <span className="dataset-row__metric dataset-row__metric--size">
          <small>용량</small>
          <strong>{formatBytes(dataset.total_bytes)}</strong>
        </span>
        <span className="dataset-row__metric dataset-row__metric--registered">
          <small>등록일</small>
          <strong>{formatRegisteredDate(dataset.first_seen_at)}</strong>
        </span>

        {dataset.available ? (
          <span
            className={`readiness-badge readiness-badge--${dataset.readiness}`}
          >
            <StatusIcon aria-hidden />
            {READINESS_LABELS[dataset.readiness]}
          </span>
        ) : (
          <span
            className="readiness-badge readiness-badge--missing"
            title="마지막 새로 확인에서 폴더를 찾지 못했습니다."
          >
            <LuFolderX aria-hidden />
            {MISSING_LABEL}
          </span>
        )}
        <Link
          href={datasetOverviewPath(dataset.id)}
          className="workbench-button dataset-row__open"
          aria-label={`${dataset.name} 개요 열기`}
        >
          열기
        </Link>
        <button
          type="button"
          className="icon-button icon-button--quiet"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-label={`${dataset.name} 상세 정보`}
          title="상세"
        >
          <LuChevronDown
            className={`dataset-row__chevron ${expanded ? "is-expanded" : ""}`}
            aria-hidden
          />
        </button>
      </div>

      {expanded && (
        <div className="dataset-row__detail">
          <dl>
            <div>
              <dt>경로</dt>
              <dd className="dataset-row__path">{dataset.relative_path}</dd>
            </div>
            <div>
              <dt>로봇</dt>
              <dd>
                <LuBot aria-hidden /> {dataset.robot_type ?? "정보 없음"}
              </dd>
            </div>
            <div>
              <dt>FPS</dt>
              <dd>{dataset.fps ?? "—"}</dd>
            </div>
            <div>
              <dt>태스크</dt>
              <dd>{formatCount(dataset.total_tasks)}</dd>
            </div>
            <div>
              <dt>용량</dt>
              <dd>{formatBytes(dataset.total_bytes)}</dd>
            </div>
            <div>
              <dt>등록일</dt>
              <dd>{formatRegisteredDate(dataset.first_seen_at)}</dd>
            </div>
            <div>
              <dt>마지막 확인</dt>
              <dd>{formatDate(dataset.last_seen_at)}</dd>
            </div>
          </dl>
          {dataset.scan_error && (
            <div className="dataset-row__notice">
              {scanErrorText(dataset.scan_error)}
              <details>
                <summary>스캔 원문</summary>
                <code>{dataset.scan_error}</code>
              </details>
            </div>
          )}
          {fileWarning && (
            <p className="dataset-row__notice">
              {fileWarning.badge}: {fileWarning.lines.join(" / ")}.{" "}
              {fileWarning.advice}
            </p>
          )}
          <DatasetUsageSummary
            datasetId={dataset.id}
            missing={!dataset.available}
          />
          {dataset.available && (
            <DatasetValidationSummary dataset={dataset} compact />
          )}
          {dataset.available && dataset.readiness === "ready" ? (
            <div className="dataset-row__actions">
              <p>원본 파일을 바꾸지 않고 에피소드 보기로 엽니다.</p>
              <div className="flex flex-wrap justify-end gap-2">
                <Link
                  href={`/datasets/${encodeURIComponent(dataset.id)}/curate`}
                  className="workbench-button"
                >
                  <LuListChecks aria-hidden /> 선별·가공
                </Link>
                <Link
                  href={registeredDatasetViewerPath(dataset.id)}
                  className="workbench-button workbench-button--primary"
                >
                  <LuPlay aria-hidden /> 에피소드 보기
                </Link>
              </div>
            </div>
          ) : dataset.available ? (
            <p className="dataset-row__phase-note">
              파일 상태를 확인한 뒤 에피소드 보기로 열 수 있습니다.
            </p>
          ) : null}
          {dataset.available && onDeleted && onRefresh && (
            <DatasetDeleteControl
              dataset={dataset}
              currentProfileId={currentProfileId}
              onRequireProfile={onRequireProfile ?? (() => undefined)}
              onDeleted={onDeleted}
              onRefresh={onRefresh}
            />
          )}
        </div>
      )}
    </article>
  );
}

function formatCount(value: number | null) {
  return value === null ? "—" : value.toLocaleString("ko-KR");
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}
