"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import SegmentationWorkflow from "@/components/workbench/segmentation-workflow";
import { useProfile } from "@/components/workbench/profile-context";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import type { DatasetSummary } from "@/lib/workbench-api";
import { datasetWorkflowHref } from "@/lib/dataset-navigation";
import { readSegmentationLocation } from "@/lib/segmentation-location";
import {
  getSegmentationBatch,
  getSegmentationCapabilities,
  getSegmentationCatalog,
  type SegmentationCapabilities,
  type SegmentationScope,
} from "@/lib/segmentation-api";

export default function AugmentPage() {
  return (
    <Suspense
      fallback={
        <div className="workbench-page">
          <WorkbenchBand />
          <p className="workbench-live-message segmentation-ground-message">
            영역 분할 화면을 준비하는 중…
          </p>
        </div>
      }
    >
      <AugmentContent />
    </Suspense>
  );
}

function AugmentContent() {
  const { currentProfile } = useProfile();
  const {
    datasetId,
    dataset,
    loading: datasetLoading,
    error: datasetError,
  } = useDatasetContext();
  const [confirmedDataset, setConfirmedDataset] =
    useState<DatasetSummary | null>(null);
  const [confirmedId, setConfirmedId] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [capabilities, setCapabilities] =
    useState<SegmentationCapabilities | null>(null);
  const [scope, setScope] = useState<SegmentationScope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const requestGenerationRef = useRef(0);
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const linkedBatch = readSegmentationLocation(search.toString()).batch;
  const [batchLookup, setBatchLookup] = useState<string | null>(null);

  // A batch link without a dataset (a batch export job's) opens the batch's dataset.
  useEffect(() => {
    if (datasetId || !linkedBatch || !currentProfile) return;
    let active = true;
    setBatchLookup(null);
    void getSegmentationBatch(linkedBatch, currentProfile.id, {
      detail: "summary",
    })
      .then((batch) => {
        if (active)
          router.replace(
            datasetWorkflowHref(`${pathname}?${search}`, batch.dataset_id),
            { scroll: false },
          );
      })
      .catch((error: unknown) => {
        if (active)
          setBatchLookup(
            `링크의 작업 묶음을 열지 못했습니다: ${error instanceof Error ? error.message : String(error)} 작업 묶음은 만든 사용자로만 열 수 있습니다.`,
          );
      });
    return () => {
      active = false;
    };
  }, [datasetId, linkedBatch, currentProfile, router, pathname, search]);

  useEffect(() => {
    let active = true;
    void getSegmentationCapabilities()
      .then((nextCapabilities) => {
        if (!active) return;
        setCapabilities(nextCapabilities);
      })
      .catch((error: unknown) => {
        if (active) {
          setMessage(
            error instanceof Error
              ? error.message
              : "영역 분할 기능 정보를 불러오지 못했습니다.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setConfirmedId("");
    setConfirmedDataset(null);
    setScope(null);
  }, [datasetId]);

  // The rail chooses the dataset; a readable one opens its work area directly.
  useEffect(() => {
    if (
      dataset &&
      dataset.id === datasetId &&
      dataset.available &&
      dataset.readiness === "ready"
    ) {
      setConfirmedDataset(dataset);
      setConfirmedId(datasetId);
    }
  }, [dataset, datasetId]);

  useEffect(() => {
    const generation = ++requestGenerationRef.current;
    setScope(null);
    setMessage(null);
    if (!confirmedId) return;
    const controller = new AbortController();
    setLoading(true);
    void getSegmentationCatalog(confirmedId, controller.signal)
      .then((nextScope) => {
        if (requestGenerationRef.current === generation)
          setScope({
            fingerprint: "",
            frame_token: "",
            metadata_revision: nextScope.metadata_revision,
            video_keys: nextScope.video_keys,
            episodes: Array.from(
              { length: nextScope.total_episodes },
              (_, episode_index) => ({ episode_index, length: 0 }),
            ),
          });
      })
      .catch((error: unknown) => {
        if (requestGenerationRef.current === generation) {
          setMessage(
            error instanceof Error
              ? error.message
              : "데이터셋 범위를 불러오지 못했습니다.",
          );
        }
      })
      .finally(() => {
        if (requestGenerationRef.current === generation) setLoading(false);
      });
    return () => {
      controller.abort();
      requestGenerationRef.current += 1;
    };
  }, [confirmedId, attempt]);

  const selected = confirmedDataset?.id === datasetId ? confirmedDataset : null;

  return (
    <div className="workbench-page">
      <WorkbenchBand
        name={selected?.name}
        line={
          selected
            ? `· ${selected.total_episodes ?? "?"} EP`
            : "필요한 객체만 남기고 나머지는 배경으로 덮은 새 데이터셋을 만듭니다."
        }
        wait={selected ? { datasetId: selected.id } : null}
      />
      {!datasetId && (
        <p
          className="workbench-live-message segmentation-ground-message"
          role={batchLookup ? "alert" : undefined}
        >
          {batchLookup ??
            (linkedBatch && currentProfile
              ? "링크의 작업 묶음이 있는 데이터셋을 찾는 중…"
              : linkedBatch
                ? "링크의 작업 묶음을 열려면 사용자를 선택하세요."
                : "왼쪽 레일에서 데이터셋을 선택하면 작업 영역이 열립니다.")}
        </p>
      )}
      {/* An id the server does not know (or could not read): the same
          notice and way back as the dataset overview. */}
      {datasetId && !datasetLoading && !dataset && datasetError && (
        <div className="dataset-overview-missing">
          <h2>데이터셋을 확인할 수 없습니다</h2>
          <p role="alert">{datasetError}</p>
          <Link href="/library">라이브러리에서 다시 선택</Link>
        </div>
      )}
      {datasetId &&
        dataset &&
        (!dataset.available || dataset.readiness !== "ready") && (
          <p
            className="workbench-live-message segmentation-ground-message"
            role="alert"
          >
            이 데이터셋은 아직 열람 가능 상태가 아닙니다. 라이브러리에서 파일
            상태를 확인하세요.
          </p>
        )}
      {loading && (
        <p role="status" className="segmentation-ground-message">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />{" "}
          데이터셋 메타정보를 준비하는 중…
        </p>
      )}

      {!currentProfile && (
        <p className="workbench-live-message segmentation-ground-message">
          미리보기와 Export는 현재 브라우저에서 선택한 사용자에게 귀속됩니다.
        </p>
      )}
      {message && (
        <p
          className="workbench-live-message segmentation-ground-message"
          role="alert"
        >
          {message}{" "}
          <button
            type="button"
            className="workbench-button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            다시 시도
          </button>
        </p>
      )}
      {selected &&
      scope &&
      capabilities &&
      scope.episodes.length > 0 &&
      scope.video_keys.length > 0 ? (
        <SegmentationWorkflow
          key={`${currentProfile?.id ?? "no-profile"}:${selected.id}:${scope.fingerprint}`}
          datasetId={selected.id}
          datasetName={selected.name}
          scope={scope}
          capabilities={capabilities}
        />
      ) : scope &&
        (scope.episodes.length === 0 || scope.video_keys.length === 0) ? (
        <p
          className="workbench-live-message segmentation-ground-message"
          role="alert"
        >
          처리할 video episode 또는 camera key가 없습니다.
        </p>
      ) : confirmedId && !message && loading ? (
        <p
          className="workbench-live-message segmentation-ground-message"
          aria-live="polite"
        >
          원본 frame 범위를 불러오는 중…
        </p>
      ) : null}
    </div>
  );
}
