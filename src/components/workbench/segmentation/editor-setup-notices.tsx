"use client";

import type { SegmentationCapabilities } from "@/lib/segmentation-api";
import {
  emptySegmentationDraft,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { EditDraft } from "./editor-support";

type Props = {
  capabilities: SegmentationCapabilities;
  draft: SegmentationDraft;
  editDraft: EditDraft;
};

/** The editor's top notices: GPU inference not set up, a legacy background draft. */
export function EditorSetupNotices({ capabilities, draft, editDraft }: Props) {
  return (
    <>
      {!capabilities.configured && (
        <section
          className="segmentation-edit-notice"
          data-tone="danger"
          role="alert"
        >
          <strong>GPU 추론 설정이 필요합니다</strong>
          <span>{capabilities.message}</span>
          <p>
            작업 영역 초안과 카메라 템플릿은 먼저 준비할 수 있습니다. GPU
            모델·체크포인트 설정 후 객체 추론을 실행하세요. 저장된 마스크를 다시
            렌더링할 때는 GPU가 필요하지 않습니다.
          </p>
        </section>
      )}

      {draft.mode !== "object_selection" && (
        <div role="alert" className="segmentation-edit-notice" data-tone="warn">
          <strong>기존 배경 교체 설정입니다.</strong>
          <p>
            결과 조회·승인은 유지되지만 새 편집은 객체 보존·제거 설정으로
            시작해야 합니다.
          </p>
          <div className="segmentation-edit-notice__actions">
            <button
              className="workbench-button"
              onClick={() => editDraft(() => emptySegmentationDraft())}
            >
              새 SAM 객체 선택 설정 작성
            </button>
          </div>
        </div>
      )}
    </>
  );
}
