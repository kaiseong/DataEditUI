"use client";

import type { Dispatch, SetStateAction } from "react";
import type {
  ExportBackground,
  SegmentationBatch,
  SegmentationBatchGroup,
} from "@/lib/segmentation-api";
import { clampEdgeMargin, MAX_EDGE_MARGIN_PX } from "@/lib/segmentation-draft";
import {
  batchSourceChanged,
  episodeRangeText,
} from "@/lib/segmentation-review";
import type { Job, Profile } from "@/lib/workbench-api";
import { Hint } from "../hint";
import type { SharedRender } from "./shared-apply";
import { SourceChangeNotice } from "./source-change-notice";
import { WorkflowExportHistory } from "./workflow-export-history";
import { rangeOf } from "./workflow-support";

/**
 * Step 3's output card: the new dataset's name and options, what blocks it,
 * and earlier exports.
 */
export function WorkflowOutputCard({
  outputName,
  setOutputName,
  setOutputNameEdited,
  nameProblem,
  nameTaken,
  group,
  batch,
  exportScope,
  setExportScope,
  approvedOnly,
  setApprovedOnly,
  exportEpisodes,
  setExportEpisodes,
  recomputeStatistics,
  setRecomputeStatistics,
  includeAnnotations,
  setIncludeAnnotations,
  exportBackground,
  setExportBackground,
  exportMargin,
  setExportMargin,
  sharedRender,
  datasetName,
  groupScope,
  exportApproved,
  exportTotal,
  exportEpisodeCount,
  exportMin,
  exportMax,
  canExport,
  dirtyItems,
  busy,
  prepareAgain,
  exportQueued,
  exportPending,
  setExportQueued,
  exportBatch,
  currentProfile,
  exportHistory,
}: {
  outputName: string;
  setOutputName: Dispatch<SetStateAction<string>>;
  setOutputNameEdited: Dispatch<SetStateAction<boolean>>;
  nameProblem: string | null;
  nameTaken: boolean;
  group: SegmentationBatchGroup | undefined;
  batch: SegmentationBatch;
  exportScope: "batch" | "group";
  setExportScope: Dispatch<SetStateAction<"batch" | "group">>;
  approvedOnly: boolean;
  setApprovedOnly: Dispatch<SetStateAction<boolean>>;
  exportEpisodes: "processed" | "all";
  setExportEpisodes: Dispatch<SetStateAction<"processed" | "all">>;
  recomputeStatistics: boolean;
  setRecomputeStatistics: Dispatch<SetStateAction<boolean>>;
  includeAnnotations: boolean;
  setIncludeAnnotations: Dispatch<SetStateAction<boolean>>;
  exportBackground: ExportBackground;
  setExportBackground: Dispatch<SetStateAction<ExportBackground>>;
  exportMargin: number | null;
  setExportMargin: Dispatch<SetStateAction<number | null>>;
  sharedRender: SharedRender;
  datasetName: string;
  groupScope: boolean;
  exportApproved: number;
  exportTotal: number;
  exportEpisodeCount: number;
  exportMin: number | null;
  exportMax: number | null;
  canExport: boolean;
  dirtyItems: Set<string>;
  busy: boolean;
  prepareAgain: (source: SegmentationBatch) => void;
  exportQueued: boolean;
  /** The export request has not answered yet. */
  exportPending: boolean;
  setExportQueued: Dispatch<SetStateAction<boolean>>;
  exportBatch: () => Promise<void>;
  currentProfile: Profile | null;
  exportHistory: Job[];
}) {
  return (
    <aside className="segmentation-output-card" aria-label="출력 설정">
      <strong>출력</strong>
      <label>
        <span>새 데이터셋 이름</span>
        <input
          className="workbench-input"
          value={outputName}
          aria-invalid={!!nameProblem || nameTaken}
          onChange={(event) => {
            setOutputName(event.target.value);
            setOutputNameEdited(true);
            setExportQueued(false);
          }}
        />
        {(nameProblem || nameTaken) && (
          <small className="segmentation-warning" role="alert">
            {nameProblem ??
              "같은 이름의 데이터셋이 이미 있습니다. 다른 이름을 쓰세요."}
          </small>
        )}
      </label>
      {group && group.batches.length > 1 && (
        <fieldset>
          <legend>출력 범위</legend>
          {(
            [
              [
                "batch",
                "이 작업 묶음만",
                episodeRangeText(
                  ...rangeOf(batch.items.map((item) => item.episode_index)),
                ),
              ],
              [
                "group",
                "그룹 전체",
                `묶음 ${group.batches.length}개 · 영상 ${group.item_count}개`,
              ],
            ] as const
          ).map(([value, label, hint]) => (
            <label key={value} className="segmentation-checkbox">
              <input
                type="radio"
                name="segmentation-export-scope"
                checked={exportScope === value}
                onChange={() => {
                  setExportScope(value);
                  // The default name follows the scope's range.
                  setOutputNameEdited(false);
                  setExportQueued(false);
                }}
              />{" "}
              {label} <small>{hint}</small>
            </label>
          ))}
        </fieldset>
      )}
      <label className="segmentation-checkbox">
        <input
          type="checkbox"
          checked={approvedOnly}
          onChange={(event) => {
            setApprovedOnly(event.target.checked);
            setExportQueued(false);
          }}
        />{" "}
        승인된 에피소드만 출력{" "}
        <Hint label="승인된 에피소드만 출력 설명" align="end">
          한 영상 때문에 나머지를 못 내보낼 때 씁니다. 모든 카메라가 승인된
          에피소드만 처리 결과로 넣고, 출력 에피소드가 &apos;전체&apos;면
          나머지는 원본 그대로 들어갑니다.
        </Hint>
      </label>
      <fieldset>
        <legend>출력 에피소드</legend>
        {(
          [
            ["processed", "처리한 에피소드만", "번호는 0부터 다시 매김"],
            ["all", "전체", "처리하지 않은 에피소드는 원본 그대로"],
          ] as const
        ).map(([value, label, hint]) => (
          <label key={value} className="segmentation-checkbox">
            <input
              type="radio"
              name="segmentation-export-episodes"
              checked={exportEpisodes === value}
              onChange={() => {
                setExportEpisodes(value);
                if (value === "all") setIncludeAnnotations(false);
                setExportQueued(false);
              }}
            />{" "}
            {label} <small>{hint}</small>
          </label>
        ))}
      </fieldset>
      <label
        className="segmentation-checkbox"
        title={
          exportEpisodes === "processed"
            ? "처리한 에피소드만 내보낼 때는 항상 재계산합니다."
            : "생략하면 미재계산으로 표시되며 학습 전 norm_stats를 계산해야 합니다."
        }
      >
        <input
          type="checkbox"
          checked={recomputeStatistics}
          disabled={exportEpisodes === "processed"}
          onChange={(event) => {
            setRecomputeStatistics(event.target.checked);
            setExportQueued(false);
          }}
        />{" "}
        분포 통계 재계산
      </label>
      <label
        className="segmentation-checkbox"
        title="에피소드 보기의 언어 주석 탭에서 저장한 task 문장·언어 주석을 반영합니다. 처리한 에피소드만 내보낼 때 가능합니다."
      >
        <input
          type="checkbox"
          checked={includeAnnotations}
          disabled={exportEpisodes !== "processed"}
          onChange={(event) => {
            setIncludeAnnotations(event.target.checked);
            setExportQueued(false);
          }}
        />{" "}
        에피소드 주석 반영{" "}
        <small>
          에피소드 보기의 언어 주석 탭에서 저장한 task 문장과 주석을 넣습니다.
        </small>
      </label>
      <label>
        <span>마스크 밖 배경</span>
        <select
          value={exportBackground}
          onChange={(event) => {
            setExportBackground(event.target.value as ExportBackground);
            setExportQueued(false);
          }}
        >
          <option value="preview">승인된 미리보기 그대로</option>
          <option value="white">흰색</option>
          <option value="gray">회색</option>
          <option value="black">검은색</option>
        </select>
      </label>
      <label>
        <span>경계 여유</span>
        <select
          value={exportMargin === null ? "preview" : "same"}
          onChange={(event) => {
            setExportMargin(
              event.target.value === "preview"
                ? null
                : sharedRender.edge_margin_px,
            );
            setExportQueued(false);
          }}
        >
          <option value="preview">승인된 미리보기 그대로</option>
          <option value="same">모든 영상에 같은 값</option>
        </select>
      </label>
      {exportMargin !== null && (
        <label>
          <span>경계 여유 (px)</span>
          <input
            className="workbench-input"
            type="number"
            min={0}
            max={MAX_EDGE_MARGIN_PX}
            step={1}
            value={exportMargin}
            onChange={(event) => {
              setExportMargin(clampEdgeMargin(event.target.valueAsNumber));
              setExportQueued(false);
            }}
          />
          <small>
            승인한 미리보기마다 정한 여유 대신 이 값으로 저장된 마스크를 다시
            합성합니다. 다시 렌더링하거나 승인하지 않아도 됩니다.
          </small>
        </label>
      )}
      <dl className="segmentation-output-summary" aria-label="생성 전 확인">
        <div>
          <dt>원본</dt>
          <dd>{datasetName}</dd>
        </div>
        <div>
          <dt>승인</dt>
          <dd>
            {exportApproved} / {exportTotal}
            {groupScope ? " · 그룹 전체" : ""}
          </dd>
        </div>
        {approvedOnly && (
          <div>
            <dt>처리 결과</dt>
            <dd>모든 카메라 승인 에피소드 {exportEpisodeCount}개</dd>
          </div>
        )}
        <div>
          <dt>범위</dt>
          <dd>
            {episodeRangeText(exportMin, exportMax) ?? "—"} ·{" "}
            {exportEpisodes === "processed"
              ? "처리한 에피소드만"
              : "전체 · 미처리는 원본 그대로"}
          </dd>
        </div>
        <div>
          <dt>통계 · 주석</dt>
          <dd>
            {recomputeStatistics || exportEpisodes === "processed"
              ? "재계산"
              : "보류"}{" "}
            ·{" "}
            {includeAnnotations && exportEpisodes === "processed"
              ? "반영"
              : "원본 유지"}
          </dd>
        </div>
      </dl>
      {!canExport && (
        <p className="segmentation-warning">
          {dirtyItems.size > 0
            ? "수정된 영상을 다시 생성·승인하면 만들 수 있습니다."
            : batch.source_stale
              ? batch.source_stale_reason === "unavailable"
                ? "원본 데이터셋을 지금 찾을 수 없어 만들 수 없습니다(NAS 연결이나 폴더 이동을 확인하세요). 원본이 다시 보이면 승인을 그대로 두고 이어서 만들 수 있습니다."
                : batch.source_stale_reason === "not_ready"
                  ? "원본 데이터셋이 아직 검사 중이거나 준비되지 않아 만들 수 없습니다. 준비되면 승인을 그대로 두고 이어서 만들 수 있습니다."
                  : "작업 묶음을 만든 뒤 원본 데이터셋 내용이 바뀌어 만들 수 없습니다. 이 묶음의 승인은 이전 내용에 대한 것이라 옮길 수 없으니, 같은 범위로 새 묶음을 만들어 다시 검토하세요."
              : approvedOnly
                ? "모든 카메라가 승인된 에피소드가 아직 없습니다."
                : exportApproved < exportTotal
                  ? `승인이 ${exportTotal - exportApproved}건 남아 있어 만들 수 없습니다. 승인된 에피소드만 내보내려면 '승인된 에피소드만 출력'을 켜세요.`
                  : "끝나지 않았거나 실패한 영상이 있어 만들 수 없습니다."}
        </p>
      )}
      {batch.source_change && (
        <SourceChangeNotice
          change={batch.source_change}
          items={batch.items}
          exportLocked={!!batch.source_stale}
        />
      )}
      {batchSourceChanged(batch) && (
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          onClick={() => prepareAgain(batch)}
        >
          같은 범위로 새 묶음 준비
        </button>
      )}
      <button
        className="workbench-button workbench-button--primary"
        disabled={
          !canExport || busy || exportQueued || !!nameProblem || nameTaken
        }
        onClick={() => void exportBatch()}
      >
        {exportPending
          ? "등록 중…"
          : exportQueued
            ? "데이터셋 생성 등록됨"
            : "데이터셋 생성"}
      </button>
      {exportHistory.length > 0 && (
        <WorkflowExportHistory
          exportHistory={exportHistory}
          currentProfile={currentProfile}
        />
      )}
    </aside>
  );
}
