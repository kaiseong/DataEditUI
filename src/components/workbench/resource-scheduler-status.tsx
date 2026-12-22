"use client";

import { useState, type ReactNode } from "react";
import { LuCpu, LuGauge, LuMemoryStick, LuMicrochip } from "react-icons/lu";
import { usePolling } from "@/lib/use-polling";
import {
  getSystemResources,
  type SystemGpu,
  type SystemResources,
} from "@/lib/workbench-api";

/** Measurements are read this often while the tab is shown. */
const RESOURCE_POLL_MS = 5000;

const DECISION_LABELS: Record<SystemResources["decision"], string> = {
  ready: "병렬 실행 가능",
  no_jobs: "대기 작업 없음",
  resource_wait: "리소스 여유 대기",
  limit: "동시 작업 한도 도달",
  warming_up: "리소스 측정 준비 중",
  unavailable: "리소스 측정 불가",
};

const GIB = 1024 ** 3;

/** The GPU is shared: its numbers are the whole device's. */
export const GPU_SHARED_HINT =
  "이 서버의 GPU 전체 기준입니다. 다른 사용자의 프로세스가 쓰는 VRAM도 포함합니다.";

/** The same, as a sentence of its own under the CPU rule's note. */
export const GPU_SHARED_NOTE =
  "GPU 사용률과 VRAM 여유는 이 서버의 GPU 전체 기준이며, 다른 사용자의 프로세스가 쓰는 VRAM도 포함합니다.";

/** "33.0 GiB": one decimal, 1024-based like the library's sizes. */
function formatGib(bytes: number) {
  return `${(Math.max(0, bytes) / GIB).toLocaleString("ko-KR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })} GiB`;
}

/** The GPU parts to draw, or null when the server did not measure it. */
export function gpuView(gpu: SystemGpu | null | undefined) {
  if (
    !gpu ||
    !Number.isFinite(gpu.memory_total_bytes) ||
    gpu.memory_total_bytes <= 0 ||
    !Number.isFinite(gpu.memory_used_bytes)
  )
    return null;
  const free = Math.max(0, gpu.memory_total_bytes - gpu.memory_used_bytes);
  const utilization =
    typeof gpu.utilization_percent === "number" &&
    Number.isFinite(gpu.utilization_percent)
      ? Math.min(100, Math.max(0, gpu.utilization_percent))
      : null;
  const device =
    gpu.count > 1 ? `${gpu.name} (GPU ${gpu.count}개 중 첫 번째)` : gpu.name;
  return {
    utilization,
    utilizationText:
      utilization === null ? null : `${Math.round(utilization)}%`,
    freeText: formatGib(free),
    totalText: formatGib(gpu.memory_total_bytes),
    freePercent: (100 * free) / gpu.memory_total_bytes,
    title: `${device}\n${GPU_SHARED_HINT}`,
  };
}

/** Why the GPU parts are not drawn (a server may send no gpu field). */
export function gpuMissingReason(resources: SystemResources | null) {
  if (!resources) return "서버 상태를 확인하고 있습니다.";
  if (!("gpu" in resources)) return "서버가 GPU 측정값을 보내지 않았습니다.";
  return resources.gpu_reason || "GPU 측정값이 없습니다.";
}

export function ResourceSchedulerStatus({
  compact = false,
}: {
  compact?: boolean;
}) {
  const [resources, setResources] = useState<SystemResources | null>(null);
  const [stale, setStale] = useState(false);

  // Not while the tab is hidden; showing it again reads at once.
  usePolling(async (signal) => {
    try {
      const loaded = await getSystemResources(signal);
      if (!signal.aborted) {
        setResources(loaded);
        setStale(false);
      }
    } catch {
      if (!signal.aborted) setStale(true);
    }
    return RESOURCE_POLL_MS;
  }, "resources");

  return (
    <ResourceSchedulerStatusView
      resources={resources}
      stale={stale}
      compact={compact}
    />
  );
}

