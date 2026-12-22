"use client";

import type { Job, Profile } from "@/lib/workbench-api";
import { JobProgress } from "../job-progress";

const EXPORT_STATUS: Record<string, string> = {
  queued: "대기",
  running: "실행 중",
  succeeded: "완료",
  failed: "실패",
  cancelled: "취소됨",
  interrupted: "중단됨",
};

/** Step 3: the export jobs that included the open batch. */
export function WorkflowExportHistory({
  exportHistory,
  currentProfile,
}: {
  exportHistory: Job[];
  currentProfile: Profile | null;
}) {
  return (
    <section className="segmentation-export-history" aria-label="이전 출력">
      <strong>이전 출력 {exportHistory.length}건</strong>
      {exportHistory.map((job) => (
        <details key={job.id} className="segmentation-disclosure">
          <summary>
            <span className="segmentation-export-history__name">
              {String(job.payload.output_name ?? "")}
            </span>
            <span data-status={job.status}>
              {EXPORT_STATUS[job.status] ?? "상태 확인"}
              {job.payload.group_id ? " · 그룹" : ""}
              {job.payload.approved_only ? " · 승인분만" : ""}
              {typeof job.payload.edge_margin_px === "number"
                ? ` · 경계 여유 ${job.payload.edge_margin_px} px`
                : ""}
            </span>
            <time dateTime={job.created_at}>
              {new Date(job.created_at).toLocaleString("ko-KR", {
                dateStyle: "short",
                timeStyle: "short",
              })}
            </time>
          </summary>
          <JobProgress job={job} currentProfileId={currentProfile?.id} />
        </details>
      ))}
    </section>
  );
}
