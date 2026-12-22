import { describe, expect, test } from "bun:test";
import {
  deliveryAcceptedMessage,
  deliveryJobs,
  deliveryRequestError,
  RequestIntents,
} from "../delivery-jobs";
import {
  destinationFor,
  parentFolder,
  pcDestinationProblem,
  pcHostProblem,
  pcPortProblem,
  pcTargetLabel,
  pcUsernameProblem,
  readPcTargets,
  rememberPcTarget,
} from "../pc-targets";
import { WorkbenchApiError, type Job } from "../workbench-api";

function job(
  id: string,
  kind: string,
  status: Job["status"],
  created: string,
  datasetId = "d1",
) {
  return {
    id,
    kind,
    status,
    created_at: created,
    payload: { dataset_id: datasetId },
  } as unknown as Job;
}

describe("delivery jobs", () => {
  test("active first, then the newest finished, only this dataset's deliveries", () => {
    const listed = deliveryJobs(
      [
        job("a", "datasets.export_nas", "succeeded", "2026-11-14T01:00:00Z"),
        job(
          "b",
          "datasets.delivery_preflight",
          "running",
          "2026-11-14T02:00:00Z",
        ),
        job("c", "datasets.validate", "running", "2026-11-14T03:00:00Z"),
        job("d", "datasets.upload_hf", "queued", "2026-11-14T04:00:00Z"),
        job("e", "datasets.copy_pc_key", "failed", "2026-11-14T05:00:00Z"),
        job(
          "f",
          "datasets.export_nas",
          "succeeded",
          "2026-11-14T06:00:00Z",
          "d2",
        ),
      ],
      "d1",
    );
    expect(listed.active.map((item) => item.id)).toEqual(["d", "b"]);
    expect(listed.finished.map((item) => item.id)).toEqual(["e", "a"]);
  });
});

describe("delivery requests", () => {
  test("the same input keeps its key until the request is accepted", () => {
    let next = 0;
    const intents = new RequestIntents(() => `key-${++next}`);
    expect(intents.key("nas", "x")).toBe("key-1");
    expect(intents.key("nas", "x")).toBe("key-1"); // retry after no answer
    expect(intents.key("hf", "x")).toBe("key-2"); // another target
    expect(intents.key("nas", "y")).toBe("key-3"); // changed input
    intents.accepted("nas");
    expect(intents.key("nas", "y")).toBe("key-4"); // a new request
  });

  test("an answer that replays a finished job says so", () => {
    const base = { id: "abcdef12-3456", error_code: null, error_message: null };
    expect(
      deliveryAcceptedMessage({ ...base, status: "queued" }, "접수했습니다."),
    ).toBe(
      "접수했습니다. 진행 상황은 아래 전달 기록에서 볼 수 있습니다 (작업 abcdef12).",
    );
    expect(
      deliveryAcceptedMessage(
        { ...base, status: "succeeded" },
        "접수했습니다.",
      ),
    ).toContain("이미 접수되어 완료");
    expect(
      deliveryAcceptedMessage(
        { ...base, status: "failed", error_code: "credential_unavailable" },
        "접수했습니다.",
      ),
    ).toContain("다시 요청하면 새로 시작합니다");
  });

  test("a duplicate delivery names the running one", () => {
    const error = new WorkbenchApiError(
      "같은 데이터셋을 같은 대상으로 보내는 전달이 이미 대기 중이거나 진행 중입니다.",
      409,
      "delivery_in_progress",
      {
        id: "12345678-aaaa",
        kind: "datasets.export_nas",
        status: "running",
        profile_name: "박가람",
      },
    );
    expect(deliveryRequestError(error)).toContain(
      "작업 12345678 · 요청자 박가람",
    );
    expect(deliveryRequestError(new Error("plain"))).toBe("plain");
    expect(deliveryRequestError("x")).toBe("전달을 시작하지 못했습니다.");
  });
});

