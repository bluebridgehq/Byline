import {
  eventHash,
  REPORT_TYPE,
  reportPublicKey,
  type SignedStandingReport,
  signReport,
} from "@byline/core";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequired, SchemeNetworkClient } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { buyStanding, parseCaps, X402_NETWORK } from "../src/x402.ts";

const BYLINE = "https://byline.test";
const BADGE = "JyP9VxpeoFM1HvSeQCfY9";
const PAY_TO = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
const SPONSOR = "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK";
const SEED = "05".repeat(32);
const TX = "ab".repeat(32);
const OPERATOR = "4n3gia6rMtmPnmrBCx5aTzqEP8UZSKRmdS2C3xAimN9pNPxxuS";

const required: PaymentRequired = {
  x402Version: 2,
  resource: {
    url: `${BYLINE}/api/x402/standing/${BADGE}`,
    description: "",
    mimeType: "application/json",
  },
  accepts: [
    {
      scheme: "exact",
      network: X402_NETWORK,
      asset: "EUDemo",
      amount: "100000",
      payTo: PAY_TO,
      maxTimeoutSeconds: 120,
      extra: { feePayer: SPONSOR },
    },
  ],
};

function report(over: Partial<SignedStandingReport> = {}): SignedStandingReport {
  const partial = {
    seq: 9,
    at: "2026-12-06T00:00:00.000Z",
    kind: "x402_paid",
    repo: "",
    pr: 0,
    headSha: "",
    body: { about: BADGE, txHash: TX },
    prevHash: "0".repeat(64),
  };
  return signReport(
    {
      type: REPORT_TYPE,
      issuer: { url: BYLINE, publicKey: reportPublicKey(SEED) },
      issuedAt: "2026-12-06T00:00:00.000Z",
      network: X402_NETWORK,
      agent: { badge: BADGE },
      record: {
        prs: 2,
        repos: 1,
        verified: 2,
        merged: 1,
        spam: 0,
        depositsPaid: 1,
        refunded: 1,
        forfeited: 0,
        bounties: 1,
      },
      ownerProof: { status: "none" },
      events: [],
      inclusion: null,
      log: { length: 9, intact: true },
      payment: {
        txHash: TX,
        payer: SPONSOR,
        payTo: PAY_TO,
        amount: "100000",
        asset: "EUDemo",
        logEvent: { ...partial, hash: eventHash(partial) },
      },
      ...over,
    },
    SEED,
  );
}

/** A Byline that charges 0.1 EUDemo, plus a scheme that records whether it was asked to sign. */
function fake(
  opts: { body?: SignedStandingReport; refuse?: boolean; status?: number; noKey?: boolean } = {},
) {
  const seen = { signed: 0, paidHeaders: [] as string[] };
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/x402/key")) {
      if (opts.noKey) return Response.json({ error: "off" }, { status: 503 });
      return Response.json({ publicKey: reportPublicKey(SEED), anchorAccount: OPERATOR });
    }
    if (opts.status) return new Response("{}", { status: opts.status });
    const header = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
    if (!header) {
      return new Response(JSON.stringify(required), {
        status: 402,
        headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required) },
      });
    }
    seen.paidHeaders.push(header);
    if (opts.refuse)
      return Response.json({ error: "payment refused: amount_mismatch" }, { status: 402 });
    return new Response(JSON.stringify(opts.body ?? report()), {
      status: 200,
      headers: {
        "PAYMENT-RESPONSE": encodePaymentResponseHeader({
          success: true,
          transaction: TX,
          network: X402_NETWORK,
        }),
      },
    });
  }) as typeof globalThis.fetch;
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload(x402Version) {
      seen.signed++;
      return { x402Version, payload: { signedTransaction: { signed: true } } };
    },
  };
  return { deps: { fetch, scheme, decimalsOf: async () => 6 }, seen };
}

describe("parseCaps", () => {
  it("reads one or more caps", () => {
    expect(parseCaps("0.5 EUDemo, 1 ccd")).toEqual({ EUDemo: 0.5, CCD: 1 });
    expect(parseCaps(undefined)).toEqual({});
    expect(() => parseCaps("lots")).toThrow(/not a cap/);
  });
});

