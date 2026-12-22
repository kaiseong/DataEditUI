import { describe, expect, test } from "bun:test";
import {
  readLibraryLocation,
  withLibraryLocation,
  type LibraryLocation,
} from "../library-location";

const DEFAULT: LibraryLocation = {
  source: "nas",
  query: "",
  area: "all",
  readiness: "all",
  page: 0,
};

describe("library place in the address", () => {
  test("a bare address is the default library", () => {
    expect(readLibraryLocation("")).toEqual(DEFAULT);
    expect(withLibraryLocation("/library", DEFAULT)).toBe("/library");
  });

  test("search, filters, page and tab survive a round trip", () => {
    const place: LibraryLocation = {
      source: "hf",
      query: "tray sorting",
      area: "derived",
      readiness: "missing",
      page: 2,
    };
    const path = withLibraryLocation("/library", place);
    expect(path).toBe(
      "/library?source=hf&q=tray+sorting&area=derived&status=missing&page=3",
    );
    expect(readLibraryLocation(path.split("?")[1])).toEqual(place);
  });

  test("malformed values fall back to the default", () => {
    expect(
      readLibraryLocation(
        "source=ftp&area=elsewhere&status=broken&page=-4&q=" + "x".repeat(400),
      ),
    ).toEqual({ ...DEFAULT, query: "x".repeat(160) });
    expect(readLibraryLocation("page=2.5").page).toBe(0);
    expect(readLibraryLocation("page=abc").page).toBe(0);
  });

  test("a job's output link searches 작업본 until the search changes", () => {
    const arrived = readLibraryLocation("output=outputs%2Fpick-cup");
    expect(arrived).toEqual({
      ...DEFAULT,
      query: "outputs/pick-cup",
      area: "derived",
    });
    // Shown as it arrived: the address stays as it was.
    expect(
      withLibraryLocation("/library?output=outputs%2Fpick-cup", arrived),
    ).toBe("/library?output=outputs%2Fpick-cup");
    // Another area on the same search keeps the output notice.
    const allAreas = withLibraryLocation("/library?output=outputs%2Fpick-cup", {
      ...arrived,
      area: "all",
    });
    expect(readLibraryLocation(allAreas.split("?")[1])).toEqual({
      ...arrived,
      area: "all",
    });
    expect(allAreas).toContain("output=");
    // A new search ends the output lookup.
    expect(
      withLibraryLocation("/library?output=outputs%2Fpick-cup", {
        ...arrived,
        query: "kitchen",
      }),
    ).toBe("/library?q=kitchen&area=derived");
  });

  test("other parameters of the address stay", () => {
    expect(
      withLibraryLocation("/library?dataset=abc&page=4", {
        ...DEFAULT,
        readiness: "ready",
      }),
    ).toBe("/library?dataset=abc&status=ready");
  });
});
