import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ResourceSchedulerStatusView } from "../../components/workbench/resource-scheduler-status";
import type { SystemResources } from "../workbench-api";

const resources: SystemResources = {
  enabled: true,
  healthy: true,
  sampled_at: "2026-09-17T00:00:00Z",
  cpu_available_percent: 54.25,
  memory_available_percent: 41.5,
  iowait_percent: 1.2,
  active_jobs: 2,
  max_parallel_jobs: 3,
  queued_jobs: 4,
  reserved_worker_slots: 3,
  managed_running_jobs: 1,
  minimum_available_percent: 30,
  decision: "ready",
  message: "리소스 여유가 있어 다음 CPU 작업을 시작할 수 있습니다.",
};

test("shows measured headroom, threshold, queue and CPU concurrency", () => {
  const html = renderToStaticMarkup(
    createElement(ResourceSchedulerStatusView, { resources }),
  );
  expect(html).toContain("병렬 실행 가능");
  expect(html).toContain("54.3%");
  expect(html).toContain("41.5%");
  expect(html).toContain("2 / 3");
  expect(html).toContain("대기 4개");
  expect(html).toContain("각각 30% 이상");
  expect(html).toContain("4 CPU·8 GiB");
  expect(html).toContain("I/O wait가 10%");
  expect(html).toContain("기존 실행 작업도 한도에 포함");
  expect(html).toContain("GPU 작업은 제외");
});

test("unhealthy samples say measurement pending instead of showing zero", () => {
  const html = renderToStaticMarkup(
    createElement(ResourceSchedulerStatusView, {
      resources: {
        ...resources,
        healthy: false,
        sampled_at: null,
        cpu_available_percent: null,
        memory_available_percent: null,
        decision: "unavailable",
        message: "호스트 측정값을 가져오지 못했습니다.",
      },
    }),
  );
  expect(html).toContain("리소스 측정 불가");
  expect(html).toContain("측정 대기");
  expect(html).not.toContain("0.0%");
});

test("stale status explains that the displayed values are not fresh", () => {
  const html = renderToStaticMarkup(
    createElement(ResourceSchedulerStatusView, {
      resources,
      stale: true,
    }),
  );
  expect(html).toContain("상태 갱신 지연");
  expect(html).toContain("마지막 측정값");
});

const GIB = 1024 ** 3;
const idleGpu = {
  name: "NVIDIA GPU 96 GB",
  utilization_percent: 0,
  memory_used_bytes: Math.round(64.9 * GIB),
  memory_total_bytes: Math.round(97.9 * GIB),
  measured_at: "2026-12-04T00:00:00Z",
  count: 1,
};

function view(value: SystemResources, compact = false) {
  return renderToStaticMarkup(
    createElement(ResourceSchedulerStatusView, { resources: value, compact }),
  );
}

test("measured GPU: one line after RAM, two panel metrics, shared hint", () => {
  const measured = { ...resources, gpu: idleGpu, gpu_reason: null };
  const line = view(measured, true);
  expect(line).toContain("GPU 사용률 0%");
  expect(line).toContain("VRAM 여유 33.0 GiB / 97.9 GiB");
  expect(line.indexOf("RAM 여유")).toBeLessThan(line.indexOf("GPU 사용률"));
  expect(line.indexOf("VRAM 여유")).toBeLessThan(line.lastIndexOf("CPU 작업"));
  expect(line).toContain("다른 사용자의 프로세스가 쓰는 VRAM도 포함합니다");
  const panel = view(measured);
  expect(panel).toContain("GPU 사용률");
  expect(panel).toContain("VRAM 여유");
  expect(panel).toContain("33.0 GiB <small>/ 97.9 GiB</small>");
  expect(panel).toContain('aria-label="VRAM 여유 33.0 GiB / 97.9 GiB"');
  expect(panel).toContain("이 서버의 GPU 전체 기준입니다.");
  expect(panel).not.toContain("GPU 측정 안 됨");
  // The CPU parts stay beside them.
  expect(panel).toContain("54.3%");
  expect(panel).toContain("2 / 3");
});

test("the GPU's bars inform only, and the note names what it speaks of", () => {
  const panel = view({ ...resources, gpu: idleGpu, gpu_reason: null });
  // CPU and RAM keep the ok colour and the reserve line; the GPU's two do not.
  expect(panel.match(/data-tone="neutral"/g)).toHaveLength(2);
  expect(panel).toContain('aria-label="GPU 사용률 0%"');
  expect(panel).toContain(
    "GPU 사용률과 VRAM 여유는 이 서버의 GPU 전체 기준이며, 다른 사용자의 프로세스가 쓰는 VRAM도 포함합니다.",
  );
});

test("a value that is not measured draws an empty track, not a full bar", () => {
  const panel = view({
    ...resources,
    gpu: { ...idleGpu, utilization_percent: null },
    gpu_reason: null,
  });
  // GPU 사용률 「측정 안 됨」: its track holds no bar; VRAM's does.
  const tracks = panel.match(
    /<div class="resource-scheduler-status__track"[^>]*>(.*?)<\/div>/g,
  );
  expect(tracks).toHaveLength(4);
  const gpuUse = tracks![2];
  expect(gpuUse).not.toContain("<span");
  expect(gpuUse).not.toContain('role="meter"');
  expect(tracks![3]).toContain("<span");
});

test("busy GPU rounds the use and keeps one decimal of GiB", () => {
  const busy = {
    ...resources,
    gpu: {
      ...idleGpu,
      utilization_percent: 97,
      memory_used_bytes: Math.round(97.5 * GIB),
      count: 2,
    },
  };
  expect(view(busy, true)).toContain("GPU 사용률 97%");
  expect(view(busy, true)).toContain("VRAM 여유 0.4 GiB / 97.9 GiB");
  expect(view(busy)).toContain("GPU 2개 중 첫 번째");
});

test("GPU use not reported: VRAM is still drawn", () => {
  const html = view(
    { ...resources, gpu: { ...idleGpu, utilization_percent: null } },
    true,
  );
  expect(html).not.toContain("GPU 사용률");
  expect(html).toContain("VRAM 여유 33.0 GiB");
});

test("not measured: no GPU parts in the line, one reason in the panel", () => {
  const notMeasured = {
    ...resources,
    gpu: null,
    gpu_reason: "GPU 측정값이 30초 넘게 갱신되지 않았습니다.",
  };
  const line = view(notMeasured, true);
  expect(line).not.toContain("GPU");
  expect(line).not.toContain("VRAM");
  expect(line).toBe(view(resources, true));
  const panel = view(notMeasured);
  expect(panel.match(/GPU 측정 안 됨/g)).toHaveLength(1);
  expect(panel).toContain(
    'title="GPU 측정값이 30초 넘게 갱신되지 않았습니다."',
  );
  expect(panel).not.toContain("VRAM 여유");
});

test("no gpu field: no GPU parts in the line", () => {
  expect("gpu" in resources).toBe(false);
  const line = view(resources, true);
  expect(line).not.toContain("GPU");
  const panel = view(resources);
  expect(panel).toContain("GPU 측정 안 됨");
  expect(panel).toContain("서버가 GPU 측정값을 보내지 않았습니다.");
});
