import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  isUnreadableDetail,
  knownDetailMessage,
  REFUSAL_MESSAGES,
  NETWORK_ERROR_MESSAGE,
  statusMessage,
  timeoutMessage,
  validationItemMessage,
  validationMessage,
} from "../request-errors";
import {
  READ_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  WorkbenchApiError,
  exportDatasetToNas,
  listProfiles,
  renameDataset,
  requestJson,
} from "../workbench-api";
import {
  APPROVE_TIMEOUT_MS,
  approveSegmentationBatchItem,
  approveSegmentationPreview,
} from "../segmentation-api";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("422 items in Korean", () => {
  test("names the field and its rule", () => {
    expect(
      validationItemMessage({
        type: "string_pattern_mismatch",
        loc: ["body", "output_name"],
        msg: "String should match pattern '^[A-Za-z0-9]...'",
        ctx: { pattern: "^[A-Za-z0-9]..." },
      }),
    ).toBe(
      "출력 이름: 영문·숫자와 . _ - 만, 영문·숫자로 시작·끝, 96자 이하, '..' 불가",
    );
    expect(
      validationItemMessage({
        type: "missing",
        loc: ["body", "destination"],
        msg: "Field required",
      }),
    ).toBe("저장 위치을(를) 입력하세요.");
    expect(
      validationItemMessage({
        type: "less_than_equal",
        loc: ["body", "port"],
        msg: "Input should be less than or equal to 65535",
        ctx: { le: 65535 },
      }),
    ).toBe("포트: 65535 이하여야 합니다.");
    expect(
      validationItemMessage({
        type: "too_long",
        loc: ["body", "dataset_ids"],
        msg: "List should have at most 50 items after validation, not 51",
        ctx: { max_length: 50 },
      }),
    ).toBe("데이터셋 선택: 50개 이하로 고르세요.");
  });

  test("fixed choices read as the screen names them", () => {
    expect(
      validationItemMessage({
        type: "literal_error",
        loc: ["body", "visibility"],
        msg: "Input should be 'private' or 'public'",
        ctx: { expected: "'private' or 'public'" },
      }),
    ).toBe("공개 범위: 비공개(private) 또는 공개(public) 중 하나여야 합니다.");
    expect(
      validationItemMessage({
        type: "literal_error",
        loc: ["body", "mode"],
        msg: "Input should be 'quick', 'full' or 'export_gate'",
        ctx: { expected: "'quick', 'full' or 'export_gate'" },
      }),
    ).toBe(
      "검사 방식: 빠른 검사(quick), 전체 검사(full) 또는 내보내기 검사(export_gate) 중 하나여야 합니다.",
    );
    // A value the screen has no word for stays as sent.
    expect(
      validationItemMessage({
        type: "literal_error",
        loc: ["query", "result_detail"],
        msg: "Input should be 'full' or 'summary'",
        ctx: { expected: "'full' or 'summary'" },
      }),
    ).toBe("result_detail: 'full' 또는 'summary' 중 하나여야 합니다.");
  });

  test("server validator sentences are said in Korean", () => {
    expect(
      validationItemMessage({
        type: "value_error",
        loc: ["body", "host"],
        msg: "Value error, target must be a private network address",
      }),
    ).toContain("사내망 IP");
    // A sentence without a translation keeps its field name.
    expect(
      validationItemMessage({
        type: "value_error",
        loc: ["body", "name"],
        msg: "Value error, something new",
      }),
    ).toBe("이름: something new");
    // An API name people never type (segmentation's "prompts") stays out of
    // the server's own sentence.
    expect(
      validationItemMessage({
        type: "value_error",
        loc: ["body", "spec", "prompts", 0],
        msg: "Value error, 각 영역에 텍스트, 점 또는 박스를 지정하세요.",
      }),
    ).toBe("각 영역에 텍스트, 점 또는 박스를 지정하세요.");
  });

  test("a list reads as one message without repeats", () => {
    const item = {
      type: "missing",
      loc: ["body", "username"],
      msg: "Field required",
    };
    expect(validationMessage([item, item])).toBe(
      "입력을 확인하세요 · PC 계정을(를) 입력하세요.",
    );
    expect(validationMessage([{ nothing: true }])).toBeNull();
  });

  test("answers without a server sentence say what happened", () => {
    expect(statusMessage(502)).toContain("잠시 연결할 수 없습니다 (502)");
    expect(statusMessage(500)).toContain("처리하지 못했습니다 (500)");
    expect(statusMessage(504)).toContain("작업 기록에서 접수 여부");
    expect(statusMessage(403)).toContain("권한");
    expect(statusMessage(418)).toBe("요청을 완료하지 못했습니다 (418).");
  });
});

