"use client";

import { useState } from "react";
import { LuScanSearch } from "react-icons/lu";
import { previewTrim, type TrimConfig } from "@/lib/workbench-api";
import {
  parseExplicitEval,
  trimPreviewRow,
  type TrimPreviewRow,
} from "@/lib/curation-presentation";

// The API previews at most this many episodes per request.
const MAX_PREVIEW_EPISODES = 20;

type Props = {
  datasetId: string;
  /** Episodes previewed until the operator types others. */
  sample: number[];
  /** The Trim settings as a run would use them; throws on invalid input. */
  buildConfig: () => TrimConfig;
  /** Changes whenever a Trim setting changes: older results are hidden. */
  configKey: string;
};

/** Read-only Trim preview: the range a run would keep for a few episodes. */
export function TrimPreview({
  datasetId,
  sample,
  buildConfig,
  configKey,
}: Props) {
  const [typed, setTyped] = useState<string | null>(null);
  const [result, setResult] = useState<{
    key: string;
    rows: TrimPreviewRow[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = typed ?? sample.join(", ");
  const rows = result?.key === configKey ? result.rows : null;

  async function run() {
    const typedEpisodes = parseExplicitEval(value);
    const indices = [...new Set(typedEpisodes.indices)];
    if (typedEpisodes.error || !indices.length) {
      setError(
        typedEpisodes.error ??
          "미리볼 에피소드 번호를 0 이상의 정수로 입력하세요.",
      );
      return;
    }
    if (indices.length > MAX_PREVIEW_EPISODES) {
      setError(
        `한 번에 ${MAX_PREVIEW_EPISODES}개 에피소드까지 미리 볼 수 있습니다.`,
      );
      return;
    }
    let config: TrimConfig;
    try {
      config = buildConfig();
    } catch (configError) {
      setError(
        configError instanceof Error
          ? configError.message
          : "Trim 설정을 확인하세요.",
      );
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const episodes = await previewTrim(datasetId, config, indices);
      setResult({ key: configKey, rows: episodes.map(trimPreviewRow) });
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Trim 미리보기를 불러오지 못했습니다.",
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="curation-trim-preview">
      <div className="curation-trim-preview__controls">
        <label>
          <span>미리볼 에피소드 (최대 {MAX_PREVIEW_EPISODES}개)</span>
          <input
            value={value}
            onChange={(event) => setTyped(event.target.value)}
            placeholder="예: 0, 15, 120-125"
            inputMode="numeric"
          />
        </label>
        <button
          type="button"
          className="workbench-button"
          onClick={() => void run()}
          disabled={loading}
        >
          <LuScanSearch aria-hidden /> {loading ? "판정 중…" : "Trim 미리보기"}
        </button>
      </div>
      <p className="curation-relative-status">
        실행과 같은 판정만 계산합니다. 데이터는 바뀌지 않습니다.
      </p>
      {error && (
        <p className="curation-relative-status is-error" role="alert">
          {error}
        </p>
      )}
      {result && !rows && (
        <p className="curation-relative-status">
          설정이 바뀌었습니다. 다시 미리보기를 눌러 확인하세요.
        </p>
      )}
      {rows && (
        <div className="curation-trim-preview__scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">에피소드</th>
                <th scope="col">길이</th>
                <th scope="col">남는 구간</th>
                <th scope="col">남는 프레임</th>
                <th scope="col">앞 / 뒤 잘림</th>
                <th scope="col">판정</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.episode} className={row.failed ? "is-failed" : ""}>
                  <td>{row.episode}</td>
                  <td>{row.length ?? "—"}</td>
                  <td>{row.range}</td>
                  <td>{row.kept ?? "—"}</td>
                  <td>
                    {row.removedStart === null
                      ? "—"
                      : `${row.removedStart} / ${row.removedEnd}`}
                  </td>
                  <td>{row.verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