describe("buyStanding", () => {
  it("pays within the cap and returns a checked report", async () => {
    const { deps, seen } = fake();
    const out = await buyStanding(BYLINE, BADGE, { EUDemo: 0.1 }, deps);
    expect(seen.signed).toBe(1);
    const sent = decodePaymentSignatureHeader(seen.paidHeaders[0] ?? "");
    expect(sent.accepted).toMatchObject({ payTo: PAY_TO, amount: "100000", asset: "EUDemo" });
    expect(out.paid).toEqual({ amount: "0.1 EUDemo", asset: "EUDemo", payTo: PAY_TO, txHash: TX });
    expect(out.verification.ok).toBe(true);
    expect(out.report.record.bounties).toBe(1);
  });

  it("signs nothing when the price is over the cap", async () => {
    const { deps, seen } = fake();
    await expect(buyStanding(BYLINE, BADGE, { EUDemo: 0.05 }, deps)).rejects.toThrow(
      /asks 0.1 EUDemo, over the owner's cap of 0.05 EUDemo/,
    );
    await expect(buyStanding(BYLINE, BADGE, { CCD: 100 }, deps)).rejects.toThrow(/cap of 0 EUDemo/);
    expect(seen.signed).toBe(0);
    expect(seen.paidHeaders).toEqual([]);
  });

  it("flags a report that was tampered with or is for something else", async () => {
    const edited = report();
    edited.record.spam = 0;
    edited.record.merged = 50;
    const a = await buyStanding(BYLINE, BADGE, { EUDemo: 1 }, fake({ body: edited }).deps);
    expect(a.verification.ok).toBe(false);
    expect(a.verification.checks.find((c) => c.name === "signature")?.ok).toBe(false);

    const other = report({ agent: { badge: "JyP9X5PpNatg3zfjCcn3S" } });
    const b = await buyStanding(BYLINE, BADGE, { EUDemo: 1 }, fake({ body: other }).deps);
    expect(b.verification.checks.find((c) => c.name === "what was bought")?.ok).toBe(false);
  });

  it("does not trust a report when Byline publishes no key", async () => {
    const r = await buyStanding(BYLINE, BADGE, { EUDemo: 1 }, fake({ noKey: true }).deps);
    expect(r.verification.ok).toBe(false);
    expect(r.verification.checks.find((c) => c.name === "issuer")?.ok).toBe(false);
  });

  it("checks the anchors on chain against Byline's operator account", async () => {
    const inclusion = {
      seq: 9,
      anchorTx: "cd".repeat(32),
      root: "11".repeat(32),
      fromSeq: 9,
      toSeq: 9,
      headHash: "11".repeat(32),
      proof: [],
    };
    const body = report({ inclusion, inclusions: [inclusion] });
    const senders: string[] = [];
    const deps = {
      ...fake({ body }).deps,
      readAnchor: async (tx: string) => {
        senders.push(tx);
        return { data: new Uint8Array(1), sender: "someone" };
      },
    };
    const r = await buyStanding(BYLINE, BADGE, { EUDemo: 1 }, deps);
    expect(senders).toEqual(["cd".repeat(32)]);
    expect(r.verification.checks.find((c) => c.name === "anchors on chain")?.ok).toBe(false);
    expect(r.verification.ok).toBe(false);
  });

  it("explains a refused payment, an unknown agent and a bad badge", async () => {
    await expect(
      buyStanding(BYLINE, BADGE, { EUDemo: 1 }, fake({ refuse: true }).deps),
    ).rejects.toThrow(/amount_mismatch/);
    await expect(
      buyStanding(BYLINE, BADGE, { EUDemo: 1 }, fake({ status: 404 }).deps),
    ).rejects.toThrow(/no record/);
    await expect(buyStanding(BYLINE, "nope!", { EUDemo: 1 }, fake().deps)).rejects.toThrow(/badge/);
  });
});