describe("requestJson failures", () => {
  test("a request that never reaches the server is status 0 in Korean", async () => {
    globalThis.fetch = mock(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const error = await listProfiles().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkbenchApiError);
    expect((error as WorkbenchApiError).status).toBe(0);
    expect((error as WorkbenchApiError).code).toBe("network_error");
    expect((error as Error).message).toBe(NETWORK_ERROR_MESSAGE);
  });

  test("a cancelled request stays an AbortError", async () => {
    globalThis.fetch = mock(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    }) as unknown as typeof fetch;
    const error = await listProfiles().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("AbortError");
  });

  test("a 422 list and a proxy error page read in Korean", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          detail: [
            {
              type: "value_error",
              loc: ["body", "output_name"],
              msg: "Value error, invalid output name",
            },
          ],
        },
        { status: 422 },
      ),
    ) as unknown as typeof fetch;
    const refused = await exportDatasetToNas("d", "p", "a..b", "k").catch(
      (cause: unknown) => cause,
    );
    expect((refused as WorkbenchApiError).status).toBe(422);
    expect((refused as Error).message).toBe(
      "입력을 확인하세요 · 출력 이름 규칙: 영문·숫자와 . _ - 만, 영문·숫자로 시작·끝, 96자 이하, '..' 불가.",
    );

    globalThis.fetch = mock(
      async () => new Response("<html>Bad Gateway</html>", { status: 502 }),
    ) as unknown as typeof fetch;
    const gateway = await listProfiles().catch((cause: unknown) => cause);
    expect((gateway as WorkbenchApiError).status).toBe(502);
    expect((gateway as Error).message).toBe(statusMessage(502));
  });
});

describe("answers without a readable detail", () => {
  test("reason phrases and HTML pages are not shown as they are", () => {
    expect(isUnreadableDetail("Internal Server Error")).toBe(true);
    expect(isUnreadableDetail("502 Bad Gateway")).toBe(true);
    expect(isUnreadableDetail("  not   found ")).toBe(true);
    expect(isUnreadableDetail("<html><body>oops</body></html>")).toBe(true);
    expect(isUnreadableDetail("")).toBe(true);
    // A server sentence stays (screens map some of them by their words).
    expect(isUnreadableDetail("Dataset not found")).toBe(false);
    expect(isUnreadableDetail("A recipe with this name already exists")).toBe(
      false,
    );
    expect(isUnreadableDetail("같은 이름이 있습니다.")).toBe(false);
  });

  test("FastAPI's default 500 detail becomes the Korean status sentence", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ detail: "Internal Server Error" }, { status: 500 }),
    ) as unknown as typeof fetch;
    const error = await renameDataset("d", "new-name", "old-name").catch(
      (cause: unknown) => cause,
    );
    expect((error as WorkbenchApiError).status).toBe(500);
    expect((error as Error).message).toBe(statusMessage(500));

    globalThis.fetch = mock(
      async () =>
        new Response("Internal Server Error", {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        }),
    ) as unknown as typeof fetch;
    const plain = await listProfiles().catch((cause: unknown) => cause);
    expect((plain as Error).message).toBe(statusMessage(500));

    globalThis.fetch = mock(async () =>
      Response.json(
        { detail: { code: "x", message: "Service Unavailable" } },
        { status: 503 },
      ),
    ) as unknown as typeof fetch;
    const coded = await listProfiles().catch((cause: unknown) => cause);
    expect((coded as Error).message).toBe(statusMessage(503));
    expect((coded as WorkbenchApiError).code).toBe("x");
  });
});

/** A fetch that answers only when its signal aborts (a server that hangs). */
function hangingFetch() {
  return mock(
    (_path: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const abort = () =>
          reject(new DOMException("The operation was aborted.", "AbortError"));
        // fetch refuses an already aborted signal at once
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener("abort", abort);
      }),
  );
}

