"use client";

import Link from "next/link";
import { LuArrowRight, LuCircleAlert, LuMerge } from "react-icons/lu";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import { DatasetDerivedList } from "@/components/workbench/dataset-derived-list";
import { DatasetRecentJobs } from "@/components/workbench/dataset-recent-jobs";
import { DatasetUsageSummary } from "@/components/workbench/dataset-usage-summary";
import { DatasetValidationSummary } from "@/components/workbench/dataset-validation-summary";
import { Hint } from "@/components/workbench/hint";
import {
  BandArrow,
  WorkbenchBand,
} from "@/components/workbench/workbench-band";
import { datasetWorkflowHref } from "@/lib/dataset-navigation";
import { notReadyGuidance } from "@/lib/dataset-overview";
import { formatBytes, scanErrorText } from "@/lib/library-presentation";
import { registeredDatasetViewerPath } from "@/utils/versionUtils";

export default function DatasetOverviewPage() {
  const { dataset, loading, error, refreshDataset } = useDatasetContext();
  if (loading)
    return (
      <div className="workbench-page">
        <WorkbenchBand />
        <p className="dataset-overview-loading" role="status">
          데이터셋 개요를 불러오는 중…
        </p>
      </div>
    );
  if (!dataset)
    return (
      <div className="workbench-page">
        <WorkbenchBand />
        <div className="dataset-overview-missing">
          <h2>데이터셋을 확인할 수 없습니다</h2>
          <p role="alert">{error}</p>
          {/* A failed or timed-out read is asked again here, as in the
              library list. */}
          {error && (
            <button
              type="button"
              className="workbench-button"
              onClick={refreshDataset}
            >
              다시 시도
            </button>
          )}
          <Link href="/library">라이브러리에서 다시 선택</Link>
        </div>
      </div>
    );
  const ready = dataset.available && dataset.readiness === "ready";
  const guidance = notReadyGuidance(dataset);
  return (
    <div className="workbench-page dataset-overview">
      <WorkbenchBand
        name={dataset.name}
        line={`${dataset.storage_area === "raw" ? "보존된 원본" : "가공된 작업본"} · ${dataset.codebase_version} · ${dataset.robot_type ?? "로봇 정보 없음"}`}
        wait={{ datasetId: dataset.id }}
        next={
          ready && (
            <Link
              className="workbench-button workbench-button--primary workbench-band__move"
              href={registeredDatasetViewerPath(dataset.id)}
            >
              에피소드 보기
              <BandArrow />
            </Link>
          )
        }
      />
      <div className="dataset-facts">
        <dl className="dataset-overview-metadata">
          <div>
            <dt>에피소드</dt>
            <dd>
              {dataset.total_episodes?.toLocaleString("ko-KR") ?? "미확인"}
            </dd>
          </div>
          <div>
            <dt>프레임</dt>
            <dd>{dataset.total_frames?.toLocaleString("ko-KR") ?? "미확인"}</dd>
          </div>
          <div>
            <dt>FPS</dt>
            <dd>{dataset.fps ?? "미확인"}</dd>
          </div>
          <div>
            <dt>태스크</dt>
            <dd>{dataset.total_tasks ?? "미확인"}</dd>
          </div>
          <div>
            <dt>용량</dt>
            <dd title="마지막 새로 확인 기준">
              {dataset.total_bytes == null
                ? "미확인"
                : formatBytes(dataset.total_bytes)}
            </dd>
          </div>
        </dl>
        <DatasetUsageSummary
          datasetId={dataset.id}
          missing={!dataset.available}
        />
      </div>
      {guidance ? (
        <section
          className="dataset-overview-status"
          aria-label="열 수 없는 이유"
        >
          <h2>
            <LuCircleAlert aria-hidden /> {guidance.title}
          </h2>
          <p>{guidance.action}</p>
          {dataset.scan_error && (
            <>
              <p>{scanErrorText(dataset.scan_error)}</p>
              <details>
                <summary>스캔 원문</summary>
                <code>{dataset.scan_error}</code>
              </details>
            </>
          )}
          <nav aria-label="지금 할 수 있는 작업">
            <Link className="workbench-button" href={guidance.libraryHref}>
              라이브러리에서 이 데이터셋 보기
            </Link>
          </nav>
        </section>
      ) : (
        dataset.scan_error && (
          <p className="dataset-overview-alert" role="alert">
            {scanErrorText(dataset.scan_error)}
          </p>
        )
      )}
      <div className="dataset-overview-grid">
        <div className="dataset-overview-col">
          <DatasetValidationSummary dataset={dataset} />
          <DatasetRecentJobs datasetId={dataset.id} />
          <details className="dataset-source-details">
            <summary>원본 식별 정보</summary>
            <dl>
              <dt>저장 경로</dt>
              <dd>
                {dataset.storage_area}/{dataset.relative_path}
              </dd>
              <dt>데이터셋 ID</dt>
              <dd>{dataset.id}</dd>
              <dt>
                메타데이터 지문(meta/info.json){" "}
                <Hint label="메타데이터 지문 설명">
                  meta/info.json 파일 하나의 SHA-256입니다. 영상과 parquet
                  파일은 포함하지 않으며, 전체 파일 무결성은 내보내기 검사에서
                  확인합니다. Flag·주석·Recipe는 이 지문별로 저장되어
                  info.json이 바뀌면 이전 지문의 작업은 따로 표시됩니다.
                </Hint>
              </dt>
              <dd>{dataset.fingerprint}</dd>
            </dl>
          </details>
        </div>
        <div className="dataset-overview-col">
          {ready && (
            <section className="dataset-next-actions" aria-label="다음 작업">
              <h2>이 데이터셋으로 계속하기</h2>
              <nav>
                <ol>
                  <li>
                    <Link
                      href={`/datasets/${encodeURIComponent(dataset.id)}/curate`}
                    >
                      <span className="workbench-gate" aria-hidden>
                        2
                      </span>
                      <span>
                        <strong>선별·가공</strong>
                        <span>
                          검토 표시, Trim, Train/Eval, Relative Action
                        </span>
                      </span>
                      <LuArrowRight aria-hidden />
                    </Link>
                  </li>
                  <li>
                    <Link href={datasetWorkflowHref("/augment", dataset.id)}>
                      <span className="workbench-gate" aria-hidden>
                        3
                      </span>
                      <span>
                        <strong>영역 분할</strong>
                        <span>카메라별 영역 설정과 결과 검토</span>
                      </span>
                      <LuArrowRight aria-hidden />
                    </Link>
                  </li>
                  <li>
                    <Link href={datasetWorkflowHref("/validate", dataset.id)}>
                      <span className="workbench-gate" aria-hidden>
                        4
                      </span>
                      <span>
                        <strong>검증</strong>
                        <span>빠른·전체·내보내기 검사와 이전 검사 기록</span>
                      </span>
                      <LuArrowRight aria-hidden />
                    </Link>
                  </li>
                  <li>
                    <Link href={datasetWorkflowHref("/merge", dataset.id)}>
                      <span className="workbench-gate" aria-hidden>
                        <LuMerge />
                      </span>
                      <span>
                        <strong>다른 데이터와 합치기</strong>
                        <span>이 데이터셋을 시작점으로 원본 추가</span>
                      </span>
                      <LuArrowRight aria-hidden />
                    </Link>
                  </li>
                  <li>
                    <Link href={datasetWorkflowHref("/deliver", dataset.id)}>
                      <span className="workbench-gate" aria-hidden>
                        5
                      </span>
                      <span>
                        <strong>검사 후 전달</strong>
                        <span>NAS, Hugging Face, 학습 PC로 전달</span>
                      </span>
                      <LuArrowRight aria-hidden />
                    </Link>
                  </li>
                </ol>
              </nav>
            </section>
          )}
          <DatasetDerivedList datasetId={dataset.id} />
        </div>
      </div>
    </div>
  );
}
