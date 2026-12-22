"use client";

import type { Dispatch, SetStateAction } from "react";
import type {
  SegmentationScope,
  SegmentationTemplate,
} from "@/lib/segmentation-api";
import { localTimeText } from "@/lib/segmentation-review";
import type { Review } from "./workflow-support";

/**
 * Step 1: the saved template, the representative episode and the archived
 * templates.
 */
export function WorkflowTemplatePicker({
  templateId,
  applyTemplate,
  templates,
  busy,
  review,
  archiveTemplate,
  representative,
  setRepresentative,
  setEditorRevision,
  scope,
  loadArchivedTemplates,
  archivedTemplates,
  restoreTemplate,
}: {
  templateId: string;
  applyTemplate: (id: string) => boolean;
  templates: SegmentationTemplate[];
  busy: boolean;
  review: Review | null;
  archiveTemplate: () => Promise<void>;
  representative: number;
  setRepresentative: Dispatch<SetStateAction<number>>;
  setEditorRevision: Dispatch<SetStateAction<number>>;
  scope: SegmentationScope;
  loadArchivedTemplates: () => Promise<void>;
  archivedTemplates: SegmentationTemplate[] | null;
  restoreTemplate: (template: SegmentationTemplate) => Promise<void>;
}) {
  return (
    <>
      <div className="segmentation-fields">
        <label>
          저장된 템플릿
          <select
            value={templateId}
            onChange={(event) => applyTemplate(event.target.value)}
          >
            <option value="">새 템플릿</option>
            {templates.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        {templateId && (
          <button
            type="button"
            className="workbench-button"
            disabled={busy || !!review}
            title="목록에서만 뺍니다. 지우지 않으며 이 템플릿으로 만든 작업 묶음은 그대로입니다."
            onClick={() => void archiveTemplate()}
          >
            템플릿 보관
          </button>
        )}
        <label>
          대표 에피소드
          <select
            value={review?.item.episode_index ?? representative}
            disabled={!!review}
            aria-describedby={
              review ? "segmentation-representative-locked" : undefined
            }
            onChange={(event) => {
              setRepresentative(Number(event.target.value));
              setEditorRevision((value) => value + 1);
            }}
          >
            {scope.episodes.map((item) => (
              <option key={item.episode_index} value={item.episode_index}>
                Episode {item.episode_index}
              </option>
            ))}
          </select>
        </label>
        {review && (
          <p
            id="segmentation-representative-locked"
            className="segmentation-note"
          >
            검토 중에는 대표 에피소드를 바꿀 수 없습니다 · 3단계의 &apos;템플릿
            편집으로 돌아가기&apos;로 검토를 닫으면 고를 수 있습니다.
          </p>
        )}
      </div>
      <details
        className="segmentation-archived-templates"
        onToggle={(event) => {
          if (event.currentTarget.open) void loadArchivedTemplates();
        }}
      >
        <summary>
          보관된 템플릿
          {archivedTemplates ? ` ${archivedTemplates.length}개` : ""}
        </summary>
        {archivedTemplates === null ? (
          <p className="segmentation-note">불러오는 중…</p>
        ) : archivedTemplates.length === 0 ? (
          <p className="segmentation-note">보관된 템플릿이 없습니다.</p>
        ) : (
          <ul>
            {archivedTemplates.map((item) => (
              <li key={item.id}>
                <span>{item.name}</span>
                <small>{localTimeText(item.archived_at) ?? ""} 보관</small>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={busy}
                  onClick={() => void restoreTemplate(item)}
                >
                  되살리기
                </button>
              </li>
            ))}
          </ul>
        )}
      </details>
    </>
  );
}
