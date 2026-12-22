"use client";

import { LuCheck, LuPlus } from "react-icons/lu";
import type {
  ConfirmedSegmentationObject,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import {
  objectCarry,
  objectChipFacts,
  type ObjectCarry,
} from "@/lib/segmentation-draft";

/** Whether the stale objects can be carried to the current source as they are. */
export type RebindCheck = {
  compatible: boolean;
  /** Why not (or what was compared), in words. */
  reason: string | null;
};

/** An object of another camera that can be brought here as a new object. */
export type ImportableObject = {
  label: string;
  object: ConfirmedSegmentationObject;
};

type Props = {
  workspace: SegmentationWorkspace | null;
  /** Reading the saved objects failed (the notice line says why). */
  loadFailed?: boolean;
  objectList: ConfirmedSegmentationObject[];
  objectId: number;
  editingObject: boolean;
  savingObject: boolean;
  newObjectId: number | undefined;
  beginObject: (id: number, item?: ConfirmedSegmentationObject) => void;
  persistObjects: (
    objects: ConfirmedSegmentationObject[],
    startNext?: boolean,
    allowStale?: boolean,
  ) => Promise<boolean>;
  /** Template editing: say which objects the batch carries to other episodes. */
  showCarry?: boolean;
  /** The saved objects' source changed: can they be used on it as they are? */
  rebindCheck?: RebindCheck | null;
  rebinding?: boolean;
  onRebind?: () => void;
  importable?: ImportableObject[];
  onImport?: (item: ImportableObject) => void;
};

export function isRobotBodyObject(item: ConfirmedSegmentationObject): boolean {
  return item.prompts.some((prompt) => prompt.source === "robot_body");
}

const CARRY_LABEL: Record<ObjectCarry, string> = {
  robot: "모든 에피소드",
  text: "다른 에피소드: Instruction으로 다시 찾기",
  fixed: "다른 에피소드: 고정 Box",
  episode: "이 에피소드 전용",
};

const CARRY_TITLE: Record<ObjectCarry, string> = {
  robot: "로봇 몸체 객체는 모든 에피소드에 그대로 적용됩니다.",
  text: "일괄 작업의 다른 에피소드에서는 이 Instruction으로 객체를 다시 찾습니다. 점·박스·브러시와 고른 후보는 이 에피소드에만 쓰입니다.",
  fixed:
    "고정 영역 객체는 모든 에피소드에서 같은 Box 안에서 찾습니다. 다른 점·브러시는 이 에피소드에만 쓰입니다.",
  episode:
    "점·박스·브러시만으로 만든 객체라 일괄 작업의 다른 에피소드에는 적용되지 않습니다. Instruction을 추가하거나, 고정 카메라라면 2단계에서 '같은 설치·화각'을 확인하면 좌표도 이어집니다. 이 설정은 묶음의 모든 카메라에 적용되므로 손목 카메라가 든 묶음에서는 켜지 마세요.",
};

/** What a saved object is made of, in a few words (read-only listing). */
function objectSummary(item: ConfirmedSegmentationObject): string {
  const text = item.prompts.find((prompt) => prompt.text.trim())?.text.trim();
  const points = item.prompts.reduce((sum, p) => sum + p.points.length, 0);
  const boxes = item.prompts.filter((p) => p.box).length;
  const strokes = item.corrections.length;
  const parts = [
    item.target === "protect" ? "남길 객체" : "제거할 객체",
    isRobotBodyObject(item) ? "로봇 몸체" : "",
    text ? `Instruction "${text}"` : "",
    points ? `점 ${points}개` : "",
    boxes ? `Box ${boxes}개` : "",
    strokes ? `브러시 ${strokes}개` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

export function ObjectChips({
  workspace,
  loadFailed = false,
  objectList,
  objectId,
  editingObject,
  savingObject,
  newObjectId,
  beginObject,
  persistObjects,
  showCarry = false,
  rebindCheck = null,
  rebinding = false,
  onRebind,
  importable = [],
  onImport,
}: Props) {
  const clearStale = (
    <button
      type="button"
      className="workbench-button"
      disabled={savingObject || rebinding}
      onClick={() => {
        if (
          window.confirm(
            "이 영상에 저장된 객체를 모두 비우고 새로 시작할까요? 비우기 전 객체는 서버 기록에만 남고 화면에서는 다시 불러올 수 없습니다.",
          )
        ) {
          void persistObjects([], true, true);
        }
      }}
    >
      저장된 객체 비우고 새로 시작
    </button>
  );
  const episodeOnly = showCarry
    ? objectList.filter((item) => objectCarry(item) === "episode").length
    : 0;
  return (
    <>
      {workspace?.stale && (
        <div role="alert" className="segmentation-edit-notice" data-tone="warn">
          <strong>
            원본 메타정보(meta/info.json)가 저장 뒤에 바뀌었습니다.
          </strong>{" "}
          아래 객체 {workspace.objects.length}개는 확인 전까지 실행하지
          않습니다.
          {workspace.objects.length > 0 && (
            <ul className="segmentation-stale-objects">
              {workspace.objects.map((item) => (
                <li key={item.object_id}>
                  <b>{item.name}</b> (객체 {item.object_id}) ·{" "}
                  {objectSummary(item)}
                </li>
              ))}
            </ul>
          )}
          {rebindCheck === null ? (
            <p role="status">이 에피소드·카메라 영상이 그대로인지 확인 중…</p>
          ) : rebindCheck.compatible ? (
            <p>
              이 에피소드·카메라의 영상 파일·구간·프레임 수는 저장 때와
              같습니다. 객체를 그대로 현재 원본에서 계속 쓸 수 있습니다.
            </p>
          ) : (
            <p>{rebindCheck.reason}</p>
          )}
          <div className="segmentation-edit-notice__actions">
            {rebindCheck?.compatible && (
              <button
                type="button"
                className="workbench-button workbench-button--primary"
                disabled={savingObject || rebinding || !onRebind}
                onClick={onRebind}
              >
                {rebinding ? "다시 묶는 중…" : "현재 원본에서 계속 쓰기"}
              </button>
            )}
            {rebindCheck && !rebindCheck.compatible ? (
              clearStale
            ) : (
              <details>
                <summary>다른 방법</summary>
                {clearStale}
              </details>
            )}
          </div>
        </div>
      )}
      <div
        role="group"
        aria-label="저장된 객체 선택"
        className="segmentation-object-chips"
      >
        {!workspace &&
          (loadFailed ? (
            // Not "loading" any more: the link under
            // the object buttons reads them again.
            <span className="segmentation-warning">
              객체 설정을 불러오지 못했습니다. 아래 「서버에 저장된 객체 다시
              불러오기」로 다시 읽으세요.
            </span>
          ) : (
            <span role="status" className="segmentation-note">
              객체 설정 불러오는 중…
            </span>
          ))}
        {workspace &&
          objectList.map((item) => {
            const carry = showCarry ? objectCarry(item) : null;
            const robot = isRobotBodyObject(item);
            const facts = objectChipFacts(item);
            return (
              // The chosen chip is the selected recipe (aria-pressed).
              <button
                key={item.object_id}
                className="workbench-button segmentation-object-chip"
                aria-pressed={editingObject && objectId === item.object_id}
                title={[
                  item.name,
                  objectSummary(item),
                  carry ? CARRY_TITLE[carry] : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                disabled={savingObject}
                // Held while the open object has unsaved edits (save and go on / go on / stay).
                data-leaves-object-edit
                onClick={() => beginObject(item.object_id, item)}
              >
                <span className="segmentation-object-chip__name">
                  <i
                    className="segmentation-kind"
                    data-kind={item.target}
                    aria-hidden
                  />
                  <span className="segmentation-object-chip__label">
                    {item.name}
                    {robot ? " · 상태 기반" : ""}
                  </span>
                </span>
                <small className="segmentation-object-chip__facts">
                  {item.target === "protect" ? "남김" : "제거"}
                  {robot ? "" : ` · 힌트 ${facts.hintFrames}프레임`}
                  {facts.confirmedMask ? " · 확정 마스크" : ""}
                  {carry && (
                    <span className="segmentation-carry" data-carry={carry}>
                      {" · "}
                      {CARRY_LABEL[carry]}
                    </span>
                  )}
                </small>
                <LuCheck
                  className="segmentation-object-chip__check"
                  aria-hidden
                />
              </button>
            );
          })}
        <button
          className="workbench-button"
          disabled={!workspace || savingObject || newObjectId === undefined}
          data-leaves-object-edit
          onClick={() => {
            if (newObjectId !== undefined) beginObject(newObjectId);
          }}
        >
          {/* The drawn plus; the name keeps its "+ " for screen readers (not
              a span: the frame's point marks are found as span "+"). */}
          <LuPlus aria-hidden />
          <b className="sr-only">+ </b>
          객체 추가
        </button>
        {workspace && !workspace.stale && importable.length > 0 && onImport && (
          <label className="segmentation-import-object">
            다른 카메라 객체 가져오기
            <select
              value=""
              disabled={savingObject || newObjectId === undefined}
              data-leaves-object-edit
              onChange={(event) => {
                const item = importable[Number(event.target.value)];
                if (item) onImport(item);
              }}
            >
              <option value="">선택…</option>
              {importable.map((item, index) => (
                <option key={`${item.label}:${index}`} value={index}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {episodeOnly > 0 && (
        <p className="segmentation-carry-note" role="note">
          &apos;이 에피소드 전용&apos; 객체 {episodeOnly}개는 점·박스·브러시만
          있어 일괄 작업의 다른 에피소드에는 적용되지 않습니다. Instruction을
          추가하거나, 고정 카메라만 든 묶음이면 2단계에서 &apos;같은
          설치·화각&apos;을 확인하세요.
        </p>
      )}
    </>
  );
}
