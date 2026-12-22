"use client";

import type { Dispatch, SetStateAction } from "react";
import type { TemplateStanding } from "@/lib/segmentation-unsaved";

/**
 * Step 1: the template's name, its save button and how step 1 stands against
 * it.
 */
export function WorkflowTemplateSave({
  templateName,
  setTemplateName,
  busy,
  saveTemplate,
  standing,
}: {
  templateName: string;
  setTemplateName: Dispatch<SetStateAction<string>>;
  busy: boolean;
  saveTemplate: () => Promise<void>;
  standing: TemplateStanding;
}) {
  return (
    <div className="segmentation-fields segmentation-fields--inline segmentation-template-save">
      <label>
        템플릿 이름
        <input
          value={templateName}
          onChange={(event) => setTemplateName(event.target.value)}
        />
      </label>
      <button
        className="workbench-button"
        disabled={busy || !templateName.trim()}
        onClick={() => void saveTemplate()}
      >
        카메라 템플릿 저장
      </button>
      {standing === "unsaved" && (
        <small className="segmentation-warning" role="status">
          저장하지 않은 변경이 있습니다.
        </small>
      )}
      {standing === "updated" && (
        <small className="segmentation-warning" role="status">
          템플릿이 3단계 ‘공통 설정에도 반영’ 등으로 바뀌었습니다. 이 화면에 그
          변경이 없으면 여기서 저장할 때 템플릿에서 빠집니다.
        </small>
      )}
    </div>
  );
}
