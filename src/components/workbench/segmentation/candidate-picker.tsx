"use client";

import { useEffect, useState, type CSSProperties } from "react";
import {
  segmentationArtifactUrl,
  segmentationCandidateTintUrl,
  type SegmentationPreviewResult,
} from "@/lib/segmentation-api";
import type { SegmentationDraft } from "@/lib/segmentation-draft";
import { candidateLabel } from "./support";

type Props = {
  cacheSource: { preview: SegmentationPreviewResult; signature: string };
  draft: SegmentationDraft;
  editRender: (update: (draft: SegmentationDraft) => SegmentationDraft) => void;
  /** Saved object names by id, shown as "이름(번호)". */
  objectNames?: Record<number, string>;
};

/**
 * The camera frame's width / height, read from the candidates' whole-frame
 * masks (the first that loads); null until one does. The thumbnails are cut
 * to fit each candidate, so their tiles take this shape instead.
 */
function useFrameAspect(urls: string[]): number | null {
  const [aspect, setAspect] = useState<{ key: string; value: number } | null>(
    null,
  );
  const key = urls.join("\n");
  useEffect(() => {
    if (!key) return;
    let live = true;
    const tryFrom = (list: string[]) => {
      if (!list.length) return;
      const image = new Image();
      image.onload = () => {
        if (live && image.naturalHeight > 0)
          setAspect({ key, value: image.naturalWidth / image.naturalHeight });
      };
      image.onerror = () => {
        if (live) tryFrom(list.slice(1));
      };
      image.src = list[0];
    };
    tryFrom(key.split("\n").slice(0, 4));
    return () => {
      live = false;
    };
  }, [key]);
  return aspect?.key === key ? aspect.value : null;
}

export function CandidatePicker({
  cacheSource,
  draft,
  editRender,
  objectNames = {},
}: Props) {
  const candidates = cacheSource.preview.candidates ?? [];
  const removing = candidates.some(
    (candidate) => candidate.target === "replace",
  );
  const maskUrl = (candidate: (typeof candidates)[number]) =>
    segmentationArtifactUrl(
      cacheSource.preview.preview_id,
      candidate.artifact_name ?? `candidate-${candidate.candidate_id}.png`,
    );
  const aspect = useFrameAspect(candidates.map(maskUrl));
  return (
    <section
      className="segmentation-candidates"
      aria-label="보존할 객체 후보 선택"
      style={
        aspect ? ({ "--frame-aspect": aspect } as CSSProperties) : undefined
      }
    >
      <h3>보존할 객체를 직접 선택하세요</h3>
      <p>
        텍스트가 찾은 후보를 자동으로 합치지 않습니다. 원하는 객체를 선택하고
        저장된 마스크로 다시 렌더링하세요.
        {removing &&
          " 빨간 글씨는 제거할 객체의 후보입니다(고르면 그 영역을 제거합니다)."}
      </p>
      <div>
        {candidates.map((candidate) => (
          <label
            key={candidate.candidate_id}
            className="segmentation-candidate"
            data-target={candidate.target}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- same-origin preview thumbnail */}
            <img
              // The frame where the candidate is largest, with its surroundings.
              src={segmentationCandidateTintUrl(
                cacheSource.preview.preview_id,
                candidate.candidate_id,
                candidate.frame_index ?? 0,
              )}
              alt={`${candidateLabel(candidate.candidate_id, objectNames, candidate.object_id)}${candidate.target === "replace" ? " · 제거할 객체" : ""} 영역`}
              title={`프레임 ${candidate.frame_index ?? 0}`}
              onError={(event) => {
                // No tinted thumbnail from the server: the bare mask.
                const image = event.currentTarget;
                if (image.dataset.fallback) return;
                image.dataset.fallback = "mask";
                image.src = maskUrl(candidate);
              }}
            />
            <span>
              <input
                type="checkbox"
                checked={(draft.selected_candidate_ids ?? []).includes(
                  candidate.candidate_id,
                )}
                onChange={(event) =>
                  editRender((current) => ({
                    ...current,
                    selected_candidate_ids: event.target.checked
                      ? [
                          ...(current.selected_candidate_ids ?? []),
                          candidate.candidate_id,
                        ]
                      : (current.selected_candidate_ids ?? []).filter(
                          (id) => id !== candidate.candidate_id,
                        ),
                  }))
                }
              />{" "}
              <span className="segmentation-candidate__name">
                {candidateLabel(
                  candidate.candidate_id,
                  objectNames,
                  candidate.object_id,
                )}
                {candidate.target === "replace" ? " · 제거할 객체" : ""}
              </span>
              {candidate.auto_selected ? " · 자동 선택됨" : ""}
              {candidate.reentry
                ? " · 재등장 추정"
                : candidate.late_track
                  ? ` · 프레임 ${candidate.first_visible_frame ?? candidate.frame_index}부터 등장`
                  : ""}
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}
