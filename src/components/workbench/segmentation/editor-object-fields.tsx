"use client";

import { useId, useState, type Dispatch, type SetStateAction } from "react";
import { LuCheck } from "react-icons/lu";
import type {
  SegmentationAutoSelect,
  SegmentationPrompt,
  SegmentationTarget,
  SegmentationTracking,
} from "@/lib/segmentation-api";
import {
  objectAutoSelect,
  objectTracking,
  setObjectAutoSelect,
  setObjectTarget,
  setObjectTracking,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { EditDraft } from "./editor-support";

type Props = {
  objectName: string;
  editingObject: boolean;
  savingObject: boolean;
  setObjectName: Dispatch<SetStateAction<string>>;
  editable: boolean;
  objectId: number;
  target: SegmentationTarget;
  setObjectTargets: Dispatch<
    SetStateAction<Record<number, SegmentationTarget>>
  >;
  editDraft: EditDraft;
  keepObject: boolean;
  robotObject: boolean;
  fixedWithoutBox: boolean;
};

/** The object being edited: its name beside keep or remove, then what must be read before saving. */
export function EditorObjectFields({
  objectName,
  editingObject,
  savingObject,
  setObjectName,
  editable,
  objectId,
  target,
  setObjectTargets,
  editDraft,
  keepObject,
  robotObject,
  fixedWithoutBox,
}: Props) {
  // A robot body or YOLO keep object is managed elsewhere: its name and kind
  // never save, so they cannot be changed here.
  const engineNoteId = useId();
  return (
    <>
      <div className="segmentation-object-form__head">
        <label className="segmentation-field">
          객체 이름
          <input
            className="workbench-input w-full"
            value={objectName}
            disabled={!editingObject || savingObject || robotObject}
            aria-describedby={robotObject ? engineNoteId : undefined}
            onChange={(event) => setObjectName(event.target.value)}
          />
        </label>
        <fieldset
          className="segmentation-object-kind"
          disabled={!editable || robotObject}
          aria-describedby={robotObject ? engineNoteId : undefined}
        >
          <legend>
            객체 {objectId} ·{" "}
            {target === "protect" ? "남길 객체" : "제거할 객체"}
          </legend>
          {/* One switch (the segmented recipe); the choice is aria-pressed. */}
          <div className="library-source-tabs segmentation-object-kind__switch">
            {(["protect", "replace"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={target === value}
                onClick={() => {
                  setObjectTargets((current) => ({
                    ...current,
                    [objectId]: value,
                  }));
                  editDraft((current) =>
                    setObjectTarget(current, objectId, value),
                  );
                }}
              >
                <i
                  className="segmentation-kind"
                  data-kind={value}
                  aria-hidden
                />
                {value === "protect" ? "남길 객체" : "제거할 객체"}
                <LuCheck aria-hidden />
              </button>
            ))}
          </div>
        </fieldset>
      </div>
      {keepObject && (
        <p id={engineNoteId} className="segmentation-note" role="status">
          YOLO 보존 모델 객체: 학습한 모델이 매 프레임 남길 영역을 예측합니다.
          이름과 종류는 바꿀 수 없습니다. 틀린 곳은 남길·제거할 객체를 더해 고친
          뒤 승인하면 다음 학습에 들어갑니다.
        </p>
      )}
      {robotObject && !keepObject && (
        <p id={engineNoteId} className="segmentation-note" role="status">
          관절 상태로 만드는 마스크입니다. 이름과 종류는 바꿀 수 없고, 켜고
          끄기는 위의 &apos;로봇 몸체 마스크 포함&apos;에서 합니다.
        </p>
      )}
      {/* Why saving is held: outside the folded fields, always in view. */}
      {fixedWithoutBox && (
        <p className="segmentation-warning" role="status">
          고정 영역은 Labeling의 Box로 정합니다. 찾을 영역에 Box를 그리세요.
          Instruction이 있으면 Box 안의 탐지만, 없으면 Box 안의 물체를
          따라갑니다.
        </p>
      )}
    </>
  );
}

type AdvancedProps = {
  editable: boolean;
  objectId: number;
  editDraft: EditDraft;
  draft: SegmentationDraft;
  instructionPrompt: SegmentationPrompt;
  fixedWithoutBox: boolean;
};

/**
 * 추적 방식 and 다른 에피소드의 후보 선택, folded at the end of the totals line
 * (set once per object, mostly left at the default). It opens by itself
 * when 고정 영역 has no Box yet: the one state of these fields that holds the
 * save and shows a warning.
 */
export function EditorObjectAdvanced({
  editable,
  objectId,
  editDraft,
  draft,
  instructionPrompt,
  fixedWithoutBox,
}: AdvancedProps) {
  const [open, setOpen] = useState(fixedWithoutBox);
  const [held, setHeld] = useState(fixedWithoutBox);
  if (held !== fixedWithoutBox) {
    setHeld(fixedWithoutBox);
    if (fixedWithoutBox) setOpen(true);
  }
  return (
    <details
      className="segmentation-disclosure segmentation-object-advanced"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>고급: 추적 방식 · 후보 선택</summary>
      <fieldset
        className="segmentation-object-advanced__fields"
        disabled={!editable}
      >
        <label className="segmentation-field">
          추적 방식
          <select
            className="workbench-input w-full"
            value={
              // "in_out" is what the default does with an Instruction.
              objectTracking(draft, objectId) === "in_out"
                ? ""
                : (objectTracking(draft, objectId) ?? "")
            }
            onChange={(event) =>
              editDraft((current) =>
                setObjectTracking(
                  current,
                  objectId,
                  (event.target.value || null) as SegmentationTracking | null,
                ),
              )
            }
          >
            <option value="">
              기본 · Instruction으로 추적, 끊어지면 다시 찾기
            </option>
            <option value="continuous">
              연속 추적 · 확정 마스크에서 추적만
            </option>
            <option value="fixed">
              고정 영역 · 모든 에피소드·프레임에서 Box 안에서만 찾기
            </option>
          </select>
        </label>
        {!!instructionPrompt.text.trim() && (
          <label className="segmentation-field">
            다른 에피소드의 후보 선택
            <select
              className="workbench-input w-full"
              value={objectAutoSelect(draft, objectId) ?? ""}
              onChange={(event) =>
                editDraft((current) =>
                  setObjectAutoSelect(
                    current,
                    objectId,
                    (event.target.value ||
                      null) as SegmentationAutoSelect | null,
                  ),
                )
              }
            >
              <option value="">
                직접 선택 · 후보가 여럿이면 검토에서 고르기
              </option>
              <option value="best">자동 · 가장 확실한 하나와 그 재등장</option>
              <option value="all">
                자동 · 그럴듯한 후보 모두 (같은 종류가 여러 개)
              </option>
            </select>
            <span className="segmentation-field__help">
              화면의 40%를 넘게 덮거나 3프레임 미만인 후보는 제외합니다. 자동
              선택은 검토 신호로 표시됩니다.
            </span>
          </label>
        )}
      </fieldset>
    </details>
  );
}
