import { describe, expect, test } from "bun:test";
import { hfDeleteConfirmed } from "../../components/workbench/hf-library";

describe("Hugging Face permanent delete", () => {
  test("turns on only when the repository name is typed exactly", () => {
    const target = { name: "pick_place" };
    expect(hfDeleteConfirmed(target, "")).toBe(false);
    expect(hfDeleteConfirmed(target, "pick")).toBe(false);
    expect(hfDeleteConfirmed(target, "Pick_Place")).toBe(false);
    expect(hfDeleteConfirmed(target, "pick_place")).toBe(true);
    // Stray spaces from a paste do not count against it.
    expect(hfDeleteConfirmed(target, " pick_place ")).toBe(true);
  });
});