describe("request time limit", () => {
  test("a read the server never answers ends in Korean", async () => {
    globalThis.fetch = hangingFetch() as unknown as typeof fetch;
    const error = await requestJson("/api/v1/profiles", {
      timeoutMs: 20,
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkbenchApiError);
    expect((error as WorkbenchApiError).code).toBe("request_timeout");
    expect((error as WorkbenchApiError).status).toBe(0);
    expect((error as Error).message).toBe(timeoutMessage(1, false));
    expect(timeoutMessage(60, false)).toBe(
      "서버가 60초 안에 응답하지 않았습니다. 잠시 뒤 다시 시도하세요.",
    );
  });

  test("a write says it may have been carried out", async () => {
    globalThis.fetch = hangingFetch() as unknown as typeof fetch;
    const error = await requestJson("/api/v1/jobs", {
      method: "POST",
      body: "{}",
      timeoutMs: 1000,
    }).catch((cause: unknown) => cause);
    expect((error as WorkbenchApiError).code).toBe("request_timeout");
    expect((error as Error).message).toContain("서버가 1초 안에");
    expect((error as Error).message).toContain("이미 처리되었을 수 있으니");
    expect((error as Error).message).toContain("확인한 뒤 다시 시도하세요");
  });

  test("the defaults are 60 s for reads and 120 s for writes", async () => {
    const delays: number[] = [];
    const originalTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return originalTimeout(handler, 0);
    }) as typeof setTimeout;
    globalThis.fetch = hangingFetch() as unknown as typeof fetch;
    try {
      const read = await listProfiles().catch((cause: unknown) => cause);
      const write = await renameDataset("d", "x", "y").catch(
        (cause: unknown) => cause,
      );
      expect(delays).toEqual([READ_TIMEOUT_MS, WRITE_TIMEOUT_MS]);
      expect(READ_TIMEOUT_MS).toBe(60_000);
      expect(WRITE_TIMEOUT_MS).toBe(120_000);
      expect((read as Error).message).toBe(timeoutMessage(60, false));
      expect((write as Error).message).toBe(timeoutMessage(120, true));
    } finally {
      globalThis.setTimeout = originalTimeout;
    }
  });

  test("an approval waits ten minutes and says so in minutes", async () => {
    const delays: number[] = [];
    const originalTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return originalTimeout(handler, 0);
    }) as typeof setTimeout;
    globalThis.fetch = hangingFetch() as unknown as typeof fetch;
    try {
      const preview = await approveSegmentationPreview("p", "u", "h").catch(
        (cause: unknown) => cause,
      );
      const item = await approveSegmentationBatchItem("b", "i", "u", "h").catch(
        (cause: unknown) => cause,
      );
      expect(delays).toEqual([APPROVE_TIMEOUT_MS, APPROVE_TIMEOUT_MS]);
      expect(APPROVE_TIMEOUT_MS).toBe(600_000);
      expect((preview as WorkbenchApiError).code).toBe("request_timeout");
      expect((item as Error).message).toBe(timeoutMessage(600, true));
      expect(timeoutMessage(600, true)).toContain("서버가 10분 안에");
      // The defaults keep their seconds.
      expect(timeoutMessage(120, true)).toContain("서버가 120초 안에");
      expect(timeoutMessage(60, false)).toContain("서버가 60초 안에");
    } finally {
      globalThis.setTimeout = originalTimeout;
    }
  });

  test("no limit for a call known to be long", async () => {
    let answer: ((response: Response) => void) | undefined;
    globalThis.fetch = mock(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    ) as unknown as typeof fetch;
    const delays: number[] = [];
    const originalTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return originalTimeout(handler, delay);
    }) as typeof setTimeout;
    try {
      const pending = requestJson<{ ok: boolean }>("/api/v1/long", {
        method: "POST",
        timeoutMs: null,
      });
      expect(delays).toEqual([]);
      answer?.(Response.json({ ok: true }));
      expect(await pending).toEqual({ ok: true });
    } finally {
      globalThis.setTimeout = originalTimeout;
    }
  });

  test("the caller's own signal still cancels as an AbortError", async () => {
    globalThis.fetch = hangingFetch() as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = requestJson("/api/v1/profiles", {
      signal: controller.signal,
    }).catch((cause: unknown) => cause);
    controller.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("AbortError");

    const already = new AbortController();
    already.abort();
    const early = await requestJson("/api/v1/profiles", {
      signal: already.signal,
    }).catch((cause: unknown) => cause);
    expect((early as DOMException).name).toBe("AbortError");
  });

  test("an answer in time is unchanged", async () => {
    globalThis.fetch = mock(async () =>
      Response.json([{ id: "p" }]),
    ) as unknown as typeof fetch;
    expect(await requestJson("/api/v1/profiles", { timeoutMs: 50 })).toEqual([
      { id: "p" },
    ]);
  });
});

