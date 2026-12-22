"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuCheck } from "react-icons/lu";
import {
  attachSegmentationBatchPreview,
  batchItemPreviewKey,
  createSegmentationPreview,
  getSegmentationBatch,
  getSegmentationConfirmQueue,
  type SegmentationBatch,
  type SegmentationConfirmQueue,
  type SegmentationSpec,
} from "@/lib/segmentation-api";
import {
  confirmQueueShortcut,
  confirmQueueCounts,
  confirmQueueLive,
  confirmQueueProgress,
  describeVisibility,
  flattenConfirmQueue,
  mergeConfirmQueue,
  mergeSelection,
  planBack,
  planConfirm,
  planSkip,
  readConfirmQueueState,
  revisitSkipped,
  toggleCandidate,
  writeConfirmQueueState,
  type ConfirmQueueState,
  type ConfirmSend,
} from "@/lib/segmentation-confirm-queue";
import { cameraLabel } from "@/lib/segmentation-draft";
import {
  candidateLabel,
  candidateTrackLabel,
  objectDisplayNames,
  objectLabel,
} from "./support";

type Props = {
  batch: SegmentationBatch;
  profileId: string;
  busy: boolean;
  /**
   * False while the queue is not on screen or the review editor is open: its
   * keyboard shortcuts are off.
   */
  active: boolean;
  /** The batch after a new preview was bound to an episode. */
  onBatch: (batch: SegmentationBatch, itemId: string) => void;
  /** Open the episode in the full editor (candidates all wrong, needs a confirmed mask). */
  onOpenItem: (itemId: string) => void;
  onMessage: (text: string | null) => void;
  /** A request failed: said as a failure (an alert), not as a notice. */
  onFailure: (text: string) => void;
};

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const RENDERING = new Set(["pending", "queued", "running"]);

/**
 * One decision at a time: an object of an episode·camera whose text proposals
 * could not be chosen automatically. Click the right candidate(s), confirm, and
 * the episode is re-rendered from its stored masks (no SAM run); when every
 * pending object of the episode has been decided the new preview is bound.
 *
 * The place in the queue, skips and held choices are kept for this tab per
 * batch (mount it with `key={batch.id}`): reloads keep the cursor, skipped
 * objects wait at the end, and the total counts every object seen.
 */
