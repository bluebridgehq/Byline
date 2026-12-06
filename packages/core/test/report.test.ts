import { describe, expect, it } from "vitest";
import { encodeAnchor, merkleProof, merkleRoot } from "../src/anchor.ts";
import {
  canonicalJson,
  checkReportAnchors,
  eventHash,
  type Inclusion,
  type LogEvent,
  REPORT_TYPE,
  reportPublicKey,
  type SignedStandingReport,
  type StandingReport,
  signReport,
  verifyReport,
} from "../src/report.ts";

const SEED = "07".repeat(32);
const BADGE = "JyP9VxpeoFM1HvSeQCfY9";
const TX = "ab".repeat(32);
const ANCHOR_TX = "cd".repeat(32);
const KEY = reportPublicKey(SEED);
const OPERATOR = "4n3gia6rMtmPnmrBCx5aTzqEP8UZSKRmdS2C3xAimN9pNPxxuS";

function chain(bodies: Array<Pick<LogEvent, "kind" | "body">>): LogEvent[] {
  const out: LogEvent[] = [];
  let prev = "0".repeat(64);
  bodies.forEach((b, i) => {
    const partial = {
      seq: i + 1,
      at: `2026-12-0${(i % 9) + 1}T00:00:00.000Z`,
      kind: b.kind,
      repo: b.kind === "x402_paid" ? "" : "a/b",
      pr: b.kind === "x402_paid" ? 0 : 1,
      headSha: "",
      body: b.body,
      prevHash: prev,
    };
    const e = { ...partial, hash: eventHash(partial) };
    out.push(e);
    prev = e.hash;
  });
  return out;
}

function makeReport(): SignedStandingReport {
  const log = chain([
    { kind: "verdict", body: { outcome: "verified", verdict: { agent: { badge: BADGE } } } },
    { kind: "merged", body: { badge: BADGE } },
    { kind: "released", body: { badge: BADGE, txHash: "ee".repeat(32) } },
    { kind: "x402_paid", body: { about: BADGE, txHash: TX } },
  ]);
  const anchored = log.slice(0, 3);
  const leaves = anchored.map((e) => e.hash);
  const inclusionOf = (i: number): Inclusion => ({
    seq: i + 1,
    anchorTx: ANCHOR_TX,
    root: merkleRoot(leaves),
    fromSeq: 1,
    toSeq: 3,
    headHash: anchored[2]?.hash ?? "",
    proof: merkleProof(leaves, i),
  });
  const report: StandingReport = {
    type: REPORT_TYPE,
    issuer: { url: "https://byline.test", publicKey: reportPublicKey(SEED) },
    issuedAt: "2026-12-06T00:00:00.000Z",
    network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    agent: { badge: BADGE, tokenId: "1646" },
    record: {
      prs: 1,
      repos: 1,
      verified: 1,
      merged: 1,
      spam: 0,
      depositsPaid: 1,
      refunded: 1,
      forfeited: 0,
      bounties: 0,
    },
    ownerProof: { status: "none" },
    events: anchored,
    inclusion: inclusionOf(2),
    inclusions: [0, 1, 2].map(inclusionOf),
    log: { length: 4, head: log[3]?.hash, intact: true },
    payment: {
      txHash: TX,
      payer: "payer",
      payTo: "payee",
      amount: "100000",
      asset: "EUDemo",
      logEvent: log[3] as LogEvent,
    },
  };
  return signReport(report, SEED);
}