describe("known server sentences", () => {
  test("a local dataset id the server does not know", () => {
    expect(
      knownDetailMessage(
        "/api/v1/datasets/x/flags?p=1",
        404,
        "Dataset not found",
      ),
    ).toContain("데이터셋을 찾을 수 없습니다");
  });
  test("a Hugging Face name and other statuses stay as sent", () => {
    expect(
      knownDetailMessage("/api/v1/hf/imports", 404, "Dataset not found"),
    ).toBeNull();
    expect(
      knownDetailMessage("/api/v1/datasets/x", 409, "Dataset not found"),
    ).toBeNull();
    expect(
      knownDetailMessage("/api/v1/datasets/x", 404, "Recipe not found"),
    ).toBeNull();
  });
});

describe("job request refusals in Korean", () => {
  test("a recipe run refused for its revision or a missing recipe", () => {
    expect(
      knownDetailMessage(
        "/api/v1/recipes/r/runs",
        409,
        "The recipe belongs to a different dataset revision",
      ),
    ).toBe(REFUSAL_MESSAGES.recipe_revision_changed);
    expect(
      knownDetailMessage("/api/v1/recipes/r/runs", 404, "Recipe not found"),
    ).toBe(REFUSAL_MESSAGES.recipe_not_found);
    // A recipe save keeps its own sentence (curationRecipeError).
    expect(
      knownDetailMessage(
        "/api/v1/recipes/r",
        409,
        "The recipe belongs to a different dataset revision",
      ),
    ).toBeNull();
  });
  test("merge, check and delivery refusals", () => {
    expect(
      knownDetailMessage(
        "/api/v1/datasets/merge",
        409,
        "Every merge source must be ready",
      ),
    ).toBe(REFUSAL_MESSAGES.merge_sources_not_ready);
    for (const path of [
      "/api/v1/datasets/x/validations",
      "/api/v1/datasets/x/conversions/v2.1",
      "/api/v1/datasets/x/deliveries/nas",
    ])
      expect(knownDetailMessage(path, 409, "Dataset is not ready")).toBe(
        REFUSAL_MESSAGES.dataset_not_ready,
      );
    expect(
      knownDetailMessage(
        "/api/v1/datasets/x/deliveries/huggingface",
        503,
        "Job queue unavailable",
      ),
    ).toBe(REFUSAL_MESSAGES.queue_unavailable);
    expect(
      knownDetailMessage("/api/v1/datasets/merge", 404, "Profile not found"),
    ).toBe(REFUSAL_MESSAGES.profile_not_found);
    expect(
      knownDetailMessage(
        "/api/v1/datasets/merge",
        409,
        "idempotency key is already bound to a different request",
      ),
    ).toBe(REFUSAL_MESSAGES.idempotency_conflict);
  });
  test("a server sentence already in Korean stays", () => {
    expect(
      knownDetailMessage(
        "/api/v1/datasets/x/deliveries/pc/password",
        409,
        "임시 비밀번호 저장소를 먼저 설정하세요.",
      ),
    ).toBeNull();
  });
});

