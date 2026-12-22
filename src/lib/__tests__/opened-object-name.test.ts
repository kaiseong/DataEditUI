import { describe, expect, test } from "bun:test";

import {
  giveOpenedObjectName,
  openedObjectName,
  type OpenedObjectName,
} from "@/lib/opened-object-name";

/** Apply the arrivals in order; a null answer leaves the state as it was. */
function arrive(
  start: OpenedObjectName,
  ...names: Array<[name: string, own: boolean]>
): OpenedObjectName {
  return names.reduce(
    (state, [name, own]) => giveOpenedObjectName(state, name, own) ?? state,
    start,
  );
}

const typed = (state: OpenedObjectName, value: string): OpenedObjectName => ({
  ...state,
  current: value,
});

describe("the name of the object the review editor opens", () => {
  // The template's episode calls object 1 "bracket"; this video saved it as
  // "connector".
  test("this video's saved name wins whichever answer arrives first", () => {
    const start = openedObjectName("객체 1");
    expect(arrive(start, ["bracket", false], ["connector", true]).current).toBe(
      "connector",
    );
    expect(arrive(start, ["connector", true], ["bracket", false]).current).toBe(
      "connector",
    );
  });

  test("the carried name shows while the saved name has not arrived", () => {
    const state = arrive(openedObjectName("객체 1"), ["bracket", false]);
    expect(state).toEqual({
      current: "bracket",
      given: "bracket",
      ownGiven: false,
    });
  });

  test("a carried name alone stays (a video without a saved object 1)", () => {
    expect(arrive(openedObjectName("객체 1"), ["bracket", false]).current).toBe(
      "bracket",
    );
  });

  test("a name the person typed is never replaced", () => {
    const start = typed(openedObjectName("객체 1"), "typed-name");
    expect(giveOpenedObjectName(start, "bracket", false)).toBeNull();
    expect(giveOpenedObjectName(start, "connector", true)).toBeNull();
    // typed after the carried name arrived, before the saved one
    const later = typed(
      arrive(openedObjectName("객체 1"), ["bracket", false]),
      "typed-name",
    );
    expect(arrive(later, ["connector", true]).current).toBe("typed-name");
    // typed after the saved name arrived
    const last = typed(
      arrive(openedObjectName("객체 1"), ["connector", true]),
      "typed-name",
    );
    expect(arrive(last, ["bracket", false]).current).toBe("typed-name");
  });

  test("a refused own name does not close the door for a later one", () => {
    // typed, then cleared back to what the editor gave: still the editor's
    const start = typed(openedObjectName("객체 1"), "x");
    expect(giveOpenedObjectName(start, "connector", true)).toBeNull();
    const back = typed(start, "객체 1");
    expect(arrive(back, ["connector", true])).toEqual({
      current: "connector",
      given: "connector",
      ownGiven: true,
    });
  });

  test("the same name from both sources is given once and kept", () => {
    const state = arrive(
      openedObjectName("객체 1"),
      ["connector", false],
      ["connector", true],
      ["bracket", false],
    );
    expect(state).toEqual({
      current: "connector",
      given: "connector",
      ownGiven: true,
    });
  });
});
