import { describe, expect, test } from "bun:test";
import {
  jobLabel,
  jobResultLinks,
  jobResultNote,
} from "../../lib/job-presentation";

describe("job results", () => {
  test("merge, check, conversion and delivery jobs have specific labels", () => {
    for (const kind of [
      "datasets.merge",
      "datasets.validate",
      "datasets.convert_v21",
      "datasets.upload_hf",
      "datasets.copy_pc_key",
      "curation.materialize",
    ]) {
      expect(jobLabel({ kind })).not.toContain(kind);
    }
  });
  test("only terminal successful safe destinations are linked", () => {
    const job = {
      kind: "datasets.upload_hf",
      status: "succeeded" as const,
      result: { repo_id: "team/example" },
    };
    expect(jobResultLinks(job)[0].href).toBe(
      "https://huggingface.co/datasets/team/example",
    );
    expect(jobResultLinks({ ...job, status: "running" })).toEqual([]);
    expect(
      jobResultLinks({ ...job, result: { repo_id: "javascript:alert(1)" } }),
    ).toEqual([]);
  });
  test("registered output identities link each output rather than its current path", () => {
    const first = "12345678-1234-1234-1234-123456789012";
    const second = "87654321-1234-1234-1234-123456789012";
    const links = jobResultLinks({
      kind: "curation.materialize",
      status: "succeeded",
      result: {
        registered_outputs: [
          { dataset_id: first, name: "train", relative_path: "old-name" },
          { dataset_id: second, name: "eval", relative_path: "eval" },
        ],
      },
    });
    expect(links.map((link) => link.href)).toEqual([
      `/datasets/${first}`,
      `/datasets/${second}`,
    ]);
  });
  test("validation result opens the exact dataset and job, not an arbitrary default", () => {
    const links = jobResultLinks({
      id: "check-a",
      kind: "datasets.validate",
      status: "succeeded",
      payload: { dataset_id: "data-a" },
      result: { passed: false },
    });
    expect(links[0].href).toBe("/validate?dataset=data-a&job=check-a");
  });
  test("segmentation batch jobs lead back to the batch's review", () => {
    const dataset = "11111111-2222-4333-8444-555555555555";
    const batch = "0b5c2f3e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
    expect(
      jobResultLinks({
        kind: "segmentation.batch_prepare",
        status: "succeeded",
        payload: { dataset_id: dataset },
        result: { batch_id: batch },
      }),
    ).toEqual([
      {
        label: "작업 묶음 검토 열기",
        href: `/augment?dataset=${dataset}&step=3&batch=${batch}`,
      },
    ]);
    const output = "99999999-2222-4333-8444-555555555555";
    const exported = jobResultLinks({
      kind: "segmentation.batch_export",
      status: "succeeded",
      payload: { batch_id: batch },
      result: { registered_outputs: [{ dataset_id: output, name: "out" }] },
    });
    expect(exported.map((link) => link.href)).toEqual([
      `/datasets/${output}`,
      `/augment?step=3&batch=${batch}`,
    ]);
    expect(
      jobResultLinks({
        kind: "segmentation.batch_prepare",
        status: "succeeded",
        payload: { dataset_id: dataset },
        result: { batch_id: "../../x" },
      }),
    ).toEqual([]);
  });
  test("historical outputs without identities only offer an explicit path search", () => {
    const links = jobResultLinks({
      kind: "datasets.merge",
      status: "succeeded",
      result: { output: { name: "old", relative_path: "old space" } },
    });
    expect(links[0].href).toBe("/library?output=old+space");
  });
  test("a finished import opens the dataset it registered in the NAS list", () => {
    const dataset = "12345678-1234-1234-1234-123456789012";
    const job = {
      kind: "hf.import",
      status: "succeeded" as const,
      result: {
        repo_id: "rainbowrobotics/pick-cup",
        registered: true,
        dataset_id: dataset,
        readiness: "ready",
      },
    };
    expect(jobResultLinks(job).map((link) => link.href)).toEqual([
      `/datasets/${dataset}`,
      "https://huggingface.co/datasets/rainbowrobotics/pick-cup",
    ]);
    expect(jobResultNote(job)).toBeNull();
    // A row the scan's check found a problem in (a file cut short): the
    // line points at the link the card shows for it.
    const incomplete = {
      ...job,
      result: { ...job.result, readiness: "incomplete" },
    };
    expect(jobResultNote(incomplete)).toBe(
      "NAS 목록에 등록했지만 아직 열람 가능 상태가 아닙니다. 「데이터셋 열기」에서 이유를 확인하세요.",
    );
    expect(jobResultLinks(incomplete)[0]).toEqual({
      label: "데이터셋 열기",
      href: `/datasets/${dataset}`,
    });
    // Older imports carry no registration fields: no note.
    expect(jobResultNote({ ...job, result: { repo_id: "a/b" } })).toBeNull();
  });
  test("an import that could not register says the files are there and what registers them", () => {
    const job = {
      kind: "hf.import",
      status: "succeeded" as const,
      result: {
        registered: false,
        partial_failure: true,
        registration_problem: "failed",
      },
    };
    expect(jobResultNote(job)).toBe(
      "가져온 파일은 NAS에 있지만 NAS 목록에 등록하지 못했습니다. 라이브러리에서 새로 확인을 누르면 등록됩니다.",
    );
    expect(
      jobResultNote({
        ...job,
        result: { ...job.result, registration_problem: "path_in_trash" },
      }),
    ).toBe(
      "가져온 파일은 NAS에 있지만, 같은 경로의 데이터셋이 휴지통에 있어 NAS 목록에 등록하지 않았습니다.",
    );
    expect(jobResultNote({ ...job, kind: "datasets.merge" })).toBeNull();
    expect(jobResultNote({ ...job, status: "failed" })).toBeNull();
  });
});
