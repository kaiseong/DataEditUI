"use client";

import { forwardRef, useEffect, useRef } from "react";
import {
  sampleArtifactUrl,
  type SegmentationSampleResult,
} from "@/lib/segmentation-api";
import { candidateLabel } from "./support";

type CandidateRef = { sample_id: string; candidate_id: string };

type Props = {
  candidates: CandidateRef[];
  value: string;
  onChange: (candidateId: string) => void;
  candidateSample: SegmentationSampleResult | null;
  profileId: string;
  /** Bumped whenever a blocked canvas click asks for a choice; replays the cue. */
  attention: number;
  /** Candidate id -> a photo of it with its surroundings (the shown frame's candidates). */
  photos?: Record<string, string>;
  /** Object names shown in the labels ("이름(번호) · 후보 N"). */
  objectNames?: Record<number, string>;
};

function thumbnailName(
  ref: CandidateRef,
  sample: SegmentationSampleResult | null,
): string {
  const match =
    sample?.sample_id === ref.sample_id
      ? sample.candidates.find((item) => item.candidate_id === ref.candidate_id)
      : undefined;
  return match?.artifact_name ?? `candidate-${ref.candidate_id}.png`;
}

/** Which Instruction candidate Labeling points, boxes and brush refine. */
export const MemberPicker = forwardRef<HTMLDivElement, Props>(
  function MemberPicker(
    {
      candidates,
      value,
      onChange,
      candidateSample,
      profileId,
      attention,
      photos = {},
      objectNames = {},
    },
    ref,
  ) {
    const needsChoice = candidates.length > 1 && !value;
    // A blocked press on the frame asks for the choice: the picker comes into view.
    const box = useRef<HTMLDivElement | null>(null);
    const hold = (node: HTMLDivElement | null) => {
      box.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    };
    useEffect(() => {
      if (attention)
        box.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, [attention]);
    const thumbnail = (candidate: CandidateRef) => (
      // eslint-disable-next-line @next/next/no-img-element -- authenticated candidate artifact
      <img
        width={48}
        alt=""
        className="rounded-md"
        src={
          photos[candidate.candidate_id] ??
          sampleArtifactUrl(
            candidate.sample_id,
            thumbnailName(candidate, candidateSample),
            profileId,
          )
        }
        onError={(event) => {
          event.currentTarget.hidden = true;
        }}
      />
    );
    if (candidates.length === 1) {
      // A single candidate is always the one refined: nothing to press.
      const [only] = candidates;
      return (
        // One line: the picture, then the two lines of words.
        <div ref={hold} className="segmentation-member-picker" data-single>
          {thumbnail(only)}
          <p className="segmentation-member-picker__prompt">
            Labeling이 보정할 후보 · 후보가 하나라 고르지 않아도 됩니다
            <span className="segmentation-member-picker__only">
              {candidateLabel(only.candidate_id, objectNames)}
            </span>
          </p>
        </div>
      );
    }
    return (
      <div
        ref={hold}
        // Remount on each blocked click so the cue animation plays again.
        key={needsChoice ? `cue-${attention}` : "chosen"}
        role="radiogroup"
        aria-label="보정할 그룹 내 후보"
        className={`segmentation-member-picker${needsChoice ? " animate-pulse" : ""}`}
        data-needs-choice={needsChoice ? "true" : undefined}
      >
        <p className="segmentation-member-picker__prompt">
          {needsChoice ? (
            <strong>Labeling 전에 보정할 후보를 고르세요</strong>
          ) : (
            <span>Labeling이 보정할 후보</span>
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          {candidates.map((candidate) => (
            <button
              key={candidate.candidate_id}
              type="button"
              role="radio"
              aria-checked={candidate.candidate_id === value}
              onClick={() => onChange(candidate.candidate_id)}
              className="segmentation-member-picker__option"
            >
              {thumbnail(candidate)}
              {candidateLabel(candidate.candidate_id, objectNames)}
            </button>
          ))}
        </div>
      </div>
    );
  },
);
