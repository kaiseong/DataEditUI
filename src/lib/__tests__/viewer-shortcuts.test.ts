import { describe, expect, test } from "bun:test";
import { isFlagShortcut } from "../viewer-shortcuts";

const press = (
  overrides: Partial<Parameters<typeof isFlagShortcut>[0]> = {},
) => ({
  key: "f",
  code: "KeyF",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  repeat: false,
  ...overrides,
});

describe("isFlagShortcut", () => {
  test("plain f / F toggles", () => {
    expect(isFlagShortcut(press())).toBe(true);
    expect(isFlagShortcut(press({ key: "F" }))).toBe(true);
  });

  test("works with a Korean IME via the physical key", () => {
    expect(isFlagShortcut(press({ key: "ㄹ", code: "KeyF" }))).toBe(true);
  });

  test("leaves browser find and held keys alone", () => {
    expect(isFlagShortcut(press({ ctrlKey: true }))).toBe(false);
    expect(isFlagShortcut(press({ metaKey: true }))).toBe(false);
    expect(isFlagShortcut(press({ altKey: true }))).toBe(false);
    expect(isFlagShortcut(press({ repeat: true }))).toBe(false);
  });

  test("ignores other keys", () => {
    expect(isFlagShortcut(press({ key: "g", code: "KeyG" }))).toBe(false);
    expect(isFlagShortcut(press({ key: " ", code: "Space" }))).toBe(false);
  });
});