export function ConfirmQueue({
  batch,
  profileId,
  busy,
  active,
  onBatch,
  onOpenItem,
  onMessage,
  onFailure,
}: Props) {
  const [queue, setQueue] = useState<SegmentationConfirmQueue | null>(null);
  const [loading, setLoading] = useState(false);
  const [state, setState] = useState<ConfirmQueueState>(() =>
    readConfirmQueueState(batch.id),
  );
  // The choice for one object on one preview; another object or preview starts empty.
  const [choice, setChoice] = useState<{ tag: string; ids: string[] }>({
    tag: "",
    ids: [],
  });
  const [working, setWorking] = useState(false);
  const previewIds = batch.items.map((item) => item.preview_id).join(",");

  useEffect(() => {
    writeConfirmQueueState(batch.id, state);
  }, [batch.id, state]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getSegmentationConfirmQueue(batch.id, profileId);
      setQueue(next);
      setState((current) =>
        mergeConfirmQueue(current, confirmQueueLive(flattenConfirmQueue(next))),
      );
    } catch (error) {
      onFailure(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [batch.id, profileId, onFailure]);

  useEffect(() => {
    void load();
    // reload when any episode gets a new preview (previewIds changes)
  }, [load, previewIds]);

  const live = useMemo(
    () => confirmQueueLive(flattenConfirmQueue(queue)),
    [queue],
  );
  const current =
    state.cursor === null ? null : (live.get(state.cursor) ?? null);
  const tag = current ? `${state.cursor}@${current.item.preview_id}` : "";
  // "이름(번호)" for the object; its Instruction words when it has no name.
  const names = current
    ? objectDisplayNames([
        {
          object_id: current.object.object_id,
          name: current.object.name,
          prompts: [{ text: current.object.text }],
        },
      ])
    : {};
  const chosen = choice.tag === tag ? choice.ids : [];
  const setChosen = (update: (ids: string[]) => string[]) =>
    setChoice({ tag, ids: update(chosen) });
  const counts = confirmQueueCounts(
    state,
    live,
    new Set(
      batch.items
        .filter((item) => RENDERING.has(item.job_status))
        .map((item) => item.id),
    ),
  );
  const held = current
    ? Object.entries(state.decisions).filter(
        ([key, decision]) =>
          !decision.sent && key.startsWith(`${current.item.item_id}:`),
      ).length
    : 0;
  const back = planBack(state, live);

  /** The episode's choices as a new preview bound to it; the batch after that. */
  async function submit(send: ConfirmSend): Promise<SegmentationBatch> {
    const { itemId, previewId, ids } = send;
    const item = batch.items.find((entry) => entry.id === itemId);
    // Summary polls carry no specs: read the item's from the full batch.
    const spec =
      item?.spec ??
      (await getSegmentationBatch(batch.id, profileId)).items.find(
        (entry) => entry.id === itemId,
      )?.spec;
    if (!spec) throw new Error("이 에피소드의 작업 설정을 읽지 못했습니다.");
    const job = await createSegmentationPreview(
      profileId,
      batchItemPreviewKey(batch.id, itemId),
      {
        ...(spec as SegmentationSpec),
        selected_candidate_ids: mergeSelection(
          spec.selected_candidate_ids,
          ids,
        ),
        source_preview_id: previewId,
      },
    );
    return attachSegmentationBatchPreview(batch.id, itemId, profileId, job.id);
  }

  /** Apply a confirm or skip; an episode's choices go out first and a failure keeps the place. */
  async function apply(
    plan: { state: ConfirmQueueState; send: ConfirmSend | null } | null,
  ) {
    if (!plan || !current) return;
    if (!plan.send) {
      setState(plan.state);
      return;
    }
    const { episode_index, video_key } = current.item;
    setWorking(true);
    try {
      const next = await submit(plan.send);
      // Kept before the batch goes up: the queue leaves the screen when this
      // was the last episode with candidates to choose, and its state with it.
      writeConfirmQueueState(batch.id, plan.state);
      setState(plan.state);
      onBatch(next, plan.send.itemId);
      onMessage(
        `Episode ${episode_index} · ${cameraLabel(video_key)}: 후보 ${plan.send.ids.length}개로 다시 렌더링합니다 (SAM 재실행 없음).`,
      );
    } catch (error) {
      onFailure(errorMessage(error));
    } finally {
      setWorking(false);
    }
  }

  function confirm() {
    if (!current || working) return;
    if (!chosen.length) {
      onMessage("후보를 하나 이상 고르거나 건너뛰세요.");
      return;
    }
    void apply(planConfirm(state, live, chosen));
  }

  function skip() {
    if (!current || working) return;
    void apply(planSkip(state, live));
  }

  function goBack() {
    if (working || !back) return;
    if ("blocked" in back) {
      onMessage(back.blocked);
      return;
    }
    const entry = back.state.cursor ? live.get(back.state.cursor) : undefined;
    setState(back.state);
    if (entry)
      setChoice({
        tag: `${back.state.cursor}@${entry.item.preview_id}`,
        ids: back.chosen,
      });
  }

  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!active || !current) return;
      const shortcut = confirmQueueShortcut(
        event,
        event.target instanceof HTMLElement ? event.target : null,
      );
      if (!shortcut) return;
      if (shortcut.kind === "candidate") {
        const candidate = current.object.candidates[shortcut.index];
        if (!candidate) return;
        event.preventDefault();
        setChosen((ids) => toggleCandidate(ids, candidate.candidate_id));
        // The candidate grid scrolls on its own: show the card the key chose.
        sectionRef.current
          ?.querySelectorAll<HTMLElement>(".segmentation-confirm-card")
          [shortcut.index]?.scrollIntoView({ block: "nearest" });
        return;
      }
      event.preventDefault();
      if (shortcut.kind === "confirm") confirm();
      else if (shortcut.kind === "skip") skip();
      else goBack();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handlers read the latest state through closures rebuilt per render
  }, [active, current, chosen, state, live, working]);

  if (loading && !queue) {
    return (
      <section className="segmentation-confirm-queue" aria-label="확인 큐">
        <p>확인할 객체를 모으는 중…</p>
      </section>
    );
  }
  const backButton = (
    <button
      className="workbench-button"
      onClick={goBack}
      disabled={busy || working || !back || "blocked" in back}
      title={back && "blocked" in back ? back.blocked : undefined}
    >
      이전 <kbd>B</kbd>
    </button>
  );
  if (!current) {
    const skippedLive = state.skipped.filter((key) => live.has(key)).length;
    return (
      <section className="segmentation-confirm-queue" aria-label="확인 큐">
        <header>
          <div className="segmentation-confirm-queue__title">
            <strong>확인 큐</strong>
            {state.order.length > 0 && (
              <span role="status">{confirmQueueProgress(counts)}</span>
            )}
          </div>
          <span>
            {state.order.length === 0
              ? "후보 선택이 필요한 객체가 없습니다."
              : skippedLive > 0
                ? `남은 객체를 모두 봤습니다. 건너뛴 ${skippedLive}개는 다시 보거나 편집기에서 처리하세요.`
                : "이 묶음의 확인을 모두 마쳤습니다. 다시 렌더링된 에피소드는 완료되면 검토 대기로 돌아옵니다."}
          </span>
        </header>
        {(skippedLive > 0 || back) && (
          <div className="segmentation-confirm-actions">
            {skippedLive > 0 && (
              <button
                className="workbench-button workbench-button--primary"
                onClick={() => setState(revisitSkipped(state, live))}
                disabled={busy || working}
              >
                건너뛴 {skippedLive}개 다시 보기
              </button>
            )}
            {back && backButton}
          </div>
        )}
      </section>
    );
  }
  return (
    <section
      ref={sectionRef}
      className="segmentation-confirm-queue"
      aria-label="확인 큐"
      tabIndex={-1}
      onMouseDown={(event) => {
        // A mouse click leaves focus on the queue, not on the clicked card or
        // button, so Enter still confirms; a Tab-focused button keeps its own
        // Enter.
        if (!(event.target as HTMLElement).closest("button")) return;
        event.preventDefault();
        sectionRef.current?.focus({ preventScroll: true });
      }}
    >
      <header>
        <div className="segmentation-confirm-queue__title">
          <strong>확인 큐</strong>
          <span role="status">{confirmQueueProgress(counts)}</span>
        </div>
        <h3>
          {current.object.name?.trim()
            ? objectLabel(current.object.object_id, names)
            : current.object.text
              ? `“${current.object.text}”`
              : `객체 ${current.object.object_id}`}
          {current.object.name?.trim() && current.object.text ? (
            <small>“{current.object.text}”</small>
          ) : current.object.text ? (
            <small>객체 {current.object.object_id}</small>
          ) : null}
        </h3>
        <p className="segmentation-confirm-queue__where">
          Episode {current.item.episode_index} ·{" "}
          {cameraLabel(current.item.video_key)}
        </p>
      </header>
      <p>
        이 객체에 해당하는 후보를 모두 고른 뒤 확정하세요. 숫자 키로 고르고
        Enter로 확정, S로 건너뛰고 B로 이전 객체로 돌아갑니다(Tab으로 버튼을
        고른 상태에서는 Enter가 그 버튼을 누릅니다). 건너뛴 객체는 끝에 다시 볼
        수 있습니다. 맞는 후보가 없으면 편집기에서 확정 마스크를 찍으세요.
        {current.object.candidates.length > 9 &&
          " 10번째 후보부터는 숫자 키가 없으니 Tab으로 옮겨 Enter로 고르세요."}
      </p>
      <div className="segmentation-confirm-grid" role="group" aria-label="후보">
        {current.object.candidates.map((candidate, index) => {
          const selected = chosen.includes(candidate.candidate_id);
          return (
            <button
              type="button"
              key={candidate.candidate_id}
              className="segmentation-confirm-card"
              aria-pressed={selected}
              onClick={() =>
                setChosen((ids) => toggleCandidate(ids, candidate.candidate_id))
              }
              disabled={working}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- same-origin preview thumbnail */}
              <img
                data-media-well
                src={candidate.thumbnail}
                alt={`${candidateLabel(candidate.candidate_id, names, current.object.object_id)}, 프레임 ${candidate.frame_index}`}
                loading="lazy"
              />
              {index < 9 && (
                <span className="segmentation-confirm-card__key" aria-hidden>
                  {index + 1}
                </span>
              )}
              {selected && (
                <span className="segmentation-confirm-card__check" aria-hidden>
                  <LuCheck />
                </span>
              )}
              {/* The object is named in the heading: a card names its track. */}
              <strong>
                {candidate.detection_score != null
                  ? `점수 ${candidate.detection_score.toFixed(2)}`
                  : candidateTrackLabel(candidate.candidate_id)}
              </strong>
              <small>
                {describeVisibility(
                  candidate.visible_ranges,
                  current.item.frame_count,
                )}{" "}
                · 프레임 {candidate.frame_index}에서 가장 큼
                {candidate.reentry
                  ? " · 재등장 추정"
                  : candidate.late_track
                    ? ` · ${candidate.first_visible_frame ?? candidate.frame_index}프레임부터 등장`
                    : ""}
                {candidate.detection_score != null
                  ? ` · ${candidateTrackLabel(candidate.candidate_id)}`
                  : ""}
              </small>
            </button>
          );
        })}
      </div>
      {held > 0 && (
        <p>
          이 에피소드의 다른 객체 {held}개에서 고른 후보는 남은 객체를
          확정하거나 건너뛸 때 함께 다시 렌더링합니다.
        </p>
      )}
      <div className="segmentation-confirm-actions">
        <button
          className="workbench-button workbench-button--primary"
          onClick={confirm}
          disabled={busy || working || chosen.length === 0}
        >
          확정{chosen.length > 0 ? ` · ${chosen.length}개` : ""}{" "}
          <kbd>Enter</kbd>
        </button>
        <button
          className="workbench-button"
          onClick={skip}
          disabled={busy || working}
        >
          건너뛰기 <kbd>S</kbd>
        </button>
        {backButton}
        <button
          className="workbench-button"
          onClick={() => onOpenItem(current.item.item_id)}
          disabled={busy || working}
        >
          편집기에서 열기
        </button>
        <button
          className="workbench-button"
          onClick={() => void load()}
          disabled={busy || working || loading}
        >
          새로 고침
        </button>
      </div>
    </section>
  );
}
