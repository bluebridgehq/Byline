import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Store } from "../src/store.ts";

const event = (pr: number) => ({
  kind: "verdict",
  repo: "o/r",
  pr,
  headSha: `sha${pr}`,
  body: { outcome: "verified" },
});

describe("Store", () => {
  it("claims a delivery once, and again after it is released", () => {
    const s = new Store();
    expect(s.claimDelivery("d1", "pull_request")).toBe(true);
    expect(s.claimDelivery("d1", "pull_request")).toBe(false);
    s.releaseDelivery("d1");
    expect(s.claimDelivery("d1", "pull_request")).toBe(true);
  });

  it("chains each event to the one before it", () => {
    const s = new Store();
    const a = s.appendEvent(event(1));
    const b = s.appendEvent(event(2));
    expect(a.prevHash).toBe("0".repeat(64));
    expect(b.prevHash).toBe(a.hash);
    expect(b.seq).toBe(2);
    expect(s.verifyChain()).toBeNull();
  });

  it("keeps data on disk across restarts and detects a row edited behind its back", () => {
    const path = join(mkdtempSync(join(tmpdir(), "byline-store-")), "nested", "byline.sqlite");
    const s1 = new Store(path);
    s1.appendEvent(event(1));
    s1.appendEvent(event(2));
    s1.claimDelivery("d1", "pull_request");
    s1.close();

    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE events SET body = ? WHERE seq = 1").run('{"outcome":"enforced"}');
    raw.close();

    const s2 = new Store(path);
    expect(s2.events()).toHaveLength(2);
    expect(s2.claimDelivery("d1", "pull_request")).toBe(false);
    expect(s2.verifyChain()).toBe(1);
  });
});
