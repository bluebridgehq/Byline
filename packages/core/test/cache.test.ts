import { describe, expect, it, vi } from "vitest";
import { cachedRegistry, TtlCache } from "../src/cache.ts";
import type { Registry } from "../src/registry.ts";

const clock = () => {
  let t = 0;
  return { now: () => t, tick: (ms: number) => (t += ms) };
};

describe("TtlCache", () => {
  it("serves a cached value until it expires", async () => {
    const c = clock();
    const cache = new TtlCache(60_000, 15_000, 100, c.now);
    const load = vi.fn(async () => "v");

    await cache.get("k", load);
    c.tick(59_000);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(1);

    c.tick(2_000);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps null answers for a shorter time", async () => {
    const c = clock();
    const cache = new TtlCache(60_000, 15_000, 100, c.now);
    const load = vi.fn(async () => null);

    await cache.get("k", load);
    c.tick(16_000);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("never stores a failure", async () => {
    const cache = new TtlCache();
    const load = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("ok");

    await expect(cache.get("k", load)).rejects.toThrow("down");
    expect(await cache.get("k", load)).toBe("ok");
  });

  it("shares one request between concurrent callers", async () => {
    const cache = new TtlCache();
    const load = vi.fn(async () => "v");
    await Promise.all([cache.get("k", load), cache.get("k", load), cache.get("k", load)]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("drops the oldest entry when full", async () => {
    const cache = new TtlCache(60_000, 15_000, 2);
    const load = vi.fn(async () => "v");
    await cache.get("a", load);
    await cache.get("b", load);
    await cache.get("c", load);
    await cache.get("a", load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});

describe("cachedRegistry", () => {
  it("caches each lookup by its own key", async () => {
    const inner: Registry = {
      ownerOfKey: vi.fn(async () => null),
      agentByKey: vi.fn(async () => null),
      checkBadge: vi.fn(async () => ({ badgeValid: true, checks: {}, issues: [] })),
      fetchCard: vi.fn(async () => ({ sha256Hex: "00" })),
    };
    const r = cachedRegistry(inner);
    await r.ownerOfKey("k1");
    await r.ownerOfKey("k1");
    await r.ownerOfKey("k2");
    await r.checkBadge("b");
    await r.checkBadge("b");
    expect(inner.ownerOfKey).toHaveBeenCalledTimes(2);
    expect(inner.checkBadge).toHaveBeenCalledTimes(1);
  });
});