export function ResourceSchedulerStatusView({
  resources,
  stale = false,
  compact = false,
}: {
  resources: SystemResources | null;
  stale?: boolean;
  compact?: boolean;
}) {
  const measured = Boolean(resources?.healthy && resources.sampled_at);
  const decision = resources
    ? DECISION_LABELS[resources.decision]
    : "리소스 확인 중";
  const waiting =
    !resources ||
    !measured ||
    resources.decision === "warming_up" ||
    resources.decision === "unavailable";
  const gpu = gpuView(resources?.gpu);

  if (compact) {
    const percent = (value: number | null | undefined) =>
      typeof value === "number" && Number.isFinite(value)
        ? `${Math.min(100, Math.max(0, value)).toFixed(1)}%`
        : "—";
    return (
      <p
        className="resource-scheduler-line"
        data-ready={resources?.decision === "ready"}
        aria-label="자동 병렬 작업 상태"
        title={
          stale
            ? "마지막 측정값입니다. 서버 연결 후 자동 갱신합니다."
            : resources?.message ||
              "CPU와 RAM 여유를 측정한 뒤 대기 작업의 실행 여부를 결정합니다."
        }
      >
        <LuGauge aria-hidden />
        <strong role="status">{stale ? "상태 갱신 지연" : decision}</strong>
        <span>
          CPU 여유 {percent(measured ? resources?.cpu_available_percent : null)}
        </span>
        <span>
          RAM 여유{" "}
          {percent(measured ? resources?.memory_available_percent : null)}
        </span>
        {gpu?.utilizationText && (
          <span title={gpu.title}>GPU 사용률 {gpu.utilizationText}</span>
        )}
        {gpu && (
          <span title={gpu.title}>
            VRAM 여유 {gpu.freeText} / {gpu.totalText}
          </span>
        )}
        <span>
          CPU 작업{" "}
          {resources
            ? `${resources.active_jobs} / ${resources.max_parallel_jobs} · 대기 ${resources.queued_jobs}`
            : "—"}
        </span>
      </p>
    );
  }

  return (
    <section
      className="resource-scheduler-status"
      data-ready={resources?.decision === "ready"}
      data-waiting={waiting}
      aria-label="자동 병렬 작업 상태"
    >
      <header>
        <h3>
          <LuGauge aria-hidden /> 자동 병렬 실행
        </h3>
        <strong role="status">{stale ? "상태 갱신 지연" : decision}</strong>
      </header>
      <div className="resource-scheduler-status__metrics">
        <ResourceMetric
          icon={<LuCpu aria-hidden />}
          label="CPU 여유"
          value={measured ? resources?.cpu_available_percent : null}
          threshold={resources?.minimum_available_percent ?? 30}
        />
        <ResourceMetric
          icon={<LuMemoryStick aria-hidden />}
          label="RAM 여유"
          value={measured ? resources?.memory_available_percent : null}
          threshold={resources?.minimum_available_percent ?? 30}
        />
        <div className="resource-scheduler-status__jobs">
          <small>CPU 작업</small>
          <strong>
            {resources
              ? `${resources.active_jobs} / ${resources.max_parallel_jobs}`
              : "—"}
          </strong>
          <span>
            {resources
              ? `대기 ${resources.queued_jobs}개`
              : "작업 상태 확인 중"}
          </span>
        </div>
        {gpu ? (
          <>
            <ResourceMetric
              icon={<LuMicrochip aria-hidden />}
              label="GPU 사용률"
              value={gpu.utilization}
              text={gpu.utilizationText ?? "측정 안 됨"}
              ariaText={`GPU 사용률 ${gpu.utilizationText}`}
              title={gpu.title}
              tone="neutral"
            />
            <ResourceMetric
              icon={<LuMemoryStick aria-hidden />}
              label="VRAM 여유"
              value={gpu.freePercent}
              text={
                <>
                  {gpu.freeText} <small>/ {gpu.totalText}</small>
                </>
              }
              ariaText={`VRAM 여유 ${gpu.freeText} / ${gpu.totalText}`}
              title={gpu.title}
              tone="neutral"
            />
          </>
        ) : (
          resources && (
            <p
              className="resource-scheduler-status__gpu-off"
              title={gpuMissingReason(resources)}
            >
              <LuMicrochip aria-hidden /> GPU 측정 안 됨
            </p>
          )
        )}
      </div>
      <p className="resource-scheduler-status__message">
        {stale
          ? "마지막 측정값을 표시하고 있습니다. 서버 연결 후 자동 갱신합니다."
          : resources?.message ||
            "CPU와 RAM 여유를 측정한 뒤 대기 작업의 실행 여부를 결정합니다."}
      </p>
      <small className="resource-scheduler-status__note">
        새 작업의 예약치(4 CPU·8 GiB)를 반영한 뒤에도 CPU와 RAM이 각각{" "}
        {resources?.minimum_available_percent ?? 30}% 이상 남고 I/O wait가 10%
        이하일 때 CPU 작업을 최대 {resources?.max_parallel_jobs ?? 3}개까지 자동
        실행합니다. 기존 실행 작업도 한도에 포함되고 GPU 작업은 제외됩니다.
        {gpu && ` ${GPU_SHARED_NOTE}`}
      </small>
    </section>
  );
}

function ResourceMetric({
  icon,
  label,
  value,
  threshold,
  text,
  ariaText,
  title,
  tone,
}: {
  icon: ReactNode;
  label: string;
  value: number | null | undefined;
  /** Where the reserve line sits; none for the GPU. */
  threshold?: number;
  /** Shown instead of the percent (the GPU's own units). */
  text?: ReactNode;
  ariaText?: string;
  title?: string;
  /**
   * "neutral": a bar that only informs (the GPU's use and VRAM: the pool
   * does not decide by them, so they are not drawn in the ok colour).
   */
  tone?: "neutral";
}) {
  const normalized =
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(100, Math.max(0, value))
      : null;
  return (
    <div className="resource-scheduler-status__metric" title={title}>
      <span>
        {icon}
        <small>{label}</small>
      </span>
      <strong>
        {text ??
          (normalized === null ? "측정 대기" : `${normalized.toFixed(1)}%`)}
      </strong>
      <div
        className="resource-scheduler-status__track"
        data-tone={tone}
        role={normalized === null ? undefined : "meter"}
        aria-label={
          normalized === null
            ? undefined
            : (ariaText ?? `${label} ${normalized.toFixed(1)}%`)
        }
        aria-valuemin={normalized === null ? undefined : 0}
        aria-valuemax={normalized === null ? undefined : 100}
        aria-valuenow={normalized ?? undefined}
      >
        {/* Not measured: an empty track (a bar without a width would fill it). */}
        {normalized !== null && <span style={{ width: `${normalized}%` }} />}
        {threshold !== undefined && (
          <i style={{ left: `${threshold}%` }} aria-hidden />
        )}
      </div>
    </div>
  );
}
