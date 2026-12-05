import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openStore, Store } from "../src/store.ts";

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

  it("exports the log so another store can check it, and catches an edited export", () => {
    const s = new Store();
    s.appendEvent(event(1));
    const last = s.appendEvent(event(2));
    s.recordAnchor({ fromSeq: 1, toSeq: 2, root: "r", headHash: last.hash, txHash: "t" });
    const log = s.exportLog();

    const copy = new Store();
    copy.importLog(JSON.parse(JSON.stringify(log)));
    expect(copy.verifyChain()).toBeNull();
    expect(copy.exportLog()).toEqual(log);
    expect(() => copy.importLog(log)).toThrow(/empty store/);

    const edited = structuredClone(log);
    (edited.events[0] as { body: unknown }).body = { outcome: "enforced" };
    const forged = new Store();
    forged.importLog(edited);
    expect(forged.verifyChain()).toBe(1);
  });

  it("starts an empty store from a seed log, and leaves a used one alone", () => {
    const s = new Store();
    s.appendEvent(event(1));
    const dir = mkdtempSync(join(tmpdir(), "byline-seed-"));
    const seed = join(dir, "log.json");
    writeFileSync(seed, JSON.stringify(s.exportLog()));

    const db = join(dir, "byline.sqlite");
    const first = openStore(db, seed);
    expect(first.exportLog()).toEqual(s.exportLog());
    first.appendEvent(event(2));
    first.close();

    const again = openStore(db, seed);
    expect(again.head()?.seq).toBe(2);
    again.close();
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
