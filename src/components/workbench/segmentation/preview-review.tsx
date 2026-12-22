"use client";

import { useEffect, useRef, useState } from "react";
import { LuBadgeCheck } from "react-icons/lu";
import type { SegmentationPreviewResult } from "@/lib/segmentation-api";
import {
  rectOnScreen,
  reviewShortcut,
  reviewSignalGroups,
} from "@/lib/segmentation-review";
import { candidateLabel, candidateTrackLabel, objectLabel } from "./support";

type Signal = NonNullable<SegmentationPreviewResult["review_signals"]>[number];

/** Entries of a signal kind shown before 「나머지 N개 보기」. */
const SIGNALS_SHOWN = 8;

/**
 * How many entries of a kind show while it is closed: the first eight, or
 * all nine of a kind of nine (a 「나머지 1개 보기」 would take the room of the
 * one entry it hides).
 */
export function signalsShownClosed(total: number): number {
  return total <= SIGNALS_SHOWN + 1 ? total : SIGNALS_SHOWN;
}

/** A signal entry's button text: its frame and what it concerns, short. */
function signalShortText(
  signal: Signal,
  names: Record<number, string>,
): string {
  const frame = `프레임 ${signal.frame_index}`;
  const object = objectLabel(signal.object_id, names);
  switch (signal.reason) {
    case "reentry":
    case "auto_selected":
      return `${frame} · ${candidateLabel(signal.candidate_id, names, signal.object_id)}`;
    case "object_gap":
      return `${frame} · ${object} · ${signal.missing_frames ?? 0}프레임`;
    case "candidate_fallback":
    case "chosen_missing_at_prompt":
    case "object_not_found":
      return `${frame} · ${object}`;
    case "anchor_mismatch":
      return `${frame} · ${object} · IoU ${signal.iou ?? "?"}`;
    case "robot_unsupported":
    case "keep_low_confidence":
    case "keep_mask_jump":
      return `${frame} · ${object} · ${signal.frames ?? 1}프레임`;
    default:
      return frame;
  }
}

/** The whole sentence behind an entry's short text (its title). */
function signalSentence(signal: Signal, names: Record<number, string>): string {
  const object = objectLabel(signal.object_id, names);
  const candidate = candidateLabel(
    signal.candidate_id,
    names,
    signal.object_id,
  );
  const words: Record<string, string> = {
    empty_mask: "남길 영역 없음",
    full_frame_mask: "화면 전체 선택",
    abrupt_area_change: "면적 급변",
    reentry: `재등장 추정 · ${candidate} 확인`,
    auto_selected: `자동 선택 · ${candidate} 확인`,
    object_gap: `${object} 누락 시작 · ${signal.missing_frames ?? 0}프레임 미감지`,
    candidate_fallback: `${object} · 고른 후보를 다시 찾지 못해 후보 영역에서 추적 시작`,
    chosen_missing_at_prompt: `${object} · 고른 후보 자리가 지시 프레임 결과에 절반도 없음${
      signal.candidate_ids?.length
        ? ` (${signal.candidate_ids.map(candidateTrackLabel).join(", ")})`
        : ""
    }`,
    object_not_found: `${object} · 어느 프레임에서도 찾지 못함`,
    anchor_mismatch: `${object} · 확정 마스크와 SAM 추적이 다름 (IoU ${signal.iou ?? "?"})`,
    robot_unsupported: `${object} · 로봇 렌더 대비 SAM 지지 부족 (핸드오버 추정, ${signal.frames ?? 1}프레임) 어두운 영역으로 채움`,
    keep_low_confidence: `${object} · YOLO 신뢰도 낮음 (${signal.frames ?? 1}프레임) 확인`,
    keep_mask_jump: `${object} · 앞 프레임과 남길 영역이 크게 다름 (${signal.frames ?? 1}프레임) 확인`,
  };
  return `프레임 ${signal.frame_index} · ${words[signal.reason] ?? signal.reason}`;
}

type Props = {
  preview: SegmentationPreviewResult;
  maxFrame: number;
  setFrameIndex: (frame: number) => void;
  approvalToken: string | null;
  /** Omitted when a shared panel approves every camera at once. */
  approvePreview?: () => Promise<void>;
  /** Batch review on screen: the `A` key approves too. */
  approveKey?: boolean;
  /** Saved object names by id, shown as "이름(번호)". */
  objectNames?: Record<number, string>;
};

