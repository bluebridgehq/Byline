import { describe, expect, it } from "vitest";
import { encodeAnchor, merkleProof, merkleRoot } from "../src/anchor.ts";
import {
  canonicalJson,
  checkReportAnchor,
  eventHash,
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
    inclusion: {
      seq: 3,
      anchorTx: ANCHOR_TX,
      root: merkleRoot(leaves),
      fromSeq: 1,
      toSeq: 3,
      headHash: anchored[2]?.hash ?? "",
      proof: merkleProof(leaves, 2),
    },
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
    expect(verifyReport(shuffled).ok).toBe(true);
  });

  it("passes every check on an untouched report, after a JSON round trip", () => {
    const r = JSON.parse(JSON.stringify(makeReport()));
    const v = verifyReport(r, reportPublicKey(SEED));
    expect(failed(v)).toEqual([]);
    expect(v.checks.map((c) => c.name)).toEqual([
      "issuer",
      "signature",
      "event hashes",
      "event links",
      "payment entry",
      "merkle proof",
    ]);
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
    expect(failed(verifyReport(r))).toEqual(["signature"]);
  });

  it("catches a key other than the pinned one", () => {
    const other = "09".repeat(32);
    const { signature: _, ...unsigned } = makeReport();
    const forged = signReport(
      { ...unsigned, issuer: { ...unsigned.issuer, publicKey: reportPublicKey(other) } },
      other,
    );
    expect(verifyReport(forged).ok).toBe(true);
    expect(failed(verifyReport(forged, reportPublicKey(SEED)))).toEqual(["issuer"]);
  });

  it("catches an event edited before signing", () => {
    const { signature: _, ...unsigned } = makeReport();
    const events = unsigned.events.map((e) => (e.seq === 2 ? { ...e, kind: "spam" } : e));
    const r = signReport({ ...unsigned, events }, SEED);
    expect(failed(verifyReport(r))).toEqual(["event hashes"]);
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
    const r = signReport({ ...unsigned, events: relinked, inclusion: null }, SEED);
    expect(failed(verifyReport(r))).toEqual(["event links"]);
  });

  it("catches a Merkle proof that does not reach the root", () => {
    const { signature: _, ...unsigned } = makeReport();
    const inclusion = {
      ...(unsigned.inclusion as NonNullable<StandingReport["inclusion"]>),
      root: "22".repeat(32),
    };
    expect(failed(verifyReport(signReport({ ...unsigned, inclusion }, SEED)))).toEqual([
      "merkle proof",
    ]);
    const outside = { ...inclusion, root: unsigned.inclusion?.root ?? "", toSeq: 2 };
    expect(failed(verifyReport(signReport({ ...unsigned, inclusion: outside }, SEED)))).toEqual([
      "merkle proof",
    ]);
  });

  it("catches a payment entry for another transaction", () => {
    const { signature: _, ...unsigned } = makeReport();
    const r = signReport(
      { ...unsigned, payment: { ...unsigned.payment, txHash: "99".repeat(32) } },
      SEED,
    );
    expect(failed(verifyReport(r))).toEqual(["payment entry"]);
  });

  it("rejects things that are not reports", () => {
    expect(verifyReport(null).ok).toBe(false);
    expect(verifyReport({ type: "other" }).checks[0]?.name).toBe("format");
    const r = makeReport();
    expect(failed(verifyReport({ ...r, signature: "zz" }))).toEqual(["signature"]);
  });

  it("compares the anchor with what the chain carries", async () => {
    const r = makeReport();
    const inc = r.inclusion as NonNullable<StandingReport["inclusion"]>;
    const good = encodeAnchor({ root: inc.root, fromSeq: 1, toSeq: 3, headHash: inc.headHash });
    expect(await checkReportAnchor(r, async () => good)).toMatchObject({ ok: true });
    const bad = encodeAnchor({
      root: "33".repeat(32),
      fromSeq: 1,
      toSeq: 3,
      headHash: inc.headHash,
    });
    expect(await checkReportAnchor(r, async () => bad)).toMatchObject({
      ok: false,
      detail: /root/,
    });
    expect(await checkReportAnchor(r, async () => null)).toMatchObject({ ok: false });
    expect(await checkReportAnchor({ ...r, inclusion: null }, async () => null)).toMatchObject({
      ok: true,
    });
  });
});
