import Link from "next/link";
import { LuCompass } from "react-icons/lu";
import EmptyState from "@/components/workbench/empty-state";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import WorkbenchShell from "@/components/workbench/workbench-shell";

/**
 * Every address no page answers: /datasets, a mistyped page, and a
 * two-part address under a workbench page (/jobs/abc) that the episode
 * viewer's route refuses. The rail stays, with two ways on.
 */
export default function NotFound() {
  return (
    <WorkbenchShell unknownAddress>
      <div className="workbench-page">
        <WorkbenchBand title="없는 화면" />
        <EmptyState
          icon={<LuCompass />}
          title="이 주소의 화면은 없습니다"
          description="주소가 틀렸거나 없어진 화면입니다. 라이브러리에서 데이터셋을 고르거나 작업 기록을 보세요."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Link className="workbench-button" href="/library">
                라이브러리로 가기
              </Link>
              <Link className="workbench-button" href="/jobs">
                작업 기록 보기
              </Link>
            </div>
          }
        />
      </div>
    </WorkbenchShell>
  );
}
