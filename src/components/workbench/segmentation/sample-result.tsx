"use client";

import type { Ref } from "react";
import { LuCheck } from "react-icons/lu";
import {
  sampleArtifactUrl,
  type SegmentationSampleResult,
} from "@/lib/segmentation-api";
import { candidateLabel, objectLabel } from "./support";

type Props = {
  sample: SegmentationSampleResult;
  profileId: string;
  sampleView: string;
  setSampleView: (view: string) => void;
  /** Names of the objects in this video, for the confirm buttons. */
  objectNames?: Record<number, string>;
  /** Confirm an object's mask on this frame as the mask its runs start from. */
  onConfirm?: (objectId: number) => void;
  confirming?: number | null;
  /** Objects whose mask was confirmed from this sample (their button says so). */
  confirmedIds?: readonly number[];
  /** The picture and its view buttons stand beside the frame
   * (SampleBesidePicture): they are left out here. */
  pictureBeside?: boolean;
};

const VIEWS = [
  ["original.png", "원본"],
  ["mask.png", "마스크"],
  ["composite.png", "합성"],
] as const;

/** What a view of the sample shows, in the words of its button. */
export function sampleViewName(
  view: string,
  sample: SegmentationSampleResult,
  objectNames: Record<number, string> = {},
): string {
  const fixed = VIEWS.find(([name]) => name === view);
  if (fixed) return fixed[1];
  const object = /^object-(\d+)\.png$/.exec(view);
  if (object) return `${objectLabel(Number(object[1]), objectNames)} 마스크`;
  const candidate = sample.candidates.find((c) => c.artifact_name === view);
  if (candidate)
    return candidateLabel(
      candidate.candidate_id,
      objectNames,
      candidate.object_id,
    );
  return view;
}

/** The sample's three view buttons. */
function SampleViewButtons({
  sampleView,
  setSampleView,
}: Pick<Props, "sampleView" | "setSampleView">) {
  return (
    <>
      {VIEWS.map(([name, label]) => (
        <button
          key={name}
          type="button"
          className="workbench-button"
          aria-pressed={sampleView === name}
          onClick={() => setSampleView(name)}
        >
          {label}
        </button>
      ))}
    </>
  );
}

/**
 * The sample's picture beside the frame: in a well like the frame's, its top
 * level with the frame's, the view buttons and a caption naming the frame and
 * the view under it. The editor places the box (use-sample-beside.ts); `width`
 * is the picture's own width.
 */
export function SampleBesidePicture({
  sample,
  profileId,
  sampleView,
  setSampleView,
  objectNames = {},
  frameIndex,
  width,
  controlsRef,
}: Pick<
  Props,
  "sample" | "profileId" | "sampleView" | "setSampleView" | "objectNames"
> & {
  /** The frame on screen: the caption says when it is not the sample's. */
  frameIndex: number;
  width: number;
  controlsRef?: Ref<HTMLDivElement>;
}) {
  const frame = sample.source_frame_index;
  const caption =
    frame === frameIndex
      ? `프레임 ${frame} 샘플 · ${sampleViewName(sampleView, sample, objectNames)}`
      : `프레임 ${frame} 샘플 · 지금 프레임 ${frameIndex}과 다름`;
  return (
    <>
      <div className="segmentation-sample-beside__well" data-media-well>
        {/* eslint-disable-next-line @next/next/no-img-element -- immutable sample artifact */}
        <img
          className="segmentation-sample-picture"
          style={{ width }}
          src={sampleArtifactUrl(sample.sample_id, sampleView, profileId)}
          alt="현재 프레임 분할 샘플"
        />
      </div>
      <div className="segmentation-sample-beside__controls" ref={controlsRef}>
        <SampleViewButtons
          sampleView={sampleView}
          setSampleView={setSampleView}
        />
        <span className="segmentation-sample-beside__caption" title={caption}>
          {caption}
        </span>
      </div>
    </>
  );
}

