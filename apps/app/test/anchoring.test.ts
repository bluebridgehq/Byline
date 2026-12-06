import { MockAnchorer, MOCK_ANCHOR_ACCOUNT as OPERATOR } from "@byline/chain";
import { encodeAnchor, verifyMerkleProof } from "@byline/core";
import { beforeEach, describe, expect, it } from "vitest";
import { anchorOf, anchorPending, checkBatch } from "../src/anchoring.ts";
import { Store } from "../src/store.ts";

const add = (store: Store, pr: number) =>
  store.appendEvent({ kind: "verdict", repo: "o/r", pr, headSha: `sha${pr}`, body: { pr } });

describe("anchoring", () => {
  let store: Store;
  let chain: MockAnchorer;

  beforeEach(() => {
    store = new Store();
    chain = new MockAnchorer();
  });

  it("does nothing when every event is already anchored", async () => {
    expect(await anchorPending(store, chain)).toBeNull();
    add(store, 1);
    await anchorPending(store, chain);
    expect(await anchorPending(store, chain)).toBeNull();
    expect(chain.posted.size).toBe(1);
  });

  it("anchors each new stretch of the log once, ending at the log head", async () => {
    for (const pr of [1, 2, 3]) add(store, pr);
    const first = await anchorPending(store, chain);
    expect(first).toMatchObject({ fromSeq: 1, toSeq: 3, headHash: store.head()?.hash });

    for (const pr of [4, 5]) add(store, pr);
    const second = await anchorPending(store, chain);
    expect(second).toMatchObject({ fromSeq: 4, toSeq: 5 });
    expect(store.anchors()).toHaveLength(2);
    expect(store.unanchoredEvents()).toEqual([]);
  });

  it("gives every anchored event a proof that leads to its batch's root", async () => {
    for (const pr of [1, 2, 3, 4, 5]) add(store, pr);
    await anchorPending(store, chain);
    add(store, 6);
    for (const e of store.events()) {
      const a = anchorOf(store, e);
      if (e.seq === 6) {
        expect(a).toBeNull();
        continue;
      }
      expect(a && verifyMerkleProof(e.hash, a.proof, a.batch.root)).toBe(true);
    }
  });

  it("matches what it reads back from chain", async () => {
    for (const pr of [1, 2]) add(store, pr);
    const batch = await anchorPending(store, chain);
    if (!batch) throw new Error("no batch");
    expect(await checkBatch(store, chain, batch, OPERATOR)).toEqual({ batch, ok: true });
  });

  it("notices a root on chain that differs from the log, and a missing transaction", async () => {
    for (const pr of [1, 2]) add(store, pr);
    const batch = await anchorPending(store, chain);
    if (!batch) throw new Error("no batch");
    chain.posted.set(batch.txHash, encodeAnchor({ ...batch, root: "ab".repeat(32) }));
    expect(await checkBatch(store, chain, batch, OPERATOR)).toMatchObject({
      ok: false,
      problem: "root on chain does not match the local log",
    });
    chain.posted.delete(batch.txHash);
    expect(await checkBatch(store, chain, batch, OPERATOR)).toMatchObject({ ok: false });
  });

  it("fails an anchor sent by any account but the operator, or with no operator known", async () => {
    add(store, 1);
    const batch = await anchorPending(store, chain);
    if (!batch) throw new Error("no batch");
    const someone = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
    const copycat = new MockAnchorer(someone);
    copycat.posted.set(batch.txHash, chain.posted.get(batch.txHash) as Uint8Array);
    expect(await checkBatch(store, copycat, batch, OPERATOR)).toMatchObject({
      ok: false,
      problem: `sent by ${someone}, not the operator ${OPERATOR}`,
    });
    expect(await checkBatch(store, chain, batch, undefined)).toMatchObject({
      ok: false,
      problem: /no operator account known/,
    });
  });

  it("leaves the store untouched when posting fails, so the next tick retries", async () => {
    add(store, 1);
    const failing = {
      anchor: async () => Promise.reject(new Error("node down")),
      read: chain.read,
    };
    await expect(anchorPending(store, failing)).rejects.toThrow("node down");
    expect(store.anchors()).toEqual([]);
    expect(await anchorPending(store, chain)).toMatchObject({ fromSeq: 1, toSeq: 1 });
  });
});