export function PreviewReview({
  preview,
  maxFrame,
  setFrameIndex,
  approvalToken,
  approvePreview,
  approveKey = false,
  objectNames = {},
}: Props) {
  const [approving, setApproving] = useState(false);
  // Signal kinds opened past their first entries, for the preview on screen
  // only: another preview starts with every kind closed.
  const [openedFor, setOpenedFor] = useState<{
    id: string;
    reasons: string[];
  }>({ id: "", reasons: [] });
  const opened = openedFor.id === preview.preview_id ? openedFor.reasons : [];
  const inFlight = useRef(false);
  const approvable =
    !!approvePreview &&
    !approvalToken &&
    !preview.selection_required &&
    !preview.review_blocked;
  // One approval at a time, whether clicked or pressed.
  const approve = async () => {
    if (!approvePreview || inFlight.current) return;
    inFlight.current = true;
    setApproving(true);
    try {
      await approvePreview();
    } finally {
      inFlight.current = false;
      setApproving(false);
    }
  };
  const approveRef = useRef(approve);
  useEffect(() => {
    approveRef.current = approve;
  });
  const approveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!approveKey || !approvable) return;
    function onKey(event: KeyboardEvent) {
      if (reviewShortcut(event) !== "approve") return;
      // Scrolled away (to the list below): A would approve a video the
      // person does not see. The open item is the review editor sheet.
      const button = approveButton.current;
      const item = button?.closest("[data-review-editor]") ?? button;
      if (
        !item ||
        !rectOnScreen(item.getBoundingClientRect(), {
          width: window.innerWidth,
          height: window.innerHeight,
        })
      )
        return;
      event.preventDefault();
      void approveRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [approveKey, approvable]);
  return (
    <div className="segmentation-preview-review">
      {preview.selection_required && (
        <p className="workbench-live-message" role="alert">
          후보 선택 전입니다. 객체를 선택해 다시 렌더링하기 전에는 승인할 수
          없습니다.
        </p>
      )}
      {preview.warnings?.map((warning) => (
        <p key={warning} className="workbench-live-message" role="alert">
          검토 필요: {warning}
        </p>
      ))}
      {!!preview.review_signals?.length && (
        <div className="segmentation-review-signals">
          <strong>
            직접 확인할 프레임 {preview.review_signals.length}개 · 자동 품질
            신호 (모델 신뢰도 아님)
          </strong>
          <p>
            자동 처리 중 확인이 필요한 곳을 종류별로 모았습니다. 프레임을 누르면
            위의 프레임 그림과 결과 영상이 그 프레임으로 이동합니다. 신호가 없는
            곳도 케이블·포트·접촉 부위 누락과 깜빡임은 영상에서 확인하세요.
          </p>
          {reviewSignalGroups(preview.review_signals).map((group) => {
            const open = opened.includes(group.reason);
            const shown = signalsShownClosed(group.entries.length);
            const rest = group.entries.length - shown;
            return (
              <section
                key={group.reason}
                className="segmentation-review-signals__group"
                data-reason={group.reason}
              >
                <h4>
                  <b>
                    {group.label} {group.entries.length}
                  </b>
                  {group.meaning && <span>{group.meaning}</span>}
                </h4>
                <div>
                  {(open ? group.entries : group.entries.slice(0, shown)).map(
                    ({ key, signal }) => (
                      <button
                        key={key}
                        type="button"
                        className="workbench-button"
                        title={signalSentence(signal, objectNames)}
                        onClick={() =>
                          setFrameIndex(Math.min(maxFrame, signal.frame_index))
                        }
                      >
                        {signalShortText(signal, objectNames)}
                      </button>
                    ),
                  )}
                  {rest > 0 && (
                    <button
                      type="button"
                      className="workbench-button workbench-button--quiet segmentation-review-signals__more"
                      aria-expanded={open}
                      onClick={() =>
                        setOpenedFor({
                          id: preview.preview_id,
                          reasons: open
                            ? opened.filter((reason) => reason !== group.reason)
                            : [...opened, group.reason],
                        })
                      }
                    >
                      {open ? "접기" : `나머지 ${rest}개 보기`}
                    </button>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {preview.review_blocked && (
        <p className="workbench-live-message" role="alert">
          모든 프레임에 남길 영역이 없습니다. 보존 대상을 수정한 뒤 다시
          생성해야 합니다.
        </p>
      )}
      {approvePreview ? (
        // The approve area: the button, then what undoes an approval.
        <div className="segmentation-approve-row">
          <button
            ref={approveButton}
            type="button"
            className="workbench-button"
            data-approved={approvalToken ? "true" : undefined}
            disabled={!approvable || approving}
            aria-keyshortcuts={approveKey ? "A" : undefined}
            onClick={() => void approve()}
          >
            <LuBadgeCheck aria-hidden />{" "}
            {approvalToken
              ? "승인됨"
              : approving
                ? "승인 중…"
                : `이 미리보기 승인${approveKey ? " (A)" : ""}`}
          </button>
          {approvalToken && (
            <small>
              객체나 출력 설정을 바꾸면 승인이 풀리고 다시 승인해야 합니다.
            </small>
          )}
        </div>
      ) : (
        approvalToken && (
          <p className="segmentation-approved-state">
            <LuBadgeCheck aria-hidden /> 승인됨
          </p>
        )
      )}
    </div>
  );
}