const failed = (r: ReturnType<typeof verifyReport>) =>
  r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("standing report", () => {
  it("signs canonically, so key order does not matter", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}');
    const r = makeReport();
    const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(r).reverse())));
    expect(verifyReport(shuffled, KEY).ok).toBe(true);
  });

  it("passes every check on an untouched report, after a JSON round trip", () => {
    const r = JSON.parse(JSON.stringify(makeReport()));
    const v = verifyReport(r, KEY);
    expect(failed(v)).toEqual([]);
    expect(v.checks.map((c) => c.name)).toEqual([
      "issuer",
      "signature",
      "event hashes",
      "event links",
      "payment entry",
      "merkle proofs",
    ]);
    expect(v.checks.at(-1)?.detail).toMatch(/^3 of 3 events proven/);
  });

  it("refuses to sign for a key it does not hold", () => {
    const r = makeReport();
    expect(() =>
      signReport({ ...r, issuer: { ...r.issuer, publicKey: "00".repeat(32) } }, SEED),
    ).toThrow(/different issuer key/);
  });

  it("catches an edited record", () => {
    const r = makeReport();
    r.record.spam = 0;
    r.record.merged = 9;
    expect(failed(verifyReport(r, KEY))).toEqual(["signature"]);
  });

  it("fails a report re-signed with someone else's key, pinned or not", () => {
    const other = "09".repeat(32);
    const { signature: _, ...unsigned } = makeReport();
    const forged = signReport(
      {
        ...unsigned,
        issuer: { ...unsigned.issuer, publicKey: reportPublicKey(other) },
        record: { ...unsigned.record, merged: 999, spam: 0 },
      },
      other,
    );
    expect(failed(verifyReport(forged))).toEqual(["issuer"]);
    expect(failed(verifyReport(forged, KEY))).toEqual(["issuer"]);
  });

  it("catches an event edited before signing", () => {
    const { signature: _, ...unsigned } = makeReport();
    const events = unsigned.events.map((e) => (e.seq === 2 ? { ...e, kind: "spam" } : e));
    const r = signReport({ ...unsigned, events }, SEED);
    expect(failed(verifyReport(r, KEY))).toEqual(["event hashes"]);
  });

  it("catches a broken link between events", () => {
    const { signature: _, ...unsigned } = makeReport();
    const events = chain([
      { kind: "verdict", body: { a: 1 } },
      { kind: "merged", body: { a: 2 } },
    ]);
    const relinked = [
      events[0] as LogEvent,
      { ...(events[1] as LogEvent), prevHash: "11".repeat(32) },
    ];
    relinked[1] = { ...(relinked[1] as LogEvent), hash: eventHash(relinked[1] as LogEvent) };
    const r = signReport({ ...unsigned, events: relinked, inclusion: null, inclusions: [] }, SEED);
    expect(failed(verifyReport(r, KEY))).toEqual(["event links"]);
  });

  it("catches any Merkle proof that does not reach its root", () => {
    const { signature: _, ...unsigned } = makeReport();
    const all = unsigned.inclusions as Inclusion[];
    const wrongRoot = all.map((i) => (i.seq === 1 ? { ...i, root: "22".repeat(32) } : i));
    const v = verifyReport(signReport({ ...unsigned, inclusions: wrongRoot }, SEED), KEY);
    expect(failed(v)).toEqual(["merkle proofs"]);
    expect(v.checks.at(-1)?.detail).toMatch(/events 1 do not prove/);
    const outside = all.map((i) => (i.seq === 3 ? { ...i, toSeq: 2 } : i));
    expect(
      failed(verifyReport(signReport({ ...unsigned, inclusions: outside }, SEED), KEY)),
    ).toEqual(["merkle proofs"]);
  });

  it("still checks a report from before every event carried a proof", () => {
    const { signature: _, inclusions: __, ...unsigned } = makeReport();
    const v = verifyReport(signReport(unsigned, SEED), KEY);
    expect(failed(v)).toEqual([]);
    expect(v.checks.at(-1)?.detail).toMatch(/^1 of 3 events proven/);
  });

  it("catches a payment entry for another transaction", () => {
    const { signature: _, ...unsigned } = makeReport();
    const r = signReport(
      { ...unsigned, payment: { ...unsigned.payment, txHash: "99".repeat(32) } },
      SEED,
    );
    expect(failed(verifyReport(r, KEY))).toEqual(["payment entry"]);
  });

  it("rejects things that are not reports", () => {
    expect(verifyReport(null).ok).toBe(false);
    expect(verifyReport({ type: "other" }).checks[0]?.name).toBe("format");
    const r = makeReport();
    expect(failed(verifyReport({ ...r, signature: "zz" }, KEY))).toEqual(["signature"]);
  });

  it("compares the anchors with what Byline's operator sent on chain", async () => {
    const r = makeReport();
    const inc = r.inclusion as Inclusion;
    const good = encodeAnchor({ root: inc.root, fromSeq: 1, toSeq: 3, headHash: inc.headHash });
    const from =
      (data: Uint8Array, sender = OPERATOR) =>
      async () => ({ data, sender });
    expect(await checkReportAnchors(r, OPERATOR, from(good))).toMatchObject({ ok: true });
    const bad = encodeAnchor({
      root: "33".repeat(32),
      fromSeq: 1,
      toSeq: 3,
      headHash: inc.headHash,
    });
    expect(await checkReportAnchors(r, OPERATOR, from(bad))).toMatchObject({
      ok: false,
      detail: /root/,
    });
    expect(await checkReportAnchors(r, OPERATOR, async () => null)).toMatchObject({ ok: false });
    expect(
      await checkReportAnchors(
        { ...r, inclusion: null, inclusions: [] },
        OPERATOR,
        async () => null,
      ),
    ).toMatchObject({ ok: true });
  });

  it("refuses an anchor that someone other than Byline's operator sent", async () => {
    const r = makeReport();
    const inc = r.inclusion as Inclusion;
    const data = encodeAnchor({ root: inc.root, fromSeq: 1, toSeq: 3, headHash: inc.headHash });
    const someone = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
    expect(
      await checkReportAnchors(r, OPERATOR, async () => ({ data, sender: someone })),
    ).toMatchObject({ ok: false, detail: /sent by 3kBx/ });
    expect(
      await checkReportAnchors(r, undefined, async () => ({ data, sender: OPERATOR })),
    ).toMatchObject({ ok: false, detail: /no anchor account pinned/ });
  });
});
