import { describe, expect, test } from "bun:test";
import { hfViewerPath } from "../hf-viewer-path";

describe("hfViewerPath", () => {
  test("a typed id opens the dataset", () => {
    expect(hfViewerPath("lerobot/pusht")).toBe("/lerobot/pusht");
    expect(hfViewerPath("  rainbowrobotics/Tray_Sorting_v2 ")).toBe(
      "/rainbowrobotics/Tray_Sorting_v2",
    );
  });

  test("a pasted page address opens the same dataset", () => {
    for (const address of [
      "https://huggingface.co/datasets/lerobot/pusht",
      "https://huggingface.co/datasets/lerobot/pusht/tree/main",
      "huggingface.co/datasets/lerobot/pusht?row=3",
      "https://hf.co/datasets/lerobot/pusht#readme",
    ])
      expect(hfViewerPath(address)).toBe("/lerobot/pusht");
  });

  test("text that names no dataset opens nothing", () => {
    for (const text of [
      "",
      "pusht",
      "lerobot/pusht/extra",
      "lerobot/ pusht",
      "https://huggingface.co/lerobot/pusht",
      "https://huggingface.co/datasets/lerobot",
      "~nas/1234",
      "../etc/passwd",
    ])
      expect(hfViewerPath(text)).toBeNull();
  });

  test("this site's own pages are not taken for an organization", () => {
    expect(hfViewerPath("api/v1")).toBeNull();
    expect(hfViewerPath("Library/x")).toBeNull();
    expect(hfViewerPath("jobs/x")).toBeNull();
  });
});
