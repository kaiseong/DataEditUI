import { describe, expect, test } from "bun:test";
import type { SegmentationSampleResult } from "@/lib/segmentation-api";
import { WorkbenchApiError, type Job } from "@/lib/workbench-api";
import {
  JOB_POLL_RETRIES,
  frameStepShortcut,
  jobMessage,
  keepSampleResult,
  keptSampleResult,
  linkVideos,
  candidateLabel,
  objectDisplayNames,
  objectLabel,
  outputNameProblem,
  overlayLabels,
  pollRetryNotice,
  showFailure,
  tabKeyTarget,
  transientPollError,
  videoFrameAt,
  videoFrameTime,
  waitForJob,
  workspaceConflict,
  type LinkedVideo,
} from "../support";

const job = (status: Job["status"]) => ({ id: "j", status }) as Job;

describe("waitForJob", () => {
  test("reports every state until the job is terminal", async () => {
    const states = [job("running"), job("succeeded")];
    const seen: string[] = [];
    const result = await waitForJob(job("queued"), {
      onUpdate: (current) => seen.push(current.status),
      isCurrent: () => true,
      fetchJob: async () => states.shift()!,
      sleep: async () => undefined,
    });
    expect(result?.status).toBe("succeeded");
    expect(seen).toEqual(["queued", "running", "succeeded"]);
  });

  test("a hidden tab asks nothing until it shows again", async () => {
    let show = () => {};
    const fetched: string[] = [];
    const waiting = waitForJob(job("running"), {
      isCurrent: () => true,
      fetchJob: async (id) => {
        fetched.push(id);
        return job("succeeded");
      },
      sleep: async () => undefined,
      whenVisible: () => new Promise<void>((resolve) => (show = resolve)),
    });
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(fetched).toEqual([]);
    show();
    expect((await waiting)?.status).toBe("succeeded");
    expect(fetched).toEqual(["j"]);
  });

  test("pauseHidden false keeps asking while the tab is hidden", async () => {
    const fetched: string[] = [];
    const result = await waitForJob(job("running"), {
      isCurrent: () => true,
      fetchJob: async (id) => {
        fetched.push(id);
        return job("succeeded");
      },
      sleep: async () => undefined,
      pauseHidden: false,
      // The tab never shows again (closed while hidden).
      whenVisible: () => new Promise<void>(() => undefined),
    });
    expect(result?.status).toBe("succeeded");
    expect(fetched).toEqual(["j"]);
  });

  test("a wait superseded while the tab was hidden asks nothing", async () => {
    let current = true;
    let show = () => {};
    const fetched: string[] = [];
    const waiting = waitForJob(job("running"), {
      isCurrent: () => current,
      fetchJob: async (id) => {
        fetched.push(id);
        return job("succeeded");
      },
      sleep: async () => undefined,
      whenVisible: () => new Promise<void>((resolve) => (show = resolve)),
    });
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    current = false; // the editor closed meanwhile
    show();
    expect(await waiting).toBeNull();
    expect(fetched).toEqual([]);
  });

  test("stops without further updates once superseded", async () => {
    let current = true;
    const seen: string[] = [];
    const result = await waitForJob(job("running"), {
      onUpdate: (update) => seen.push(update.status),
      isCurrent: () => current,
      fetchJob: async () => {
        current = false; // a newer request started while this fetch ran
        return job("succeeded");
      },
      sleep: async () => undefined,
    });
    expect(result).toBeNull();
    expect(seen).toEqual(["running"]);
  });

  test("a wait superseded while trying again takes its notice away", async () => {
    let current = true;
    const retries: number[] = [];
    const result = await waitForJob(job("running"), {
      isCurrent: () => current,
      fetchJob: async () => {
        if (retries.length === 2) current = false; // a newer request started
        throw new TypeError("Failed to fetch");
      },
      sleep: async () => undefined,
      onRetry: (failures) => retries.push(failures),
    });
    expect(result).toBeNull();
    expect(retries).toEqual([1, 2, 0]);
  });

  test("a failed status check is tried again, waiting longer each time", async () => {
    const answers: Array<Job | Error> = [
      new TypeError("Failed to fetch"),
      new WorkbenchApiError("요청을 완료하지 못했습니다 (502)", 502),
      job("running"),
      job("succeeded"),
    ];
    const waits: number[] = [];
    const retries: number[] = [];
    const fetched: string[] = [];
    const result = await waitForJob(job("queued"), {
      isCurrent: () => true,
      fetchJob: async (id) => {
        fetched.push(id);
        const answer = answers.shift()!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
      onRetry: (failures) => retries.push(failures),
    });
    expect(result?.status).toBe("succeeded");
    // the same job all along
    expect(new Set(fetched)).toEqual(new Set(["j"]));
    expect(waits).toEqual([1200, 2400, 4800, 1200]);
    expect(retries).toEqual([1, 2, 0]);
  });

  test("gives up after the retries, and at once on a refusal", async () => {
    let calls = 0;
    const retries: number[] = [];
    const down = waitForJob(job("running"), {
      isCurrent: () => true,
      fetchJob: async () => {
        calls += 1;
        throw new TypeError("Failed to fetch");
      },
      sleep: async () => undefined,
      onRetry: (failures) => retries.push(failures),
    });
    await expect(down).rejects.toThrow("Failed to fetch");
    expect(calls).toBe(JOB_POLL_RETRIES + 1);
    // the notice goes with the wait
    expect(retries).toEqual([1, 2, 3, 4, 5, 0]);

    calls = 0;
    const missing = waitForJob(job("running"), {
      isCurrent: () => true,
      fetchJob: async () => {
        calls += 1;
        throw new WorkbenchApiError("작업을 찾을 수 없습니다.", 404);
      },
      sleep: async () => undefined,
    });
    await expect(missing).rejects.toThrow("작업을 찾을 수 없습니다.");
    expect(calls).toBe(1);
  });

  test("an already finished job needs no polling", async () => {
    let fetched = false;
    const result = await waitForJob(job("failed"), {
      isCurrent: () => true,
      fetchJob: async () => {
        fetched = true;
        return job("failed");
      },
    });
    expect(result?.status).toBe("failed");
    expect(fetched).toBe(false);
  });
});

describe("videoFrameAt", () => {
  test("maps playback time to the episode frame on screen", () => {
    // 1632 frames at 30 fps
    expect(videoFrameAt(0, 54.4, 1632)).toBe(0);
    expect(videoFrameAt(1327 / 30, 54.4, 1632)).toBe(1327);
    expect(videoFrameAt(1327 / 30 + 0.02, 54.4, 1632)).toBe(1327);
    expect(videoFrameAt(54.4, 54.4, 1632)).toBe(1631);
    expect(videoFrameAt(10, Number.NaN, 1632)).toBe(0);
  });
});

describe("overlayLabels", () => {
  test("labels visible tracks with the object name and SAM score", () => {
    const overlay = {
      frame_count: 2,
      tracks: [
        {
          candidate_id: "5-1",
          object_id: 5,
          target: "protect" as const,
          boxes: [
            [0.1, 0.2, 0.3, 0.4] as [number, number, number, number],
            null,
          ],
          scores: [0.823, null],
        },
        {
          candidate_id: "1-9999",
          object_id: 1,
          target: "protect" as const,
          anchored: true,
          boxes: [[0, 0.8, 0.2, 0.2] as [number, number, number, number], null],
          scores: [null, null],
        },
      ],
    };
    expect(overlayLabels(overlay, 0, { 5: "black arm" })).toEqual([
      { box: [0.1, 0.2, 0.3, 0.4], text: "black arm 0.82", target: "protect" },
      { box: [0, 0.8, 0.2, 0.2], text: "객체 1 확정", target: "protect" },
    ]);
    expect(overlayLabels(overlay, 1, {})).toEqual([]);
    expect(overlayLabels(null, 0)).toEqual([]);
  });
});

describe("outputNameProblem", () => {
  test("says which rule a name breaks", () => {
    expect(outputNameProblem("Pick_Place_demo-segmented-ep0-84")).toBeNull();
    expect(outputNameProblem("  ")).toContain("입력");
    expect(outputNameProblem("로봇 data")).toBe(
      "쓸 수 없는 글자: 로 봇 공백 · 영문·숫자와 . _ - 만 쓸 수 있습니다.",
    );
    expect(outputNameProblem("-name")).toContain("시작하고 끝나야");
    expect(outputNameProblem("name.")).toContain("시작하고 끝나야");
    expect(outputNameProblem("a..b")).toContain("..");
    expect(outputNameProblem("a".repeat(97))).toContain("96자");
  });
});

describe("jobMessage", () => {
  test("says when a job was cancelled or interrupted", () => {
    expect(jobMessage(job("cancelled"))).toBe("취소됨");
    expect(jobMessage(job("interrupted"))).toBe("중단됨");
    expect(
      jobMessage({ ...job("running"), cancellation_requested: true } as Job),
    ).toBe("취소 요청됨");
    expect(jobMessage(job("queued"))).toBe("대기 중");
    expect(jobMessage(job("running"))).toBe("처리 중");
    expect(jobMessage(null)).toBe("");
  });

  const failed = (error_code: string, error_message: string) =>
    ({
      ...job("failed"),
      id: "1a2b3c4d-0000-4000-8000-000000000000",
      error_code,
      error_message,
    }) as Job;

  test("a failure says why in Korean with the job ID, never English server text", () => {
    expect(
      jobMessage(
        failed("segmentation_guidance", "객체 2의 후보를 다시 고르세요."),
      ),
    ).toBe(
      "실패: 객체 지정 보정 필요 · 객체 2의 후보를 다시 고르세요. (작업 ID 1a2b3c4d)",
    );
    const unexpected = jobMessage(
      failed("job_failed", "Traceback (most recent call last)"),
    );
    expect(unexpected).not.toContain("Traceback");
    expect(unexpected).toEndWith("(작업 ID 1a2b3c4d)");
  });

  test("a processing failure keeps the checks' own Korean cause", () => {
    // Robot body and segmentation errors are stored as curation_failed.
    expect(
      jobMessage(
        failed("curation_failed", "영상 크기가 캘리브레이션 대상과 다릅니다."),
      ),
    ).toBe(
      "실패: 영상 크기가 캘리브레이션 대상과 다릅니다. (작업 ID 1a2b3c4d)",
    );
    // English library text, or a Korean one carrying a worker's traceback,
    // gives way to neutral words: no "보내는 중" for a calibration.
    for (const message of [
      "Video file is unavailable",
      "로봇 탐지 프로세스 오류:\nTraceback (most recent call last)",
    ]) {
      const text = jobMessage(failed("curation_failed", message));
      expect(text).toStartWith("실패: 작업을 처리하던 중 실패했습니다.");
      expect(text).not.toContain("Video file");
      expect(text).not.toContain("Traceback");
      expect(text).toEndWith("(작업 ID 1a2b3c4d)");
    }
  });
});

describe("objectLabel", () => {
  test("names an object with its number, or the number alone", () => {
    expect(objectLabel(2, { 2: "케이블" })).toBe("케이블(2)");
    expect(objectLabel(3, { 2: "케이블" })).toBe("객체 3");
    expect(objectLabel(4, { 4: "  " })).toBe("객체 4");
    expect(objectLabel(null)).toBe("객체");
    // The default name says nothing more than the number.
    expect(objectLabel(5, { 5: "객체 5" })).toBe("객체 5");
  });
});

describe("candidateLabel", () => {
  test("names the object a candidate belongs to and its track", () => {
    expect(candidateLabel("5-10", { 5: "plug" })).toBe("plug(5) · 후보 10");
    expect(candidateLabel("5-10")).toBe("객체 5 · 후보 10");
    // A known object wins over the id's prefix.
    expect(candidateLabel("5-10", { 7: "cable" }, 7)).toBe(
      "cable(7) · 후보 10",
    );
    expect(candidateLabel("odd")).toBe("후보 odd");
    expect(candidateLabel(undefined)).toBe("후보");
  });
});

describe("objectDisplayNames", () => {
  test("uses the name, else the Instruction words, never the default name", () => {
    expect(
      objectDisplayNames([
        { object_id: 1, name: "plug", prompts: [{ text: "metal holder" }] },
        {
          object_id: 2,
          name: "객체 2",
          prompts: [{ text: "" }, { text: "black cable" }],
        },
        {
          object_id: 3,
          name: "",
          prompts: [{ text: "metal holder with black screws and white label" }],
        },
        { object_id: 4, name: "객체 4", prompts: [] },
      ]),
    ).toEqual({
      1: "plug",
      2: "“black cable”",
      3: "“metal holder with black…”",
    });
  });
});

describe("tabKeyTarget", () => {
  test("arrows wrap around, Home and End go to the ends", () => {
    expect(tabKeyTarget("ArrowRight", 0, 3)).toBe(1);
    expect(tabKeyTarget("ArrowRight", 2, 3)).toBe(0);
    expect(tabKeyTarget("ArrowLeft", 0, 3)).toBe(2);
    expect(tabKeyTarget("Home", 2, 3)).toBe(0);
    expect(tabKeyTarget("End", 0, 3)).toBe(2);
    expect(tabKeyTarget("Enter", 0, 3)).toBeNull();
    expect(tabKeyTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("showFailure", () => {
  test("marks the text it shows as the failure, whatever its words", () => {
    let message: string | null = null;
    let failure: string | null = null;
    showFailure(
      "서버에 연결하지 못했습니다.",
      (next) => {
        message = typeof next === "function" ? next(message) : next;
      },
      (next) => {
        failure = typeof next === "function" ? next(failure) : next;
      },
    );
    expect(message).toBe("서버에 연결하지 못했습니다.");
    expect(failure).toBe(message);
  });
});

describe("frameStepShortcut", () => {
  const press = (
    key: string,
    extra: Partial<{
      shiftKey: boolean;
      ctrlKey: boolean;
      target: EventTarget | null;
    }> = {},
  ) =>
    frameStepShortcut({
      key,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: null,
      ...extra,
    });

  test("arrows step one frame, ten with Shift", () => {
    expect(press("ArrowLeft")).toBe(-1);
    expect(press("ArrowRight")).toBe(1);
    expect(press("ArrowRight", { shiftKey: true })).toBe(10);
    expect(press("ArrowLeft", { shiftKey: true })).toBe(-10);
    expect(press("ArrowUp")).toBeNull();
    expect(press("ArrowLeft", { ctrlKey: true })).toBeNull();
  });

  test("fields and sliders keep their own arrow keys", () => {
    for (const tagName of ["INPUT", "SELECT", "TEXTAREA"])
      expect(
        press("ArrowLeft", { target: { tagName } as unknown as EventTarget }),
      ).toBeNull();
    expect(
      press("ArrowLeft", {
        target: { tagName: "BUTTON" } as unknown as EventTarget,
      }),
    ).toBe(-1);
  });
});

describe("workspace save conflicts", () => {
  test("names the two refusals the editor can resolve", () => {
    expect(
      workspaceConflict(
        "다른 화면에서 객체가 변경되었습니다. 초안을 보존한 채 다시 불러오세요.",
      ),
    ).toBe("revision");
    expect(
      workspaceConflict("원본 메타정보가 변경되었습니다. 다시 불러오세요."),
    ).toBe("metadata");
    expect(workspaceConflict("요청을 완료하지 못했습니다 (500)")).toBeNull();
  });
});

describe("status check retries", () => {
  test("only answers that can change are tried again", () => {
    expect(transientPollError(new TypeError("Failed to fetch"))).toBe(true);
    expect(transientPollError(new WorkbenchApiError("x", 503))).toBe(true);
    expect(transientPollError(new WorkbenchApiError("x", 429))).toBe(true);
    expect(transientPollError(new WorkbenchApiError("x", 404))).toBe(false);
    expect(transientPollError(new WorkbenchApiError("x", 403))).toBe(false);
  });

  test("the notice comes and goes without hiding another message", () => {
    let message: string | null = "샘플 대기 중";
    const say = (
      next: string | null | ((current: string | null) => string | null),
    ) => {
      message = typeof next === "function" ? next(message) : next;
    };
    const notice = pollRetryNotice(say);
    notice(1);
    notice(2);
    expect(message ?? "").toContain(`(2/${JOB_POLL_RETRIES})`);
    // the message it covered comes back
    notice(0);
    expect(message).toBe("샘플 대기 중");
    message = "후보 탐지를 취소했습니다.";
    notice(0);
    expect(message).toBe("후보 탐지를 취소했습니다.");
    // a slot that said nothing says nothing again
    message = null;
    notice(1);
    notice(0);
    expect(message).toBeNull();
  });

  test("updaters run twice (strict mode) keep the covered message", () => {
    let message: string | null = "적용 대기 중";
    const say = (
      next: string | null | ((current: string | null) => string | null),
    ) => {
      if (typeof next !== "function") {
        message = next;
        return;
      }
      next(message);
      message = next(message);
    };
    const notice = pollRetryNotice(say);
    notice(1);
    notice(2);
    notice(0);
    expect(message).toBe("적용 대기 중");
  });
});

describe("candidate samples kept in memory", () => {
  test("a finished sample is found again by its id", () => {
    const sample = (id: string) =>
      ({
        sample_id: id,
        candidates: [],
      }) as unknown as SegmentationSampleResult;
    expect(keptSampleResult("kept-a")).toBeUndefined();
    keepSampleResult(sample("kept-a"));
    expect(keptSampleResult("kept-a")?.sample_id).toBe("kept-a");
    // a bounded number stays; the oldest goes first
    for (let i = 0; i < 64; i += 1) keepSampleResult(sample(`kept-${i}`));
    expect(keptSampleResult("kept-a")).toBeUndefined();
    expect(keptSampleResult("kept-63")?.sample_id).toBe("kept-63");
  });
});

describe("result videos", () => {
  test("a frame's time maps back to the same frame", () => {
    for (const frame of [0, 1, 700, 1631])
      expect(videoFrameAt(videoFrameTime(frame, 54.4, 1632), 54.4, 1632)).toBe(
        frame,
      );
    expect(videoFrameTime(5000, 54.4, 1632)).toBeLessThan(54.4);
    expect(videoFrameTime(-3, 54.4, 1632)).toBeGreaterThan(0);
    expect(videoFrameTime(3, Number.NaN, 1632)).toBe(0);
  });

  class FakeVideo extends EventTarget implements LinkedVideo {
    paused = true;
    private time = 0;
    private rate = 1;
    get currentTime() {
      return this.time;
    }
    set currentTime(value: number) {
      this.time = value;
      this.dispatchEvent(new Event("seeking"));
    }
    get playbackRate() {
      return this.rate;
    }
    set playbackRate(value: number) {
      this.rate = value;
      this.dispatchEvent(new Event("ratechange"));
    }
    play() {
      this.paused = false;
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
    /** Playback moving on by itself (no seek). */
    advance(seconds: number) {
      this.time += seconds;
    }
  }

  test("linked videos play, pause, move and change speed together", () => {
    const original = new FakeVideo();
    const result = new FakeVideo();
    const unlink = linkVideos(original, result);
    void result.play();
    expect(original.paused).toBe(false);
    original.currentTime = 12.5;
    expect(result.currentTime).toBe(12.5);
    original.playbackRate = 0.5;
    expect(result.playbackRate).toBe(0.5);
    // pausing one shows the same frame in both, even after a drift
    original.advance(7.5);
    result.advance(7.9);
    result.pause();
    expect(original.paused).toBe(true);
    expect(original.currentTime).toBe(20.4);
    expect(result.currentTime).toBe(20.4);
    unlink();
    original.currentTime = 3;
    expect(result.currentTime).not.toBe(3);
  });

  test("linking again or playing one puts both on the same frame", () => {
    const original = new FakeVideo();
    const result = new FakeVideo();
    // moved apart while unlinked: the result elsewhere, faster and playing
    original.currentTime = 4;
    result.currentTime = 9;
    result.playbackRate = 2;
    void result.play();
    const unlink = linkVideos(original, result);
    expect(result.currentTime).toBe(4);
    expect(result.playbackRate).toBe(1);
    expect(result.paused).toBe(true);
    // apart again without a seek event, then one plays: the other starts there
    result.advance(3);
    void result.play();
    expect(original.paused).toBe(false);
    expect(original.currentTime).toBe(7);
    unlink();
    // linking to a playing video plays the other too
    const playing = new FakeVideo();
    const still = new FakeVideo();
    void playing.play();
    linkVideos(playing, still)();
    expect(still.paused).toBe(false);
  });
});