describe("one sentence per refusal, the same as the server's", () => {
  // The backend's datasetui/api/messages.py holds the same strings: change
  // both sides together.
  test("the table holds exactly these sentences", () => {
    expect(REFUSAL_MESSAGES).toEqual({
      dataset_not_found:
        "데이터셋을 찾을 수 없습니다. 지워졌거나 주소가 바뀌었을 수 있으니 라이브러리에서 다시 고르세요.",
      profile_not_found:
        "사용자를 찾을 수 없습니다. 보관되었거나 지워졌을 수 있으니 사용자 화면에서 다시 고르세요.",
      profile_name_exists:
        "같은 이름의 사용자가 이미 있습니다(보관된 사용자 포함). 다른 이름을 쓰거나, 보관된 사용자라면 사용자 화면에서 되살리세요.",
      flag_conflict:
        "다른 창이나 다른 사용자가 검토 표시(Flag)를 먼저 바꿨습니다. 화면을 새로 고쳐 최신 표시를 불러온 뒤 다시 바꾸세요.",
      queue_unavailable:
        "작업 대기열에 연결할 수 없어 작업을 시작하지 못했습니다. 잠시 후 다시 시도하세요. 반복되면 관리자에게 알려 주세요.",
      idempotency_conflict:
        "같은 요청이 다른 내용으로 이미 접수되어 있습니다. 화면을 새로 고친 뒤 다시 시도하세요.",
      dataset_or_profile_not_found:
        "데이터셋 또는 사용자를 찾을 수 없습니다. 라이브러리와 사용자 화면을 새로 고친 뒤 다시 고르세요.",
      recipe_not_found:
        "Recipe를 찾을 수 없습니다. 숨겨졌거나 다른 사용자의 Recipe일 수 있으니 「다시 불러오기」로 목록을 새로 읽은 뒤 다시 고르세요.",
      recipe_revision_changed:
        "Recipe를 저장한 뒤 원본 데이터셋이 바뀌었거나 지금 쓸 수 없습니다. 「다시 불러오기」로 상태를 새로 읽으세요. 원본이 바뀌었다면 이 Recipe는 「이전 리비전 Recipe」로 옮겨지니, 거기서 「불러오기」로 열어 현재 원본에 맞춰 새로 저장한 뒤 실행하세요.",
      merge_sources_not_ready:
        "합칠 원본 중 준비되지 않았거나 읽을 수 없는 데이터셋이 있습니다. 라이브러리에서 원본 상태를 확인한 뒤 다시 요청하세요.",
      dataset_not_ready:
        "데이터셋이 아직 준비되지 않았거나 지금 읽을 수 없습니다. 라이브러리에서 상태를 확인한 뒤 다시 시도하세요.",
    });
  });
  test("every English refusal is said with the table's sentence", () => {
    const cases: [string, number, string, keyof typeof REFUSAL_MESSAGES][] = [
      ["/api/v1/datasets/x", 404, "Dataset not found", "dataset_not_found"],
      ["/api/v1/profiles/p", 404, "Profile not found", "profile_not_found"],
      ["/api/v1/datasets/merge", 404, "Profile not found", "profile_not_found"],
      [
        "/api/v1/profiles",
        409,
        "A profile with this name already exists",
        "profile_name_exists",
      ],
      [
        "/api/v1/datasets/x/flags",
        409,
        "Flags changed in another session",
        "flag_conflict",
      ],
      [
        "/api/v1/datasets/merge",
        503,
        "Job queue unavailable",
        "queue_unavailable",
      ],
      [
        "/api/v1/recipes/r/runs",
        409,
        "idempotency key is already bound to a different request",
        "idempotency_conflict",
      ],
      [
        "/api/v1/datasets/x/deliveries/nas",
        404,
        "Dataset or profile not found",
        "dataset_or_profile_not_found",
      ],
      ["/api/v1/recipes/r/runs", 404, "Recipe not found", "recipe_not_found"],
      [
        "/api/v1/recipes/r/runs",
        409,
        "The recipe belongs to a different dataset revision",
        "recipe_revision_changed",
      ],
      [
        "/api/v1/datasets/merge",
        409,
        "Every merge source must be ready",
        "merge_sources_not_ready",
      ],
      [
        "/api/v1/datasets/x/validations",
        409,
        "Dataset is not ready",
        "dataset_not_ready",
      ],
    ];
    for (const [path, status, detail, key] of cases)
      expect(knownDetailMessage(path, status, detail)).toBe(
        REFUSAL_MESSAGES[key],
      );
  });
  test("the server's own sentence passes as it is", () => {
    for (const sentence of Object.values(REFUSAL_MESSAGES))
      expect(knownDetailMessage("/api/v1/recipes/r/runs", 409, sentence)).toBe(
        null,
      );
  });
});
