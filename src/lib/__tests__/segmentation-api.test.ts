import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  approveSegmentationPreview,
  createSegmentationPreview,
  isSegmentationPreviewResult,
  segmentationFrameUrl,
  createSegmentationBatch,
  exportSegmentationBatch,
  invalidateSegmentationBatchItem,
  listSegmentationBatches,
  approveSegmentationBatchItem,
  checkSegmentationOutputName,
  getSegmentationActivity,
  getSegmentationCoverage,
  getSegmentationWorkspaceImpact,
  listSegmentationBatchExports,
  rerunSegmentationBatchItems,
  archiveSegmentationTemplate,
  attachSegmentationBatchPreview,
  batchItemPreviewKey,
  compareSegmentationTemplate,
  getSegmentationReuseWarnings,
  listSegmentationTemplates,
  restoreSegmentationTemplate,
  exportSegmentationDataset,
  getSegmentationBatch,
  retrySegmentationBatch,
} from "../segmentation-api";
import { NETWORK_ERROR_MESSAGE } from "../request-errors";
import {
  JOB_ACCEPTED_EVENT,
  WorkbenchApiError,
  type Job,
} from "../workbench-api";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("segmentation API client", () => {
  test("template, reuse warning and preview attachment calls", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const call = (index: number) => ({
      url: String(fetchMock.mock.calls[index]?.[0]),
      init: fetchMock.mock.calls[index]?.[1] as RequestInit | undefined,
    });
    await listSegmentationTemplates("owner");
    expect(call(0).url).toBe("/api/v1/segmentation/templates?profile_id=owner");
    await listSegmentationTemplates("owner", { archived: true });
    expect(call(1).url).toBe(
      "/api/v1/segmentation/templates?profile_id=owner&archived=true",
    );
    await archiveSegmentationTemplate("t/1", "owner");
    expect(call(2).url).toBe("/api/v1/segmentation/templates/t%2F1/archive");
    expect(call(2).init?.method).toBe("POST");
    await restoreSegmentationTemplate("t", "owner");
    expect(call(3).url).toBe("/api/v1/segmentation/templates/t/restore");
    expect(JSON.parse(call(3).init?.body as string)).toEqual({
      profile_id: "owner",
    });
    const input = {
      profile_id: "owner",
      name: "작업 영역",
      dataset_id: "d",
      fingerprint: null,
      cameras: [],
    };
    await compareSegmentationTemplate("t", input);
    expect(call(4).url).toBe("/api/v1/segmentation/templates/t/compare");
    expect(JSON.parse(call(4).init?.body as string)).toEqual(input);
    await getSegmentationReuseWarnings("t", "owner", ["front", "left"], true);
    expect(call(5).url).toBe(
      "/api/v1/segmentation/templates/t/reuse-warnings?profile_id=owner&video_keys=front&video_keys=left&same_camera_setup_confirmed=true",
    );
    await getSegmentationReuseWarnings("t", "owner", ["front"], false);
    expect(call(6).url).toBe(
      "/api/v1/segmentation/templates/t/reuse-warnings?profile_id=owner&video_keys=front",
    );
    // Sharing an object binds many previews; each answer is the summary.
    await attachSegmentationBatchPreview("b", "i", "owner", "p", "summary");
    expect(call(7).url).toBe(
      "/api/v1/segmentation/batches/b/items/i/preview?detail=summary",
    );
    await attachSegmentationBatchPreview("b", "i", "owner", "p");
    expect(call(8).url).toBe("/api/v1/segmentation/batches/b/items/i/preview");
  });

  test("a batch item's new preview takes a key in the batch's range", () => {
    const batch = "11111111-1111-4111-8111-111111111111";
    const item = "22222222-2222-4222-8222-222222222222";
    const first = batchItemPreviewKey(batch, item);
    const second = batchItemPreviewKey(batch, item);
    // The job list folds "seg-batch:<batch>:..." keys into the batch's row
    // and "묶음 중지" stops them; every click is a new request.
    expect(first.startsWith(`seg-batch:${batch}:${item}:`)).toBe(true);
    expect(second).not.toBe(first);
    // PreviewCreate.idempotency_key allows 160 characters.
    expect(first.length).toBeLessThanOrEqual(160);
  });

  test("the batch list asks for one dataset's compact rows", async () => {
    const fetchMock = mock(async () => Response.json({ batches: [] }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await listSegmentationBatches("owner", "source");
    const url = new URL(
      String(fetchMock.mock.calls[0]?.[0]),
      "http://localhost",
    );
    expect(url.pathname).toBe("/api/v1/segmentation/batches");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      profile_id: "owner",
      dataset_id: "source",
      compact: "true",
      limit: "100",
    });
    // "더 보기" asks for the next page.
    await listSegmentationBatches("owner", "source", { offset: 100 });
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("offset=100");
  });

  test("batch review calls", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const call = (index: number) => ({
      url: String(fetchMock.mock.calls[index]?.[0]),
      init: fetchMock.mock.calls[index]?.[1] as RequestInit | undefined,
    });
    await rerunSegmentationBatchItems("b/1", "owner", ["i1", "i2"]);
    expect(call(0).url).toBe("/api/v1/segmentation/batches/b%2F1/rerun");
    expect(JSON.parse(call(0).init?.body as string)).toEqual({
      profile_id: "owner",
      item_ids: ["i1", "i2"],
    });
    await approveSegmentationBatchItem("b", "i", "owner", "h", "summary");
    expect(call(1).url).toBe(
      "/api/v1/segmentation/batches/b/items/i/approve?detail=summary",
    );
    await getSegmentationCoverage("owner", "d");
    expect(call(2).url).toBe(
      "/api/v1/segmentation/coverage?profile_id=owner&dataset_id=d",
    );
    await getSegmentationActivity("d");
    expect(call(3).url).toBe("/api/v1/segmentation/activity?dataset_id=d");
    await checkSegmentationOutputName("seg out");
    expect(call(4).url).toBe("/api/v1/segmentation/output-name?name=seg+out");
    await listSegmentationBatchExports("b", "owner");
    expect(call(5).url).toBe(
      "/api/v1/segmentation/batches/b/exports?profile_id=owner",
    );
    await getSegmentationWorkspaceImpact(
      {
        profile_id: "owner",
        dataset_id: "d",
        episode_index: 3,
        video_key: "front",
      },
      { revision: 2, metadata_revision: "m", stale: false, objects: [] },
      [],
      "preview",
    );
    expect(call(6).url).toBe("/api/v1/segmentation/workspace/impact");
    expect(JSON.parse(call(6).init?.body as string)).toEqual({
      profile_id: "owner",
      dataset_id: "d",
      episode_index: 3,
      video_key: "front",
      expected_revision: 2,
      metadata_revision: "m",
      objects: [],
      preview_id: "preview",
    });
    // Group scope, approved-only and an edge margin (0 too) are sent only when chosen.
    await exportSegmentationBatch(
      "b",
      "owner",
      "key",
      "out",
      false,
      "processed",
      false,
      "preview",
      { scope: "group", approvedOnly: true, edgeMarginPx: 0 },
    );
    expect(JSON.parse(call(7).init?.body as string)).toMatchObject({
      scope: "group",
      approved_only: true,
      edge_margin_px: 0,
    });
    await exportSegmentationBatch("b", "owner", "key", "out");
    const plain = JSON.parse(call(8).init?.body as string);
    expect(
      "scope" in plain || "approved_only" in plain || "edge_margin_px" in plain,
    ).toBe(false);
  });

  test("black previews use no image and carry grouped prompts plus manual protection", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job-1", status: "queued" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await createSegmentationPreview("owner", "intent", {
      dataset_id: "source",
      fingerprint: "a".repeat(64),
      episode_index: 0,
      video_key: "top",
      mode: "protect_foreground",
      render_mode: "black",
      camera_mode: "fixed",
      background_base64: "",
      prompts: [
        {
          object_id: 2,
          frame_index: 0,
          target: "protect",
          text: "board",
          points: [],
          box: null,
        },
      ],
      corrections: [],
      manual_regions: [{ box: [0.1, 0.2, 0.3, 0.4] }],
      selected_candidate_ids: ["2-1"],
      source_preview_id: "cache-id",
    });
    const body = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string,
    );
    expect(body.spec).toMatchObject({
      render_mode: "black",
      source_preview_id: "cache-id",
      selected_candidate_ids: ["2-1"],
      prompts: [{ object_id: 2 }],
    });
    expect("background_base64" in body.spec).toBe(false);
  });

  test("a white background is sent without an image, like black", async () => {
    const fetchMock = mock(async () => Response.json({ id: "job" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await createSegmentationPreview("owner", "intent", {
      dataset_id: "source",
      fingerprint: "f".repeat(64),
      episode_index: 0,
      video_key: "top",
      mode: "object_selection",
      render_mode: "white",
      camera_mode: "fixed",
      background_base64: "stale-image",
      prompts: [],
      corrections: [],
    });
    const body = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string,
    );
    expect(body.spec.render_mode).toBe("white");
    expect("background_base64" in body.spec).toBe(false);
  });

  test("a gray background is sent without an image as well", async () => {
    const fetchMock = mock(async () => Response.json({ id: "job" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await createSegmentationPreview("owner", "intent", {
      dataset_id: "source",
      fingerprint: "f".repeat(64),
      episode_index: 0,
      video_key: "top",
      mode: "object_selection",
      render_mode: "gray",
      camera_mode: "fixed",
      background_base64: "stale-image",
      prompts: [],
      corrections: [],
    });
    const body = JSON.parse(
      (fetchMock.mock.calls[0]?.[1] as RequestInit).body as string,
    );
    expect(body.spec.render_mode).toBe("gray");
    expect("background_base64" in body.spec).toBe(false);
  });

  test("batch request binds the exact episode-camera selection and setup confirmation", async () => {
    const fetchMock = mock(async () => Response.json({ id: "batch" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await createSegmentationBatch({
      profile_id: "owner",
      idempotency_key: "intent",
      template_id: "template",
      dataset_id: "source",
      fingerprint: "bound-hash",
      episode_indices: [2, 3],
      video_keys: ["top", "wrist"],
      same_camera_setup_confirmed: true,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/segmentation/batches");
    expect(
      JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string),
    ).toMatchObject({
      episode_indices: [2, 3],
      video_keys: ["top", "wrist"],
      same_camera_setup_confirmed: true,
      fingerprint: "bound-hash",
    });
  });

  test("batch export defaults distribution statistics off; edit invalidation persists", async () => {
    const fetchMock = mock(async () => Response.json({ id: "batch" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await exportSegmentationBatch("batch/id", "owner", "intent", "output");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/segmentation/batches/batch%2Fid/exports",
    );
    expect(
      JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string),
    ).toMatchObject({
      recompute_statistics: false,
      include_annotations: false,
      background: "preview",
    });
    await exportSegmentationBatch(
      "batch/id",
      "owner",
      "intent",
      "output",
      false,
      "processed",
      true,
      "white",
    );
    expect(
      JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string),
    ).toMatchObject({
      episodes: "processed",
      include_annotations: true,
      background: "white",
    });
    await invalidateSegmentationBatchItem("batch/id", "item/id", "owner");
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "/api/v1/segmentation/batches/batch%2Fid/items/item%2Fid/invalidate",
    );
  });
  test("preview request binds fingerprint and explicit erase correction", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job-1", status: "queued" }, { status: 202 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await createSegmentationPreview("profile-1", "intent-1", {
      dataset_id: "dataset-1",
      fingerprint: "a".repeat(64),
      episode_index: 2,
      video_key: "observation.images.top",
      mode: "replace_background",
      background_base64: "cG5n",
      prompts: [
        {
          frame_index: 4,
          target: "replace",
          text: "counter",
          points: [],
          box: null,
        },
      ],
      corrections: [
        {
          frame_index: 4,
          target: "replace",
          operation: "erase",
          radius: 0.02,
          points: [{ x: 0.4, y: 0.5 }],
        },
      ],
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/segmentation/previews");
    expect(JSON.parse(init.body as string)).toMatchObject({
      profile_id: "profile-1",
      idempotency_key: "intent-1",
      spec: {
        fingerprint: "a".repeat(64),
        corrections: [{ operation: "erase" }],
      },
    });
  });

  test("approval binds the immutable recipe hash", async () => {
    const fetchMock = mock(async () =>
      Response.json({ approval_token: "token" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await approveSegmentationPreview("preview/id", "profile-1", "b".repeat(64));
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/segmentation/previews/preview%2Fid/approve",
    );
    expect(
      JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string),
    ).toEqual({ profile_id: "profile-1", recipe_hash: "b".repeat(64) });
  });

  test("frame URL encodes the opaque camera key and API details are surfaced", async () => {
    const frameToken = "123e4567-e89b-12d3-a456-426614174000";
    expect(
      segmentationFrameUrl("dataset/id", 3, "cam/top", 7, frameToken),
    ).toBe(
      `/api/v1/segmentation/datasets/dataset%2Fid/frame?episode_index=3&video_key=cam%2Ftop&frame_index=7&frame_token=${frameToken}`,
    );
    globalThis.fetch = mock(async () =>
      Response.json(
        { detail: { message: "미리보기가 stale 상태입니다." } },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;
    await expect(
      approveSegmentationPreview("preview-1", "profile-1", "c".repeat(64)),
    ).rejects.toThrow("미리보기가 stale 상태입니다.");
  });

  test("completed preview result requires a string model identity", () => {
    const result = {
      preview_id: "preview-1",
      recipe_hash: "b".repeat(64),
      fingerprint: "a".repeat(64),
      frame_count: 42,
      model: "SAM 3.1",
      model_provenance: { checkpoint_sha256: "c".repeat(64) },
    };
    expect(isSegmentationPreviewResult(result)).toBe(true);
    expect(
      isSegmentationPreviewResult({ ...result, model: { name: "SAM 3.1" } }),
    ).toBe(false);
  });
});

test("validation errors show actionable messages without echoing payload", async () => {
  globalThis.fetch = mock(async () =>
    Response.json(
      {
        detail: [
          {
            msg: "Value error, 객체 2에 제외 힌트만 있습니다.",
            input: { secret: "do-not-display" },
          },
        ],
      },
      { status: 422 },
    ),
  ) as unknown as typeof fetch;
  await expect(
    approveSegmentationPreview("preview", "owner", "hash"),
  ).rejects.toThrow("객체 2에 제외 힌트만 있습니다.");
});

describe("robot body API client", () => {
  test("lists calibrations with filters and posts a calibration request", async () => {
    const {
      listRobotBodyCalibrations,
      createRobotBodyCalibration,
      robotBodySheetUrl,
    } = await import("../segmentation-api");
    const fetchMock = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/calibrations?"))
        return Response.json({
          calibrations: [{ id: "c1", status: "succeeded" }],
        });
      return Response.json({
        id: "job-9",
        status: "queued",
        kind: "robot_body.calibrate",
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const items = await listRobotBodyCalibrations("user", {
      datasetId: "ds",
      robotProfileId: "rby1m-v1.2-high-speed",
    });
    expect(items).toEqual([{ id: "c1", status: "succeeded" }]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("profile_id=user");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("dataset_id=ds");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "robot_profile_id=rby1m-v1.2-high-speed",
    );
    const job = await createRobotBodyCalibration({
      profile_id: "user",
      idempotency_key: "k",
      dataset_id: "ds",
      fingerprint: null,
      robot_profile_id: "rby1m-v1.2-high-speed",
      torso_deg: [0, -29.75, 67.57, -15.38, 0, 10],
      head_deg: [0, 49],
      cameras: {
        head: "observation.images.front",
        left_wrist: "observation.images.left",
        right_wrist: null,
      },
    });
    expect(job.id).toBe("job-9");
    const body = JSON.parse(
      (fetchMock.mock.calls[1]?.[1] as RequestInit).body as string,
    );
    expect(body).toMatchObject({
      robot_profile_id: "rby1m-v1.2-high-speed",
      cameras: { head: "observation.images.front" },
    });
    expect(robotBodySheetUrl("c1", "user")).toBe(
      "/api/v1/segmentation/robot-body/calibrations/c1/sheet.jpg?profile_id=user",
    );
  });
});

describe("segmentation requests use the workbench request helper", () => {
  test("a refusal keeps its status and the server's sentence", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          detail:
            "같은 이름의 데이터셋이 있습니다. 다른 출력 이름을 입력하세요.",
        },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;
    const error = await exportSegmentationBatch("b", "owner", "k", "out").catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(WorkbenchApiError);
    expect((error as WorkbenchApiError).status).toBe(409);
    expect((error as Error).message).toBe(
      "같은 이름의 데이터셋이 있습니다. 다른 출력 이름을 입력하세요.",
    );
  });

  test("a validator's own sentence reads without the API field name", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          detail: [
            {
              type: "value_error",
              loc: ["body", "spec", "prompts", 0],
              msg: "Value error, 각 영역에 텍스트, 점 또는 박스를 지정하세요.",
              input: { secret: "do-not-display" },
            },
          ],
        },
        { status: 422 },
      ),
    ) as unknown as typeof fetch;
    const error = await approveSegmentationPreview("p", "owner", "hash").catch(
      (cause: unknown) => cause,
    );
    expect((error as WorkbenchApiError).status).toBe(422);
    expect((error as Error).message).toBe(
      "입력을 확인하세요 · 각 영역에 텍스트, 점 또는 박스를 지정하세요.",
    );
  });

  test("a request that never reaches the server is said in Korean", async () => {
    globalThis.fetch = mock(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const error = await getSegmentationBatch("b", "owner").catch(
      (cause: unknown) => cause,
    );
    expect((error as WorkbenchApiError).status).toBe(0);
    expect((error as Error).message).toBe(NETWORK_ERROR_MESSAGE);
  });

  test("accepted jobs and queued batches tell the job dock at once", async () => {
    const originalWindow = globalThis.window;
    const page = new EventTarget();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: page,
    });
    try {
      const heard: Array<Job | null> = [];
      page.addEventListener(JOB_ACCEPTED_EVENT, (event) =>
        heard.push((event as CustomEvent<Job | null>).detail),
      );
      const job = {
        id: "job-1",
        kind: "segmentation.export",
        status: "queued",
        profile_id: "owner",
      };
      const batch = { id: "b", dataset_id: "d", items: [] };
      globalThis.fetch = mock(async (input: RequestInfo | URL) =>
        Response.json(String(input).includes("/exports") ? job : batch),
      ) as unknown as typeof fetch;
      await exportSegmentationDataset("owner", "k", "p", "token", "out");
      expect(heard).toEqual([job as unknown as Job]);
      // A batch is no job, but it queued previews.
      await retrySegmentationBatch("b", "owner");
      expect(heard).toHaveLength(2);
      expect(heard[1]).toBeNull();
      // Reading announces nothing.
      await getSegmentationBatch("b", "owner");
      expect(heard).toHaveLength(2);
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
  });
});
