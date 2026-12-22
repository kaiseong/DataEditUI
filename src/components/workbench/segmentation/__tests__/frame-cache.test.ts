import { describe, expect, test } from "bun:test";
import { FrameCache } from "../frame-cache";

describe("FrameCache", () => {
  test("keeps the most recently used frames and revokes the oldest", () => {
    const revoked: string[] = [];
    const cache = new FrameCache(2, (url) => revoked.push(url));
    cache.put("f0", "blob:0");
    cache.put("f1", "blob:1");
    expect(cache.get("f0")).toBe("blob:0"); // f0 is now the newest
    cache.put("f2", "blob:2");
    expect(revoked).toEqual(["blob:1"]);
    expect(cache.get("f1")).toBeUndefined();
    expect(cache.get("f0")).toBe("blob:0");
    expect(cache.size).toBe(2);
  });

  test("never revokes a frame that is still on screen", () => {
    const revoked: string[] = [];
    const cache = new FrameCache(1, (url) => revoked.push(url));
    cache.put("f0", "blob:0");
    // f0 is displayed while f1 arrives: both stay until f0 leaves the screen.
    cache.put("f1", "blob:1", ["blob:0"]);
    expect(revoked).toEqual([]);
    cache.put("f2", "blob:2", ["blob:1"]);
    expect(revoked).toEqual(["blob:0"]);
    expect(cache.get("f1")).toBe("blob:1");
  });

  test("replacing a frame revokes the old URL once", () => {
    const revoked: string[] = [];
    const cache = new FrameCache(4, (url) => revoked.push(url));
    cache.put("f0", "blob:a");
    cache.put("f0", "blob:b");
    expect(revoked).toEqual(["blob:a"]);
    expect(cache.get("f0")).toBe("blob:b");
  });

  test("clear revokes every kept frame", () => {
    const revoked: string[] = [];
    const cache = new FrameCache(4, (url) => revoked.push(url));
    cache.put("f0", "blob:0");
    cache.put("f1", "blob:1");
    cache.clear();
    expect(revoked.sort()).toEqual(["blob:0", "blob:1"]);
    expect(cache.size).toBe(0);
  });
});
