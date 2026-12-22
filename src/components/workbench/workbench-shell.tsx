"use client";

import "./workbench-workflow.css";
import { Suspense } from "react";
import { ProfileProvider } from "./profile-context";
import { DatasetContextProvider } from "./dataset-context";
import { WorkbenchRail } from "./workbench-rail";
import { SystemNotices, SystemStatusProvider } from "./system-status";
import { UnknownAddressContext, WorkbenchBand } from "./workbench-band";

export default function WorkbenchShell({
  children,
  unknownAddress = false,
}: {
  children: React.ReactNode;
  /** The page for an address nothing answers (not-found.tsx). */
  unknownAddress?: boolean;
}) {
  return (
    <UnknownAddressContext.Provider value={unknownAddress}>
      <Suspense
        fallback={
          // The shell's columns without the rail; the band names the route.
          <div className="workbench-shell" lang="ko">
            <div />
            <main className="workbench-main">
              <div className="workbench-page">
                <WorkbenchBand />
                <p role="status">작업대를 불러오는 중…</p>
              </div>
            </main>
          </div>
        }
      >
        <ProfileProvider>
          <DatasetContextProvider>
            <SystemStatusProvider>
              <div className="workbench-shell" lang="ko">
                {/* The first stop of Tab on every page: past the rail
                  to the page's own controls. */}
                <a
                  className="workbench-button workbench-skip-link"
                  href="#workbench-main"
                  onClick={(event) => {
                    event.preventDefault();
                    document.getElementById("workbench-main")?.focus();
                  }}
                  data-keeps-object-edit
                >
                  본문으로 건너뛰기
                </a>
                <WorkbenchRail />
                <main
                  id="workbench-main"
                  className="workbench-main"
                  tabIndex={-1}
                >
                  <SystemNotices />
                  {children}
                </main>
              </div>
            </SystemStatusProvider>
          </DatasetContextProvider>
        </ProfileProvider>
      </Suspense>
    </UnknownAddressContext.Provider>
  );
}
