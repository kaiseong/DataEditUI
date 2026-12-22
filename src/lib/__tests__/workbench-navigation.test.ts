import { describe, expect, test } from "bun:test";
import {
  activeNavKey,
  bandHeading,
  datasetMetaLine,
  isDatasetScopedPath,
  railNavigation,
} from "../workbench-navigation";

const ID = "5f0e1d2c-3b4a-4968-8776-655443322110";

describe("activeNavKey", () => {
  test("dataset routes map to overview or curate", () => {
    expect(activeNavKey(`/datasets/${ID}`)).toBe("overview");
    expect(activeNavKey(`/datasets/${ID}/`)).toBe("overview");
    expect(activeNavKey(`/datasets/${ID}/curate`)).toBe("curate");
  });
  test("query-scoped workflow pages and global pages map by first segment", () => {
    expect(activeNavKey("/augment")).toBe("augment");
    expect(activeNavKey("/validate")).toBe("validate");
    expect(activeNavKey("/deliver")).toBe("deliver");
    expect(activeNavKey("/library")).toBe("library");
    expect(activeNavKey("/merge")).toBe("merge");
    expect(activeNavKey("/jobs")).toBe("jobs");
    expect(activeNavKey("/profiles")).toBe("profiles");
  });
  test("routes outside the rail have no active item", () => {
    expect(activeNavKey("/viewer")).toBeNull();
    expect(activeNavKey("")).toBeNull();
  });
  test('"/" is the library: the server shows it there without changing the address', () => {
    expect(activeNavKey("/")).toBe("library");
    expect(isDatasetScopedPath("/")).toBe(false);
    expect(bandHeading("/")).toEqual({ step: null, title: "라이브러리" });
    const library = railNavigation("/", "").global.find(
      (item) => item.key === "library",
    );
    expect(library?.active).toBe(true);
  });
});

describe("isDatasetScopedPath", () => {
  test("dataset pages keep the page when another dataset is chosen", () => {
    expect(isDatasetScopedPath(`/datasets/${ID}`)).toBe(true);
    expect(isDatasetScopedPath("/augment")).toBe(true);
    expect(isDatasetScopedPath("/deliver")).toBe(true);
  });
  test("global pages are not dataset scoped", () => {
    expect(isDatasetScopedPath("/library")).toBe(false);
    expect(isDatasetScopedPath("/jobs")).toBe(false);
  });
});

describe("railNavigation", () => {
  test("dataset items resolve with the id and the current one is active", () => {
    const nav = railNavigation("/augment", ID);
    const augment = nav.dataset.find((item) => item.key === "augment");
    expect(augment?.href).toBe(`/augment?dataset=${ID}`);
    expect(augment?.active).toBe(true);
    expect(nav.dataset.find((item) => item.key === "curate")?.href).toBe(
      `/datasets/${ID}/curate`,
    );
    expect(nav.global.every((item) => !item.active)).toBe(true);
  });
  test("without a dataset the dataset items are disabled and global ones still work", () => {
    const nav = railNavigation("/library", "");
    expect(nav.dataset.every((item) => item.href === null)).toBe(true);
    expect(nav.global.find((item) => item.key === "library")).toMatchObject({
      href: "/library",
      active: true,
    });
  });
});

describe("rail steps and the band heading", () => {
  test("dataset items carry their step 1–5; shared pages none", () => {
    const nav = railNavigation(`/datasets/${ID}`, ID);
    expect(nav.dataset.map((item) => [item.step, item.label])).toEqual([
      [1, "개요"],
      [2, "선별·가공"],
      [3, "영역 분할"],
      [4, "검증"],
      [5, "전달"],
    ]);
    expect(nav.global.every((item) => item.step === undefined)).toBe(true);
    // without a dataset the steps keep their numbers
    expect(railNavigation("/library", "").dataset[2].step).toBe(3);
  });
  test("the band names the route with the rail's own label", () => {
    expect(bandHeading(`/datasets/${ID}`)).toEqual({ step: 1, title: "개요" });
    expect(bandHeading(`/datasets/${ID}/curate`)).toEqual({
      step: 2,
      title: "선별·가공",
    });
    expect(bandHeading("/augment")).toEqual({ step: 3, title: "영역 분할" });
    expect(bandHeading("/validate")).toEqual({ step: 4, title: "검증" });
    expect(bandHeading("/deliver")).toEqual({ step: 5, title: "전달" });
    expect(bandHeading("/library")).toEqual({
      step: null,
      title: "라이브러리",
    });
    expect(bandHeading("/jobs")).toEqual({ step: null, title: "작업 기록" });
    expect(bandHeading("/merge")).toEqual({ step: null, title: "합치기" });
    expect(bandHeading("/profiles")).toEqual({ step: null, title: "사용자" });
  });
  test("routes outside the rail name themselves", () => {
    expect(bandHeading("/viewer")).toEqual({ step: null, title: null });
  });
});

describe("datasetMetaLine", () => {
  test("joins the readable parts that exist, never the fingerprint", () => {
    const dataset = {
      fingerprint: "0123456789abcdef0123456789abcdef",
      codebase_version: "v3.0",
      total_episodes: 32,
    };
    expect(datasetMetaLine(dataset)).toBe("v3.0 · 32 EP");
    expect(datasetMetaLine({ codebase_version: "v3.0" })).toBe("v3.0");
    expect(datasetMetaLine({})).toBe("");
  });
});
