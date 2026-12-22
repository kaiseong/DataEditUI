import type {
  CurationRecipe,
  DatasetSummary,
  EpisodeFlags,
} from "@/lib/workbench-api";
import {
  curationOutputName,
  curationOutputSize,
  curationSelectionCount,
  curationTimeEstimate,
  effectiveCurationSelectionMode,
  formatEpisodeList,
  trimMethodLabel,
  validateExplicitEval,
  type CurationRunPace,
} from "@/lib/curation-presentation";
import { Hint } from "@/components/workbench/hint";

/**
 * An estimate written as "value · basis · basis": the value stays on the
 * page and what it rests on goes behind a hint.
 */
function Estimate({ text, label }: { text: string; label: string }) {
  const [value, ...basis] = text.split(" · ");
  return (
    <>
      {value}
      {basis.length > 0 && (
        <>
          {" "}
          <Hint label={label} align="end">
            {basis.join(" · ")}
          </Hint>
        </>
      )}
    </>
  );
}

export function CurationRunSummary({
  recipe,
  dataset,
  flags,
  outputName,
  pastRuns,
}: {
  readonly recipe: CurationRecipe;
  readonly dataset: DatasetSummary | null;
  readonly flags: EpisodeFlags | null;
  readonly outputName: string;
  /** Earlier runs of the dataset (null while loading, "failed" if unread). */
  readonly pastRuns: readonly CurationRunPace[] | "failed" | null;
}) {
  const count = curationSelectionCount(
    effectiveCurationSelectionMode(recipe),
    dataset?.total_episodes,
    flags?.episode_indices.length,
  );
  const split = recipe.split_config;
  const selectionIssue =
    recipe.operation === "train_eval_split" && split.method === "explicit"
      ? validateExplicitEval(
          split.eval_episode_indices ?? [],
          dataset?.total_episodes,
          effectiveCurationSelectionMode(recipe),
          flags?.episode_indices,
        )
      : null;
  const evaluation =
    recipe.operation !== "train_eval_split" || count === null
      ? null
      : split.method === "explicit"
        ? (split.eval_episode_indices?.length ?? 0)
        : split.method === "flagged"
          ? (flags?.episode_indices.length ?? null)
          : Math.floor((count * split.eval_percent) / 100 + 0.5);
  const output = curationOutputName(outputName);
  return (
    <section className="curation-run-summary" aria-label="실행 전 확인">
      <strong>실행 전 확인</strong>
      <dl>
        <div>
          <dt>원본</dt>
          <dd>
            {dataset?.name ?? "확인 중"} ·{" "}
            <span className="font-mono">
              {recipe.dataset_fingerprint.slice(0, 10)}
            </span>
          </dd>
        </div>
        <div>
          <dt>선택</dt>
          <dd>
            {count ?? "확인 중"}개
            {evaluation !== null &&
              count !== null &&
              !selectionIssue &&
              ` · Train ${count - evaluation} / Eval ${evaluation}`}
            {recipe.operation === "train_eval_split" &&
              split.method === "explicit" && (
                <span className="curation-summary-membership">
                  Eval 번호:{" "}
                  {formatEpisodeList(split.eval_episode_indices ?? [])}
                </span>
              )}
            {recipe.operation === "train_eval_split" &&
              split.method === "flagged" && (
                <span className="curation-summary-membership">
                  기존 방식 · 전체에서 검토 Flag를 Eval로 사용
                </span>
              )}
          </dd>
        </div>
        <div>
          <dt>변환</dt>
          <dd>
            {recipe.trim_config.enabled
              ? `앞뒤 Trim (${trimMethodLabel(recipe.trim_config.method)})`
              : "전체 프레임 유지"}
            {recipe.relative_action.enabled &&
              ` · Relative ${recipe.relative_action.dimensions.join(", ")} · chunk ${recipe.relative_action.chunk_size}`}
            {recipe.relative_action.enabled && " · 학습 코드 연결 필요"}
            {recipe.include_annotations && " · Annotation 포함"}
            {(recipe.trim_config.enabled || recipe.relative_action.enabled) &&
              ` · 통계 ${recipe.relative_action.enabled || (recipe.trim_config.recompute_statistics ?? true) ? "재계산" : "생략 (학습 전 계산 필요)"}`}
          </dd>
        </div>
        <div>
          <dt>용량</dt>
          <dd>
            <Estimate
              text={curationOutputSize(recipe, dataset, count)}
              label="용량 추정 근거"
            />
          </dd>
        </div>
        <div>
          <dt>시간</dt>
          <dd>
            <Estimate
              text={curationTimeEstimate(pastRuns, count)}
              label="시간 추정 근거"
            />
          </dd>
        </div>
        <div>
          <dt>출력</dt>
          <dd>
            {output
              ? recipe.operation === "train_eval_split"
                ? `${output}_train--[작업 ID] / ${output}_eval--[작업 ID]`
                : `${output}--[작업 ID]`
              : "이름 필요"}
            {recipe.operation === "train_eval_split" &&
              " · 빈 쪽은 생성하지 않음"}
          </dd>
        </div>
      </dl>
      {selectionIssue && <p role="alert">{selectionIssue}</p>}
    </section>
  );
}
