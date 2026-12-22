import { describe, expect, test } from "bun:test";
import {
  datasetIdFromRoute,
  datasetJobsPath,
  datasetSiblingPath,
} from "../dataset-navigation";

describe("datasetJobsPath", () => {
  test("narrows the job record to one dataset, which the rail then shows", () => {
    const path = datasetJobsPath("a b/c");
    expect(path).toBe("/jobs?dataset=a+b%2Fc");
    const [pathname, search] = path.split("?");
    expect(datasetIdFromRoute(pathname, search)).toBe("a b/c");
  });
});

describe("datasetSiblingPath", () => {
  test("keeps the step when the dataset changes", () => {
    expect(datasetSiblingPath("/datasets/a/curate", "b")).toBe(
      "/datasets/b/curate",
    );
    expect(datasetSiblingPath("/datasets/a/curate/", "b")).toBe(
      "/datasets/b/curate",
    );
  });
  test("the overview stays the overview", () => {
    expect(datasetSiblingPath("/datasets/a", "b")).toBe("/datasets/b");
  });
  test("encodes the new id and round-trips through the route parser", () => {
    const path = datasetSiblingPath("/datasets/a/curate", "x y/z");
    expect(path).toBe("/datasets/x%20y%2Fz/curate");
    expect(datasetIdFromRoute(path, "")).toBe("x y/z");
  });
  test("a non-dataset route falls back to the overview", () => {
    expect(datasetSiblingPath("/library", "b")).toBe("/datasets/b");
  });
});