describe("recent PC targets", () => {
  function memoryStore() {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  }

  test("newest first, no duplicates, at most five, never a password", () => {
    const store = memoryStore();
    const target = {
      host: "192.168.0.51",
      port: 22,
      username: "lab",
      parent: "~/data",
    };
    rememberPcTarget(target, store);
    rememberPcTarget({ ...target, host: "192.168.0.52" }, store);
    const list = rememberPcTarget(target, store);
    expect(list.map((item) => item.host)).toEqual([
      "192.168.0.51",
      "192.168.0.52",
    ]);
    for (let index = 0; index < 6; index += 1)
      rememberPcTarget({ ...target, port: 2200 + index }, store);
    expect(readPcTargets(store)).toHaveLength(5);
    expect(JSON.stringify(readPcTargets(store))).not.toContain("password");
    expect(pcTargetLabel(target)).toBe("lab@192.168.0.51 · ~/data");
  });

  test("broken or missing storage gives no targets", () => {
    expect(readPcTargets(null)).toEqual([]);
    const broken = { getItem: () => "{not json", setItem: () => {} };
    expect(readPcTargets(broken)).toEqual([]);
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readPcTargets(throwing)).toEqual([]);
    expect(
      rememberPcTarget(
        { host: "10.0.0.2", port: 22, username: "u", parent: "~" },
        throwing,
      ),
    ).toHaveLength(1);
  });

  test("the destination folder follows the chosen dataset", () => {
    expect(parentFolder("~/pick")).toBe("~");
    expect(parentFolder("~/data/sets/pick/")).toBe("~/data/sets");
    expect(destinationFor("~", "pick")).toBe("~/pick");
    expect(destinationFor("~/data/", "pick")).toBe("~/data/pick");
  });
});

describe("PC target checks follow the server", () => {
  test("only private, usable IPv4 addresses pass", () => {
    for (const host of [
      "192.168.0.51",
      "10.0.0.7",
      "172.31.255.1",
      " 10.1.2.3 ",
    ])
      expect(pcHostProblem(host)).toBeNull();
    expect(pcHostProblem("")).toBe("PC의 IP 주소를 입력하세요.");
    for (const host of ["robot-pc", "192.168.01.5", "192.168.0", "256.1.1.1"])
      expect(pcHostProblem(host)).toContain("IP 주소(예: 192.168.0.51)");
    for (const host of [
      "8.8.8.8",
      "127.0.0.1",
      "169.254.1.1",
      "172.32.0.1",
      "0.0.0.0",
      "192.0.0.9",
      "224.0.0.1",
      "255.255.255.255",
    ])
      expect(pcHostProblem(host)).toContain("사내망 IP");
    // IPv6 is left to the server.
    expect(pcHostProblem("fd00::1")).toBeNull();
  });

  test("port, account and folder use the server's limits", () => {
    expect(pcPortProblem(22)).toBeNull();
    expect(pcPortProblem(0)).toContain("1–65535");
    expect(pcPortProblem(65536)).toContain("1–65535");
    expect(pcPortProblem(Number.NaN)).toContain("1–65535");
    expect(pcUsernameProblem("robot_1")).toBeNull();
    expect(pcUsernameProblem("")).toContain("입력하세요");
    expect(pcUsernameProblem("1robot")).toContain("영문이나 _로 시작");
    expect(pcUsernameProblem(`a${"b".repeat(64)}`)).toContain("64자");
    expect(pcDestinationProblem("~/datasets/pick")).toBeNull();
    expect(pcDestinationProblem("/data/pick")).toContain("~/ 로 시작");
    expect(pcDestinationProblem("~/datasets//pick")).toContain("빈 폴더 이름");
    expect(pcDestinationProblem("~/datasets/")).toContain("빈 폴더 이름");
    expect(pcDestinationProblem("~/../etc")).toContain("'..'");
    expect(pcDestinationProblem(`~/${"a".repeat(256)}`)).toContain("255자");
  });
});
