import { describe, expect, mock, test } from "bun:test";

// dataset-context.tsx imports the router hooks; only its pure helper is used.
mock.module("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

const { datasetLoadError, UNKNOWN_DATASET_MESSAGE } =
  await import("../../components/workbench/dataset-context");
const { WorkbenchApiError } = await import("../workbench-api");
const { jobListState, jobsAddress, jobsFilterFrom, jobsScopeFrom } =
  await import("../job-groups");
const {
  keepTitleBadge,
  myJobsFirst,
  NOTICE_CLOSE_MS,
  noticeNeedsAction,
  noticesOnScreen,
  selfClosingNoticeIds,
  titleWithBadge,
} = await import("../job-notifications");
const { bandDatasetLine, documentTitle, isWorkbenchSegment } =
  await import("../workbench-navigation");

describe("작업 기록 address", () => {
  const read = (address: string) => {
    const parameters = new URLSearchParams(address.split("?")[1] ?? "");
    return {
      filter: jobsFilterFrom(parameters),
      scope: jobsScopeFrom(parameters),
      q: parameters.get("q") ?? "",
    };
  };

  test("a chip, words and a scope are written and read back", () => {
    const attention = jobsAddress("", { filter: "attention" });
    expect(attention).toBe("/jobs?filter=attention");
    const everyone = jobsAddress(attention.slice(5), { scope: "everyone" });
    expect(read(everyone)).toEqual({
      filter: "attention",
      scope: "everyone",
      q: "",
    });
    const searched = jobsAddress(everyone.slice(5), { q: " tray_sorting " });
    expect(read(searched)).toEqual({
      filter: "attention",
      scope: "everyone",
      q: "tray_sorting",
    });
    // Defaults are left out of the address.
    expect(jobsAddress(searched.slice(5), { filter: "all", q: "" })).toBe(
      "/jobs?scope=everyone",
    );
    expect(jobsAddress("?scope=everyone", { scope: "mine" })).toBe("/jobs");
  });

  test("a link without a scope: words or a dataset mean every user's jobs", () => {
    // A job card's link and a dataset's link look at every user's jobs.
    expect(read("/jobs?q=abc").scope).toBe("everyone");
    expect(read("/jobs?dataset=d1").scope).toBe("everyone");
    expect(read("/jobs?filter=attention")).toEqual({
      filter: "attention",
      scope: "mine",
      q: "",
    });
    expect(read("/jobs?filter=nonsense").filter).toBe("all");
    // My own search keeps "mine" written, the dataset stays.
    expect(jobsAddress("?dataset=d1", { scope: "mine" })).toBe(
      "/jobs?dataset=d1&scope=mine",
    );
    expect(jobsAddress("", { q: "abc" })).toBe("/jobs?q=abc&scope=mine");
  });
});

describe("작업 기록 list state", () => {
  const base = {
    scope: "mine" as const,
    profilesLoading: false,
    hasProfile: true,
    loading: false,
    error: null,
    listed: 3,
  };
  test("my jobs wait for a user", () => {
    expect(
      jobListState({ ...base, hasProfile: false, profilesLoading: true }),
    ).toBe("profiles_loading");
    expect(jobListState({ ...base, hasProfile: false })).toBe("no_profile");
    // Every user's jobs need no user.
    expect(
      jobListState({ ...base, hasProfile: false, scope: "everyone" }),
    ).toBe("ready");
  });
  test("no count before the first answer or after a failed one", () => {
    expect(jobListState({ ...base, loading: true })).toBe("loading");
    expect(jobListState({ ...base, error: "x", listed: 0 })).toBe("failed");
    // Rows already shown stay, with the delay notice.
    expect(jobListState({ ...base, error: "x" })).toBe("ready");
  });
});

describe("job notices and the dock", () => {
  const job = (id: string, profile_id = "me") =>
    ({ id, profile_id }) as unknown as import("../workbench-api").Job;
  test("finished jobs close by themselves, failures stay", () => {
    expect(NOTICE_CLOSE_MS).toBe(8000);
    expect(
      selfClosingNoticeIds([
        { job: job("a"), tone: "succeeded" },
        { job: job("b"), tone: "failed" },
        { job: job("c"), tone: "succeeded" },
      ]),
    ).toEqual(["a", "c"]);
  });
  // An import that ended with a next step, as the server's result has it.
  const imported = (id: string, result: Record<string, unknown>) =>
    ({
      id,
      profile_id: "me",
      kind: "hf.import",
      status: "succeeded",
      result,
    }) as unknown as import("../workbench-api").Job;
  test("a finished job with a next step stays like a failure", () => {
    const notices = [
      {
        job: imported("unregistered", {
          registered: false,
          partial_failure: true,
          registration_problem: "failed",
        }),
        tone: "succeeded" as const,
      },
      {
        job: imported("in-trash", {
          registered: false,
          registration_problem: "path_in_trash",
        }),
        tone: "succeeded" as const,
      },
      {
        job: imported("not-openable", {
          registered: true,
          readiness: "invalid",
        }),
        tone: "succeeded" as const,
      },
      {
        job: imported("ready", { registered: true, readiness: "ready" }),
        tone: "succeeded" as const,
      },
      {
        job: { ...job("emptied"), result: { partial_failure: true } },
        tone: "succeeded" as const,
      },
    ];
    expect(notices.map(noticeNeedsAction)).toEqual([
      true,
      true,
      true,
      false,
      true,
    ]);
    expect(selfClosingNoticeIds(notices)).toEqual(["ready"]);
  });
  test("past three, failures and next steps stay on screen", () => {
    const ok = (id: string) => ({ job: job(id), tone: "succeeded" as const });
    const failed = (id: string) => ({ job: job(id), tone: "failed" as const });
    // Newest first, the failure last: it is kept, the oldest success gives way.
    const four = noticesOnScreen([ok("a"), ok("b"), ok("c"), failed("f")], 3);
    expect(four.shown.map((notice) => notice.job.id)).toEqual(["a", "b", "f"]);
    expect(four.hidden).toBe(1);
    // Three new successes after a failure: the failure stays.
    const pushed = noticesOnScreen([ok("x"), ok("y"), ok("z"), failed("f")], 3);
    expect(pushed.shown.map((notice) => notice.job.id)).toContain("f");
    // Four failures: three shown, one counted.
    const failures = noticesOnScreen(
      [failed("1"), failed("2"), failed("3"), failed("4")],
      3,
    );
    expect(failures.shown.map((notice) => notice.job.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(failures.hidden).toBe(1);
    // Only a success on screen closes by itself; one waiting is not yet seen.
    const waiting = noticesOnScreen(
      [failed("1"), failed("2"), failed("3"), ok("w")],
      3,
    );
    expect(selfClosingNoticeIds(waiting.shown)).toEqual([]);
    expect(noticesOnScreen([ok("a")], 3)).toEqual({
      shown: [ok("a")],
      hidden: 0,
    });
  });
  test("my jobs first, each part in its order", () => {
    const jobs = [job("1", "x"), job("2"), job("3", "y"), job("4")];
    expect(myJobsFirst(jobs, "me").map((item) => item.id)).toEqual([
      "2",
      "4",
      "1",
      "3",
    ]);
    expect(myJobsFirst(jobs, undefined).map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
  });
});

describe("tab titles", () => {
  test("page · dataset · DatasetUI", () => {
    expect(documentTitle("검증", "tray_sorting_01")).toBe(
      "검증 · tray_sorting_01 · DatasetUI",
    );
    expect(documentTitle("작업 기록")).toBe("작업 기록 · DatasetUI");
    expect(documentTitle(null)).toBe("DatasetUI");
  });
  test("the job dock's badge survives a page's new title", () => {
    const notices = [{ job: { id: "a" } as never, tone: "failed" as const }];
    const badged = titleWithBadge("작업 기록 · DatasetUI", notices);
    expect(badged).toBe("(실패 1) 작업 기록 · DatasetUI");
    expect(keepTitleBadge(badged, "라이브러리 · DatasetUI")).toBe(
      "(실패 1) 라이브러리 · DatasetUI",
    );
    expect(keepTitleBadge("작업 기록 · DatasetUI", "합치기 · DatasetUI")).toBe(
      "합치기 · DatasetUI",
    );
  });
});

describe("band and rail while a dataset loads", () => {
  const dataset = { codebase_version: "v3.0", total_episodes: 12 };
  test("loading is not a request to choose", () => {
    expect(
      bandDatasetLine(null, { datasetId: "d", loading: true, error: null }),
    ).toBe("데이터셋 정보를 불러오는 중…");
    expect(
      bandDatasetLine(null, { datasetId: "d", loading: false, error: "x" }),
    ).toBe("데이터셋을 확인할 수 없습니다");
    expect(
      bandDatasetLine(null, { datasetId: "", loading: false, error: null }),
    ).toBe("데이터셋을 선택하세요");
    expect(
      bandDatasetLine(dataset, { datasetId: "d", loading: false, error: null }),
    ).toBe("v3.0 · 12 EP");
  });
  test("an unknown id reads in Korean", () => {
    expect(
      datasetLoadError(new WorkbenchApiError("Dataset not found", 404)),
    ).toBe(UNKNOWN_DATASET_MESSAGE);
    expect(UNKNOWN_DATASET_MESSAGE).toContain("데이터셋을 찾을 수 없습니다");
    expect(datasetLoadError(new WorkbenchApiError("다른 이유", 500))).toBe(
      "다른 이유",
    );
    expect(datasetLoadError("x")).toBe(
      "선택한 데이터셋을 불러오지 못했습니다.",
    );
  });
});

describe("unknown addresses", () => {
  test("a workbench page's name is never a Hugging Face org", () => {
    expect(isWorkbenchSegment("jobs")).toBe(true);
    expect(isWorkbenchSegment("Library")).toBe(true);
    expect(isWorkbenchSegment("datasets")).toBe(true);
    expect(isWorkbenchSegment("lerobot")).toBe(false);
    expect(isWorkbenchSegment("rainbowrobotics")).toBe(false);
  });
});
