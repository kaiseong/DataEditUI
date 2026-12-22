import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  WorkbenchApiError,
  acknowledgeJob,
  acknowledgeJobs,
  cancelJob,
  countDatasets,
  createCurationRecipe,
  createProfile,
  getEpisodeAnnotations,
  getEpisodeFlags,
  getSystemResources,
  getDataset,
  getDatasetInfo,
  getDatasetUsage,
  importHuggingFaceDataset,
  isActiveJob,
  listActiveTeamJobs,
  listDatasetTrash,
  listDatasets,
  listDatasetsUpTo,
  listDatasetValidations,
  listHuggingFaceDatasets,
  listJobs,
  listMergeJobs,
  listProfiles,
  notifyDatasetsChanged,
  onDatasetsChanged,
  publicJobError,
  refreshLibrary,
  replaceEpisodeAnnotations,
  restoreDatasetFromTrash,
  runCurationRecipe,
  trashDataset,
  updateEpisodeFlags,
  updateCurationRecipe,
} from "../workbench-api";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Workbench API client", () => {
  test("uses the same-origin profile endpoint", async () => {
    const fetchMock = mock(async () =>
      Response.json([
        {
          id: "profile-1",
          name: "Researcher",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          archived_at: null,
        },
      ]),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const profiles = await listProfiles();
    expect(profiles[0]?.name).toBe("Researcher");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/profiles");
  });

  test("creates a profile with a strict JSON body", async () => {
    const fetchMock = mock(async () =>
      Response.json(
        {
          id: "profile-2",
          name: "Kim",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          archived_at: null,
        },
        { status: 201 },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await createProfile("Kim");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"name":"Kim"}');
  });

  test("surfaces a safe API detail message", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        { detail: "A profile with this name already exists" },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;

    try {
      await createProfile("Kim");
      throw new Error("request should fail");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbenchApiError);
      expect((error as WorkbenchApiError).status).toBe(409);
      // Said in Korean on the user dialog and the 사용자 screen.
      expect((error as Error).message).toContain(
        "같은 이름의 사용자가 이미 있습니다",
      );
    }
  });

  test("says an unknown local dataset id in Korean on every screen", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ detail: "Dataset not found" }, { status: 404 }),
    ) as unknown as typeof fetch;
    for (const request of [
      () => getDataset("missing"),
      () => getEpisodeFlags("missing", "profile-1"),
    ]) {
      const error = await request().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WorkbenchApiError);
      expect((error as WorkbenchApiError).status).toBe(404);
      expect((error as Error).message).toBe(
        "데이터셋을 찾을 수 없습니다. 지워졌거나 주소가 바뀌었을 수 있으니 라이브러리에서 다시 고르세요.",
      );
    }
  });

  test("retains structured API error codes for safe UI messages", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          detail: {
            code: "dataset_in_use",
            message: "internal dataset detail",
          },
        },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;

    try {
      await trashDataset("dataset-1", "profile-1", "Dataset", "fp");
      throw new Error("request should fail");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbenchApiError);
      expect((error as WorkbenchApiError).status).toBe(409);
      expect((error as WorkbenchApiError).code).toBe("dataset_in_use");
      expect((error as WorkbenchApiError).job).toBeUndefined();
    }
  });

  test("keeps the job that blocks a trash move for the message", async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          detail: {
            code: "dataset_in_use",
            message: "detail",
            job: {
              id: "job-1",
              kind: "datasets.merge",
              status: "running",
              profile_name: "박가람",
            },
          },
        },
        { status: 409 },
      ),
    ) as unknown as typeof fetch;

    const error = await trashDataset("dataset-1", "profile-1", "D", "fp").catch(
      (caught: unknown) => caught,
    );
    expect((error as WorkbenchApiError).job).toEqual({
      id: "job-1",
      kind: "datasets.merge",
      status: "running",
      profile_name: "박가람",
    });
  });

  test("library lists, counts and usage share the same filters", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await listDatasets({ query: " cup ", missingOnly: true, limit: 100 });
    await countDatasets({ storageArea: "raw", readiness: "ready" });
    await getDatasetUsage(["a", "b"]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets?q=cup&missing_only=true&limit=100",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/datasets/counts?storage_area=raw&readiness=ready",
    );
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/v1/datasets/usage");
    const init = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      dataset_ids: ["a", "b"],
    });
  });

  test("a reload asks for every loaded row in pages of at most 500", async () => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: string) => {
      urls.push(url);
      const query = new URL(url, "http://local").searchParams;
      const limit = Number(query.get("limit"));
      const offset = Number(query.get("offset") ?? 0);
      // 650 rows exist.
      const count = Math.max(0, Math.min(limit, 650 - offset));
      return Response.json(
        Array.from({ length: count }, (_, index) => ({
          id: `d${offset + index}`,
        })),
      );
    }) as unknown as typeof fetch;

    const rows = await listDatasetsUpTo(700, { sort: "newest" });
    expect(rows).toHaveLength(650);
    expect(urls).toEqual([
      "/api/v1/datasets?limit=500&sort=newest",
      "/api/v1/datasets?limit=200&sort=newest&offset=500",
    ]);
  });

  test("Hugging Face list asks the hub again only when fresh", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await listHuggingFaceDatasets("pick");
    await listHuggingFaceDatasets("", undefined, { fresh: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/hf/datasets?limit=200&q=pick",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/hf/datasets?limit=200&fresh=true",
    );
  });

  test("moves a dataset to trash with name and fingerprint preconditions", async () => {
    const fetchMock = mock(async () =>
      Response.json({ dataset: { id: "dataset/id" }, state: "trashed" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await trashDataset("dataset/id", "profile/id", "원본 데이터", "fp-1");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/dataset%2Fid/trash",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      profile_id: "profile/id",
      expected_name: "원본 데이터",
      expected_fingerprint: "fp-1",
    });
  });

  test("loads up to 500 shared trash entries with the selected profile", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();

    await listDatasetTrash("profile/id", controller.signal);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/dataset-trash?profile_id=profile%2Fid&limit=500",
    );
    // The request carries its own signal (time limit) that follows the
    // caller's: a cancelled caller cancels the request.
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(
      false,
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await listDatasetTrash("profile/id", cancelled.signal).catch(() => null);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).signal?.aborted).toBe(
      true,
    );
  });

  test("restores trash without an overwrite option", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "dataset/id", name: "복구 데이터" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await restoreDatasetFromTrash("dataset/id", "profile/id", "fp-1");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/dataset-trash/dataset%2Fid/restore",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      profile_id: "profile/id",
      expected_fingerprint: "fp-1",
    });
  });

  test("filters jobs by the selected profile", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await listJobs("profile/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs?limit=200&profile_id=profile%2Fid",
    );
  });

  test("job history pages by cursor and searches on the server", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await listJobs("profile", undefined, {
      detail: "summary",
      before: "job/id",
      query: "  pick_place_demo ",
      datasetId: "data-1",
      needsAttention: true,
      foldBatches: true,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs?limit=200&before=job%2Fid&profile_id=profile&result_detail=summary&q=pick_place_demo&dataset_id=data-1&needs_attention=true&fold_batches=true",
    );
    await listJobs(undefined, undefined, { query: "   " });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/jobs?limit=200");
  });

  test("label kinds go with the search; kinds and finish time can narrow a list", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await listJobs("me", undefined, {
      query: "병합",
      queryKinds: ["datasets.merge"],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs?limit=200&profile_id=me&q=%EB%B3%91%ED%95%A9&q_kind=datasets.merge",
    );
    // Without a search the label kinds mean nothing and are not sent.
    await listJobs("me", undefined, {
      queryKinds: ["datasets.merge"],
      excludeKinds: ["segmentation.sample", "robot_body.calibrate"],
      finishedAfter: "2026-11-07T00:00:00.000Z",
      needsAttention: true,
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/jobs?limit=200&profile_id=me&exclude_kind=segmentation.sample&exclude_kind=robot_body.calibrate&finished_after=2026-11-07T00%3A00%3A00.000Z&needs_attention=true",
    );
    // A batch preparation still running for the dataset.
    await listJobs("me", undefined, {
      limit: 1,
      datasetId: "d",
      kind: "segmentation.batch_prepare",
      activeOnly: true,
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "/api/v1/jobs?limit=1&profile_id=me&dataset_id=d&kind=segmentation.batch_prepare&active_only=true",
    );
    // One dataset's deliveries and their checks in one request.
    await listJobs(undefined, undefined, {
      limit: 30,
      datasetId: "d",
      kinds: ["datasets.delivery_preflight", "datasets.export_nas"],
    });
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      "/api/v1/jobs?limit=30&dataset_id=d&kind=datasets.delivery_preflight&kind=datasets.export_nas",
    );
    // The overview's recent jobs: no samples, previews only in batches.
    await listJobs(undefined, undefined, {
      limit: 5,
      datasetId: "d",
      excludeKinds: ["segmentation.sample"],
      excludeSinglePreviews: true,
    });
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      "/api/v1/jobs?limit=5&exclude_kind=segmentation.sample&exclude_single_previews=true&dataset_id=d",
    );
  });

  test("'모두 확인함' posts the listed job ids with the selected profile", async () => {
    const fetchMock = mock(async () => Response.json({ acknowledged: 3 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const result = await acknowledgeJobs(["a", "b"], "profile/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/jobs/acknowledge");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"profile_id":"profile/id","job_ids":["a","b"]}');
    expect(result.acknowledged).toBe(3);
  });

  test("the job dock folds segmentation batches into one row", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await listActiveTeamJobs(undefined, { foldBatches: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs?active_only=true&limit=200&offset=0&result_detail=summary&fold_batches=true",
    );
  });

  test("acknowledging a failure posts the selected profile", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job/id", acknowledged_at: "2026-11-14T00:00:00Z" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const updated = await acknowledgeJob("job/id", "profile/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs/job%2Fid/acknowledge",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"profile_id":"profile/id"}');
    expect(updated.acknowledged_at).toBe("2026-11-14T00:00:00Z");
  });

  test("validation history can be read as a summary", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await listDatasetValidations("data/set", { detail: "summary" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/data%2Fset/validations?detail=summary",
    );
    await listDatasetValidations("data/set");
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/datasets/data%2Fset/validations",
    );
  });

  test("cancels only through the queued-job endpoint with the selected profile", async () => {
    const fetchMock = mock(async () =>
      Response.json({
        id: "job/id",
        kind: "datasets.merge",
        status: "running",
        profile_id: "profile/id",
        cancellation_requested: true,
        cancellation_requested_at: "2026-09-21T00:00:00Z",
        cancellation_guarded_at: null,
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const updated = await cancelJob("job/id", "profile/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/jobs/job%2Fid/cancel");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"profile_id":"profile/id"}');
    expect(updated.status).toBe("running");
    expect(updated.cancellation_requested).toBe(true);
  });

  test("can cancel only a job still waiting in its queue", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job/id", status: "running" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const left = await cancelJob("job/id", "profile/id", { onlyQueued: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs/job%2Fid/cancel?only_queued=true",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBe('{"profile_id":"profile/id"}');
    expect(left.status).toBe("running");
  });

  test("loads scheduler resource status with request cancellation", async () => {
    const fetchMock = mock(async () =>
      Response.json({
        enabled: true,
        healthy: true,
        decision: "ready",
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();

    await getSystemResources(controller.signal);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/system/resources");
    // The request carries its own signal (time limit) that follows the
    // caller's: a cancelled caller cancels the request.
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(
      false,
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await getSystemResources(cancelled.signal).catch(() => null);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).signal?.aborted).toBe(
      true,
    );
  });

  test("loads persisted merge jobs for the selected profile with cancellation", async () => {
    const fetchMock = mock(async () => Response.json([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    await listMergeJobs("profile/id", controller.signal);
    // Summary results keep output.episodes, the only result field the page reads.
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/jobs?profile_id=profile%2Fid&kind=datasets.merge&limit=50&result_detail=summary",
    );
    // The request carries its own signal (time limit) that follows the
    // caller's: a cancelled caller cancels the request.
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(
      false,
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await listMergeJobs("profile/id", cancelled.signal).catch(() => null);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).signal?.aborted).toBe(
      true,
    );
  });

  test("resolves a Viewer dataset by opaque registry ID", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "dataset-1", name: "Pick cup" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await getDataset("dataset/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/datasets/dataset%2Fid");
  });

  test("loads flags for only the selected profile and opaque dataset", async () => {
    const fetchMock = mock(async () =>
      Response.json({ revision: 0, episode_indices: [] }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await getEpisodeFlags("dataset/id", "profile/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/dataset%2Fid/flags?profile_id=profile%2Fid",
    );
  });

  test("updates flags with optimistic concurrency and no server path", async () => {
    const fetchMock = mock(async () =>
      Response.json({ revision: 4, episode_indices: [2] }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await updateEpisodeFlags("dataset-1", "profile-1", 3, [
      { episode_index: 2, flagged: true },
    ]);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      profile_id: "profile-1",
      expected_revision: 3,
      changes: [{ episode_index: 2, flagged: true }],
    });
    expect(JSON.stringify(body).toLowerCase()).not.toContain("path");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("password");
  });

  test("creates a strict revision-bound recipe definition", async () => {
    const fetchMock = mock(async () =>
      Response.json(
        { id: "recipe-1", selection_mode: "flagged" },
        { status: 201 },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await createCurationRecipe(
      "dataset-1",
      "profile-1",
      "Review failures",
      "flagged",
      "subset",
      {
        enabled: false,
        method: "stationary",
        state_epsilon: 0.0005,
        threshold: 0.02,
        hold_time_s: 0.5,
        margin_s: 1,
        start_hold_time_s: 0.2,
        end_hold_time_s: 0.7,
        start_margin_s: 0,
        end_margin_s: 2,
        dimensions: [],
        episode_overrides: {},
      },
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/dataset-1/recipes",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      profile_id: "profile-1",
      name: "Review failures",
      selection_mode: "flagged",
      operation: "subset",
      trim_config: {
        enabled: false,
        method: "stationary",
        state_epsilon: 0.0005,
        threshold: 0.02,
        hold_time_s: 0.5,
        margin_s: 1,
        start_hold_time_s: 0.2,
        end_hold_time_s: 0.7,
        start_margin_s: 0,
        end_margin_s: 2,
        dimensions: [],
        episode_overrides: {},
      },
      include_annotations: false,
      relative_action: { enabled: false, dimensions: [], chunk_size: 50 },
      split_config: { method: "flagged", eval_percent: 20, seed: 0 },
    });
  });

  test("sends a deterministic random Train/Eval split definition", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "recipe-random" }, { status: 201 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await createCurationRecipe(
      "dataset-1",
      "profile-1",
      "Random split",
      "all",
      "train_eval_split",
      {
        enabled: false,
        method: "stationary",
        state_epsilon: 0.0005,
        threshold: 0.02,
        hold_time_s: 0.5,
        margin_s: 1,
        dimensions: [],
        episode_overrides: {},
      },
      false,
      { enabled: false, dimensions: [], chunk_size: 50 },
      { method: "random", eval_percent: 12.5, seed: 2026 },
    );

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(init.body as string).split_config).toEqual({
      method: "random",
      eval_percent: 12.5,
      seed: 2026,
    });
  });

  test("loads registered dataset info metadata without a guessed path", async () => {
    const fetchMock = mock(async () =>
      Response.json({ features: { action: { shape: [2] } } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await getDatasetInfo("dataset/id");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/dataset%2Fid/files/meta/info.json",
    );
  });

  test("soft-deletes a recipe by archiving it instead of issuing a hard delete", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "recipe/id", archived_at: "2026-09-21T00:00:00Z" }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await updateCurationRecipe("recipe/id", "profile/id", {
      archived: true,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/recipes/recipe%2Fid");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(init.body).toBe('{"profile_id":"profile/id","archived":true}');
  });

  test("loads and replaces an episode annotation draft without paths", async () => {
    const fetchMock = mock(async () =>
      Response.json({ revision: 2, task_override: "place cup", atoms: [] }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await getEpisodeAnnotations("dataset/id", "profile/id", 3);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/datasets/dataset%2Fid/annotations/3?profile_id=profile%2Fid",
    );

    await replaceEpisodeAnnotations(
      "dataset-1",
      "profile-1",
      3,
      2,
      "place cup",
      [],
    );
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(init.method).toBe("PUT");
    expect(body).toEqual({
      profile_id: "profile-1",
      expected_revision: 2,
      task_override: "place cup",
      atoms: [],
    });
    expect(JSON.stringify(body).toLowerCase()).not.toContain("path");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("token");
  });

  test("starts curation with an opaque recipe and safe output name", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job-curate", status: "queued" }, { status: 202 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await runCurationRecipe(
      "recipe/id",
      "profile-1",
      "pick-clean",
      "curation-intent-1",
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/recipes/recipe%2Fid/runs",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      profile_id: "profile-1",
      output_name: "pick-clean",
      idempotency_key: "curation-intent-1",
    });
  });

  test("library refresh cannot supply a server path", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job-1", status: "queued" }, { status: 202 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await refreshLibrary("profile-1", "library-refresh-intent-1");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.kind).toBe("datasets.scan");
    expect(body.profile_id).toBe("profile-1");
    expect(body.payload).toEqual({ storage_areas: ["raw", "derived"] });
    expect(body.idempotency_key).toBe("library-refresh-intent-1");
    expect(JSON.stringify(body)).not.toContain("path");
  });

  test("a refused request and a keep model failure show the server's Korean reason", () => {
    const reason =
      "승인된 영상이 없습니다. 몇 개 에피소드를 꼼꼼히 분할·승인한 뒤 학습하세요.";
    expect(publicJobError("keep_model_failed", reason)).toBe(reason);
    expect(
      publicJobError(
        "request_refused",
        "에피소드 12는 프레임 9,000개로 한도 6,000개를 넘습니다.",
      ),
    ).toBe("에피소드 12는 프레임 9,000개로 한도 6,000개를 넘습니다.");
    // No reason given: the general sentence, never an empty line.
    expect(publicJobError("keep_model_failed", "  ")).toContain(
      "작업을 완료하지 못했습니다",
    );
  });

  test("maps job failures without exposing server messages", () => {
    expect(publicJobError("storage_unavailable")).toContain("공유 저장소");
    expect(publicJobError("trash_operation_in_progress")).toContain(
      "휴지통으로 옮기거나 복구하는 중",
    );
    expect(publicJobError("gpu_out_of_memory")).toContain("GPU 메모리");
    expect(publicJobError("UnexpectedInternalError")).not.toContain(
      "UnexpectedInternalError",
    );
    expect(
      publicJobError("curation_failed", "Traceback: /data/x"),
    ).not.toContain("Traceback");
    // The staging check writes its own Korean message with the sizes.
    const space =
      "작업 공간(staging) 부족: 이 작업에 약 9.0 GiB가 필요하지만 …";
    expect(publicJobError("staging_space", space)).toBe(space);
    expect(publicJobError("staging_space", null)).toContain("작업 공간");
    // A capped worker-lost retry explains why it stopped retrying.
    // A lost worker: retried while the job is back in the queue, not once it
    // ended; without a state the retry sentence stays.
    expect(publicJobError("worker_lost")).toContain("자동으로 다시 시도하고");
    for (const status of ["queued", "running"])
      expect(publicJobError("worker_lost", null, status)).toContain(
        "자동으로 다시 시도하고",
      );
    for (const status of ["failed", "interrupted", "cancelled"])
      expect(publicJobError("worker_lost", null, status)).toBe(
        "작업자가 중단되어 작업이 멈췄습니다. 자동으로 다시 시도하지 않으니 다시 실행하세요.",
      );
    expect(publicJobError("worker_lost_repeated")).toContain(
      "더 이상 자동으로 다시 시도하지 않습니다",
    );
    // Hashed and different files, apart from an unreadable source.
    expect(publicJobError("source_content_changed")).toContain(
      "같은 범위로 새 묶음",
    );
    expect(publicJobError("source_revision_changed")).toContain("revision");
  });

  test("timeouts name their limit; segmentation codes say what to do", () => {
    expect(
      publicJobError(
        "job_timeout",
        "The job exceeded its execution time limit (86400 seconds)",
      ),
    ).toStartWith("제한 시간(24시간 0분)을 넘겨 중단했습니다.");
    // Rows without a recorded limit still read.
    expect(
      publicJobError(
        "job_timeout",
        "The job exceeded its execution time limit",
      ),
    ).toStartWith("제한 시간을 넘겨 중단했습니다.");
    expect(
      publicJobError("segmentation_guidance", "객체 2의 후보를 다시 고르세요."),
    ).toBe("객체 지정 보정 필요 · 객체 2의 후보를 다시 고르세요.");
    expect(publicJobError("segmentation_guidance", null)).toContain(
      "편집기에서 객체 지정을 고친 뒤",
    );
    expect(publicJobError("segmentation_unavailable")).toContain("SAM");
    expect(publicJobError("job_failed", "KeyError: 'x'")).not.toContain(
      "KeyError",
    );
    expect(publicJobError("job_failed")).toContain("오류 내용을 복사");
  });

  test("a processing failure adds only DatasetUI's own Korean cause", () => {
    const generic = publicJobError("curation_failed");
    // Calibrations and segmentation previews fail with this code too.
    expect(generic).toStartWith("작업을 처리하던 중 실패했습니다.");
    expect(generic).not.toContain("보내는 중");
    expect(
      publicJobError("curation_failed", "머리 피팅에 쓸 프레임이 부족합니다."),
    ).toBe(`${generic} (원인: 머리 피팅에 쓸 프레임이 부족합니다.)`);
    // English text may name paths; long or multi-line text is a traceback.
    for (const message of [
      "Derived dataset could not be read: /data/derived/x",
      "로봇 탐지 프로세스 오류:\nTraceback",
      `영상 ${"가".repeat(300)}`,
    ])
      expect(publicJobError("curation_failed", message)).toBe(generic);
  });

  test("names taken names, missing tokens and incompatible merges", () => {
    // A generic processing failure does not claim that a check failed.
    expect(publicJobError("curation_failed")).not.toContain("검증");
    expect(
      publicJobError(
        "output_name_exists",
        "Derived output name already exists",
      ),
    ).toBe(
      "같은 이름의 출력이 이미 있고 내용이 다릅니다. 다른 이름으로 다시 실행하세요. (원인: Derived output name already exists)",
    );
    expect(
      publicJobError(
        "destination_exists",
        "Hugging Face repository rainbowrobotics/pick already exists",
      ),
    ).toContain("rainbowrobotics/pick");
    expect(publicJobError("delivery_not_configured")).toContain("쓰기 토큰");
    expect(
      publicJobError("merge_incompatible", "Merge requires the same FPS"),
    ).toContain("Merge requires the same FPS");
    // Long or multi-line server text is never shown.
    expect(
      publicJobError("merge_incompatible", "Traceback:\n  File /data/x"),
    ).not.toContain("Traceback");
    // A refusal (HTTP 4xx) names its cause instead of a lost connection.
    const refused = publicJobError(
      "delivery_rejected",
      "Hugging Face refused the upload to repository rainbowrobotics/pick (HTTP 403); the repository this job created holds none of the dataset files",
    );
    expect(refused).toContain("거절");
    expect(refused).toContain("파일 없이 남아 있으니");
    expect(refused).toContain("HTTP 403");
    expect(refused).not.toContain("연결이 끊기");
    expect(
      publicJobError(
        "delivery_rejected",
        "Hugging Face refused to create repository rainbowrobotics/pick (HTTP 429); nothing was created",
      ),
    ).toContain("같은 이름으로 다시 요청할 수 있습니다");
    // A lost connection or a server error stays uncertain and names where.
    expect(
      publicJobError(
        "external_outcome_uncertain",
        "Hugging Face upload outcome is uncertain for repository rainbowrobotics/pick (HTTP 502)",
      ),
    ).toContain("결과를 확정할 수 없습니다. 대상 위치를 확인한 뒤");
    expect(
      publicJobError(
        "external_outcome_uncertain",
        "Hugging Face upload outcome is uncertain for repository rainbowrobotics/pick (HTTP 502)",
      ),
    ).toContain("(원인: Hugging Face upload outcome is uncertain");
    // The fixed sentence names no cause: not repeated.
    expect(
      publicJobError(
        "external_outcome_uncertain",
        "External delivery outcome needs manual verification",
      ),
    ).not.toContain("원인");
    // Edits changed after a merge request: requesting again fixes it.
    const changed = publicJobError(
      "merge_edits_changed",
      "Flags of pick changed after the merge was requested; request the merge again",
    );
    expect(changed).toContain("다시 요청하세요");
    expect(changed).toContain("Flags of pick changed");
  });

  test("Hugging Face import sends only the selected immutable revision", async () => {
    const fetchMock = mock(async () =>
      Response.json({ id: "job-hf", status: "queued" }, { status: 202 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await importHuggingFaceDataset(
      "profile-1",
      "pick-cup",
      { name: "main", kind: "branch", commit_sha: "a".repeat(40) },
      "import-intent-1",
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/hf/imports");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      profile_id: "profile-1",
      dataset_name: "pick-cup",
      requested_revision: "main",
      commit_sha: "a".repeat(40),
      idempotency_key: "import-intent-1",
    });
    expect(JSON.stringify(body).toLowerCase()).not.toContain("token");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("path");
  });
});

describe("job status", () => {
  test("only queued and running jobs are active", () => {
    expect(isActiveJob("queued")).toBe(true);
    expect(isActiveJob("running")).toBe(true);
    expect(isActiveJob("succeeded")).toBe(false);
    expect(isActiveJob("failed")).toBe(false);
  });
});

describe("dataset changes", () => {
  test("a listener hears every change until it stops listening", () => {
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: new EventTarget(),
    });
    try {
      let heard = 0;
      const stop = onDatasetsChanged(() => (heard += 1));
      notifyDatasetsChanged();
      notifyDatasetsChanged();
      expect(heard).toBe(2);
      stop();
      notifyDatasetsChanged();
      expect(heard).toBe(2);
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
  });
});