export function SampleResult({
  sample,
  profileId,
  sampleView,
  setSampleView,
  objectNames = {},
  onConfirm,
  confirming = null,
  confirmedIds = [],
  pictureBeside = false,
}: Props) {
  const robotIds = new Set(
    (sample.robot_objects ?? []).map((item) => item.object_id),
  );
  const confirmable = Object.entries(sample.object_masks ?? {})
    .map(([id, area]) => [Number(id), area] as const)
    .filter(([id, area]) => area > 0 && !robotIds.has(id))
    .sort(([left], [right]) => left - right);
  const robots = (sample.robot_objects ?? []).filter(
    (item) => item.area_pixels > 0,
  );
  const robotsMissing = (sample.robot_objects ?? []).filter(
    (item) => item.area_pixels === 0,
  );
  return (
    <section aria-label="샘플 이미지 결과">
      <p className="text-xs text-slate-400">
        프레임 {sample.source_frame_index} 샘플 · 영상 승인·내보내기에는
        사용되지 않습니다.
      </p>
      {!!sample.omitted_objects?.length && (
        <p className="workbench-live-message" role="status">
          {sample.omitted_objects
            .map((id) => objectLabel(id, objectNames))
            .join(", ")}
          는 다른 프레임에서 지정되어 이 샘플에 포함되지 않습니다. 에피소드 적용
          결과를 재생해 확인하세요.
        </p>
      )}
      {!!sample.missing_objects?.length && (
        <p className="workbench-live-message" role="alert">
          {sample.missing_objects
            .map((id) => objectLabel(id, objectNames))
            .join(", ")}
          를 이 프레임에서 찾지 못했습니다. 힌트를 보정하거나 그대로 진행할 수
          있습니다.
        </p>
      )}
      {!pictureBeside && (
        <>
          <div className="my-2 flex flex-wrap gap-2">
            <SampleViewButtons
              sampleView={sampleView}
              setSampleView={setSampleView}
            />
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element -- immutable sample artifact */}
          <img
            className="segmentation-sample-picture"
            src={sampleArtifactUrl(sample.sample_id, sampleView, profileId)}
            alt="현재 프레임 분할 샘플"
          />
        </>
      )}
      {!!robotsMissing.length && (
        <p className="workbench-live-message" role="alert">
          로봇 몸체 객체{" "}
          {robotsMissing.map((item) => item.object_id).join(", ")}의 마스크가 이
          프레임에서 비어 있습니다. 카메라 역할과 캘리브레이션을 확인하세요.
        </p>
      )}
      {!!robots.length && (
        <div
          className="my-2 space-y-1"
          role="group"
          aria-label="이 프레임의 로봇 몸체 마스크"
        >
          <p className="text-xs text-slate-400">
            로봇 몸체는 관절 상태로 만든 마스크라 확정이 필요 없습니다. 에피소드
            적용에서도 같은 방식으로 매 프레임 만들어집니다.
          </p>
          {robots.map((item) => (
            <div
              key={item.object_id}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="text-xs text-slate-200">
                {objectLabel(item.object_id, objectNames)} · 상태 기반 ·{" "}
                {item.area_pixels}px
                {typeof item.sam_support === "number"
                  ? ` · SAM 지지 ${item.sam_support.toFixed(2)}`
                  : ""}
                {item.dark_fallback ? " · 어두운 영역 보완" : ""}
                {item.big_unsupported ? " · 렌더 대비 SAM 지지 부족" : ""}
              </span>
              <button
                type="button"
                className="workbench-button"
                aria-pressed={sampleView === `object-${item.object_id}.png`}
                onClick={() => setSampleView(`object-${item.object_id}.png`)}
              >
                마스크 보기
              </button>
            </div>
          ))}
        </div>
      )}
      {onConfirm && !!confirmable.length && (
        <div
          className="my-2 space-y-1"
          role="group"
          aria-label="이 프레임의 객체 마스크 확정"
        >
          <p className="text-xs text-slate-400">
            맞게 잡힌 객체는 확정하세요. 에피소드에 적용할 때 이 마스크에서
            추적을 시작합니다.
          </p>
          {confirmable.map(([objectId, area]) => (
            <div key={objectId} className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-200">
                {objectLabel(objectId, objectNames)} · {area}px
              </span>
              <button
                type="button"
                className="workbench-button"
                aria-pressed={sampleView === `object-${objectId}.png`}
                onClick={() => setSampleView(`object-${objectId}.png`)}
              >
                마스크 보기
              </button>
              {confirmedIds.includes(objectId) ? (
                // Done is a state, not a button that cannot be pressed.
                <span className="segmentation-approved-chip" role="status">
                  <LuCheck aria-hidden /> 확정됨
                </span>
              ) : (
                <button
                  type="button"
                  className="workbench-button"
                  disabled={confirming !== null}
                  onClick={() => onConfirm(objectId)}
                >
                  {confirming === objectId
                    ? "확정 중…"
                    : `프레임 ${sample.source_frame_index}에서 이 마스크로 확정`}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {sample.candidates.map((candidate) => (
          <button
            key={candidate.candidate_id}
            className="workbench-button"
            aria-pressed={sampleView === candidate.artifact_name}
            onClick={() => setSampleView(candidate.artifact_name)}
          >
            {candidateLabel(
              candidate.candidate_id,
              objectNames,
              candidate.object_id,
            )}{" "}
            확인
          </button>
        ))}
      </div>
    </section>
  );
}
