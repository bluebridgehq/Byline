import type { IncomingMessage, ServerResponse } from "node:http";
import { MockAnchorer } from "@byline/chain";
import { reportPublicKey, verifyReport } from "@byline/core";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { anchorPending } from "../src/anchoring.ts";
import { buildReport, sellReport } from "../src/paid-report.ts";
import { Store } from "../src/store.ts";
import {
  AttemptLimiter,
  clientIp,
  createGate,
  parsePrice,
  toAtomic,
  type X402Setup,
  x402FromEnv,
  x402Handler,
} from "../src/x402.ts";

const BADGE = "JyP9UUMcDCwgk4fy8a9dH";
const NETWORK = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const SPONSOR = "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK";
const PAY_TO = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
const PAYER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const SEED = "11".repeat(32);
const TX = "cd".repeat(32);

const agent = {
  pubKeyHex: "18".repeat(32),
  ownerAccount: "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t",
  badge: BADGE,
  tokenId: "1646",
  githubLogin: "byline-agent",
  checks: {},
};

function seed(store: Store) {
  store.appendEvent({
    kind: "verdict",
    repo: "bluebridgehq/byline-demo",
    pr: 2,
    headSha: "sha2",
    body: { verdict: { kind: "verified", agent }, outcome: "verified", deposit: "held" },
  });
  store.appendEvent({
    kind: "merged",
    repo: "bluebridgehq/byline-demo",
    pr: 2,
    headSha: "sha2",
    body: { badge: BADGE },
  });
  store.appendEvent({
    kind: "released",
    repo: "bluebridgehq/byline-demo",
    pr: 2,
    headSha: "sha2",
    body: { badge: BADGE, txHash: "aa".repeat(32), amountMicroCcd: "1000000" },
  });
}

/**
 * Stands in for Byline's facilitator: approves a payload whose signedTransaction says ok. Like the
 * real one, settle verifies first; `flaky.lookups` balance lookups fail before one succeeds.
 */
function fakeFacilitator(calls: string[], flaky = { lookups: 0 }): FacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [
          { x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: SPONSOR } },
        ],
        extensions: [],
        signers: { "ccd:*": [SPONSOR] },
      };
    },
    async verify(p) {
      calls.push("verify");
      const ok = (p.payload.signedTransaction as { ok?: boolean }).ok === true;
      return ok
        ? { isValid: true, payer: PAYER }
        : { isValid: false, invalidReason: "invalid_sender_signature", payer: PAYER };
    },
    async settle(p) {
      calls.push("settle");
      const fail = (errorReason: string) =>
        ({ success: false, errorReason, transaction: "", network: NETWORK, payer: PAYER }) as const;
      if (flaky.lookups > 0) {
        flaky.lookups--;
        return fail("preflight_token_balance_lookup_failed");
      }
      if ((p.payload.signedTransaction as { ok?: boolean }).ok !== true) {
        return fail("invalid_sender_signature");
      }
      return { success: true, transaction: TX, network: NETWORK, payer: PAYER };
    },
  };
}

const issuer = {
  url: "https://byline.test",
  network: NETWORK,
  seedHex: SEED,
  publicKey: reportPublicKey(SEED),
};

const OPERATOR = "4n3gia6rMtmPnmrBCx5aTzqEP8UZSKRmdS2C3xAimN9pNPxxuS";

function setup(calls: string[], flaky = { lookups: 0 }): X402Setup {
  return {
    gate: createGate(
      { network: NETWORK, payTo: PAY_TO, amount: "100000", asset: "EUDemo" },
      fakeFacilitator(calls, flaky),
      { retryDelayMs: 0 },
    ),
    issuer,
    price: "0.1 EUDemo",
    payTo: PAY_TO,
    anchorAccount: OPERATOR,
  };
}

async function call(
  store: Store,
  s: X402Setup | null,
  url: string,
  headers: Record<string, string> = {},
  limiter?: AttemptLimiter,
) {
  const out: { status?: number; headers?: Record<string, string>; body?: string } = {};
  const res = {
    writeHead(status: number, h: Record<string, string>) {
      out.status = status;
      out.headers = h;
      return this;
    },
    end(body?: string) {
      out.body = body;
      return this;
    },
  } as unknown as ServerResponse;
  const handled = await x402Handler(
    () => store,
    async () => s,
    limiter,
  )({ method: "GET", url, headers } as unknown as IncomingMessage, res);
  return { handled, ...out, json: out.body ? JSON.parse(out.body) : undefined };
}

function pay(required: PaymentRequired, ok = true, accepted?: PaymentRequirements) {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: accepted ?? (required.accepts[0] as PaymentRequirements),
    payload: { signedTransaction: { ok } },
  });
}

describe("price parsing", () => {
  it("reads whole units and converts to atomic", () => {
    expect(parsePrice("0.1 EUDemo")).toEqual({ amount: "0.1", asset: "EUDemo" });
    expect(parsePrice("1 ccd")).toEqual({ amount: "1", asset: "CCD" });
    expect(toAtomic("0.1", 6)).toBe("100000");
    expect(toAtomic("1", 6)).toBe("1000000");
    expect(() => toAtomic("0.0000001", 6)).toThrow(/decimals/);
    expect(() => toAtomic("0", 6)).toThrow(/above zero/);
    expect(() => parsePrice("cheap")).toThrow(/X402_PRICE/);
  });
});

describe("x402FromEnv", () => {
  const wallet = (address: string) =>
    JSON.stringify({
      type: "concordium-browser-wallet-account",
      v: 0,
      environment: "testnet",
      value: {
        accountKeys: {
          keys: { 0: { keys: { 0: { signKey: "22".repeat(32), verifyKey: "33".repeat(32) } } } },
          threshold: 1,
        },
        credentials: { 0: "44".repeat(48) },
        address,
      },
    });

  it("stays off without a signing key", async () => {
    expect(await x402FromEnv({})).toEqual({ disabled: "REPORT_SIGNING_KEY is not set" });
  });

  it("refuses a payee that is also the fee sponsor", async () => {
    const out = await x402FromEnv(
      { REPORT_SIGNING_KEY: SEED, OPERATOR_WALLET_EXPORT: wallet(SPONSOR), X402_PAY_TO: SPONSOR },
      async () => 6,
    );
    expect(out).toMatchObject({
      disabled: expect.stringMatching(/sponsor cannot also be the payee/),
    });
  });

  it("pays the bounty account by default", async () => {
    const out = await x402FromEnv(
      {
        REPORT_SIGNING_KEY: SEED,
        OPERATOR_WALLET_EXPORT: wallet(SPONSOR),
        BOUNTY_WALLET_EXPORT: wallet(PAY_TO),
      },
      async () => 6,
    );
    expect(out).toMatchObject({ payTo: PAY_TO, price: "0.1 EUDemo" });
  });
});

describe("x402 standing endpoint", () => {
  let store: Store;
  let calls: string[];
  let s: X402Setup;
  beforeEach(() => {
    store = new Store();
    seed(store);
    calls = [];
    s = setup(calls);
  });

  it("answers 402 with the price when there is no payment", async () => {
    const r = await call(store, s, `/api/x402/standing/${BADGE}`);
    expect(r.status).toBe(402);
    const header = r.headers?.["PAYMENT-REQUIRED"] ?? "";
    const required = decodePaymentRequiredHeader(header);
    expect(required.x402Version).toBe(2);
    expect(required.resource.url).toBe(`https://byline.test/api/x402/standing/${BADGE}`);
    expect(required.accepts[0]).toMatchObject({
      scheme: "exact",
      network: NETWORK,
      asset: "EUDemo",
      amount: "100000",
      payTo: PAY_TO,
      extra: { feePayer: SPONSOR },
    });
    expect(r.json).toEqual(required);
    expect(calls).toEqual([]);
  });

  it("charges nothing for an agent it has never seen", async () => {
    const r = await call(store, s, "/api/x402/standing/JyP9X5PpNatg3zfjCcn3S");
    expect(r.status).toBe(404);
    expect(await call(store, s, "/api/x402/standing/not-a-badge!")).toMatchObject({ status: 400 });
  });

  it("returns a signed report once paid and logs the payment", async () => {
    const first = await call(store, s, `/api/x402/standing/${BADGE}`);
    const header = pay(first.json as PaymentRequired);
    const r = await call(store, s, `/api/x402/standing/${BADGE}`, { "payment-signature": header });
    expect(r.status).toBe(200);
    expect(r.headers?.["PAYMENT-RESPONSE"]).toBeTruthy();
    expect(calls).toEqual(["settle"]);
    expect(r.json).toMatchObject({
      type: "byline.standing-report/v1",
      agent: { badge: BADGE, tokenId: "1646", githubLogin: "byline-agent" },
      record: { prs: 1, merged: 1, depositsPaid: 1, refunded: 1, forfeited: 0, spam: 0 },
      ownerProof: { status: "none" },
      payment: { txHash: TX, payer: PAYER, payTo: PAY_TO, amount: "100000", asset: "EUDemo" },
    });
    const last = store.events().at(-1);
    expect(last).toMatchObject({ kind: "x402_paid", body: { about: BADGE, txHash: TX } });
    expect(store.verifyChain()).toBeNull();
    expect(verifyReport(r.json, issuer.publicKey).ok).toBe(true);
  });

  it("says the payment went through when the report fails after it", async () => {
    const first = await call(store, s, `/api/x402/standing/${BADGE}`);
    const header = pay(first.json as PaymentRequired);
    vi.spyOn(store, "appendEvent").mockImplementation(() => {
      throw new Error("disk full");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await call(store, s, `/api/x402/standing/${BADGE}`, { "payment-signature": header });
    expect(r.status).toBe(500);
    expect(r.json).toMatchObject({ paidTx: TX });
    expect(r.headers?.["PAYMENT-RESPONSE"]).toBeTruthy();
    vi.restoreAllMocks();
  });

  it("asks again when the payment does not verify", async () => {
    const first = await call(store, s, `/api/x402/standing/${BADGE}`);
    const r = await call(store, s, `/api/x402/standing/${BADGE}`, {
      "payment-signature": pay(first.json as PaymentRequired, false),
    });
    expect(r.status).toBe(402);
    expect(r.json.error).toMatch(/invalid_sender_signature/);
    expect(calls).toEqual(["settle"]);
    expect(store.events().some((e) => e.kind === "x402_paid")).toBe(false);
  });

  it("tries a failed chain lookup once more, and only once", async () => {
    const flaky = { lookups: 1 };
    const s1 = setup(calls, flaky);
    const first = await call(store, s1, `/api/x402/standing/${BADGE}`);
    const header = pay(first.json as PaymentRequired);
    const r = await call(store, s1, `/api/x402/standing/${BADGE}`, { "payment-signature": header });
    expect(r.status).toBe(200);
    expect(calls).toEqual(["settle", "settle"]);

    calls.length = 0;
    flaky.lookups = 2;
    const again = await call(store, s1, `/api/x402/standing/${BADGE}`, {
      "payment-signature": header,
    });
    expect(again.status).toBe(402);
    expect(again.json.error).toMatch(/lookup_failed/);
    expect(calls).toEqual(["settle", "settle"]);
  });

  it("limits paid attempts per address, by the address the proxy adds", async () => {
    let now = 0;
    const limiter = new AttemptLimiter(2, 60_000, () => now);
    const first = await call(store, s, `/api/x402/standing/${BADGE}`);
    const bad = pay(first.json as PaymentRequired, false);
    const from = (ip: string) => ({
      "payment-signature": bad,
      "x-forwarded-for": `1.1.1.1, ${ip}`,
    });
    const url = `/api/x402/standing/${BADGE}`;
    expect((await call(store, s, url, from("9.9.9.9"), limiter)).status).toBe(402);
    expect((await call(store, s, url, from("9.9.9.9"), limiter)).status).toBe(402);
    const third = await call(store, s, url, from("9.9.9.9"), limiter);
    expect(third.status).toBe(429);
    expect(third.headers?.["retry-after"]).toBe("60");
    expect((await call(store, s, url, from("8.8.8.8"), limiter)).status).toBe(402);
    expect((await call(store, s, url, {}, limiter)).status).toBe(402);
    now = 60_000;
    expect((await call(store, s, url, from("9.9.9.9"), limiter)).status).toBe(402);
    expect(calls.filter((c) => c === "settle")).toHaveLength(4);
    const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
    expect(clientIp(req({ "x-real-ip": "7.7.7.7", "x-forwarded-for": "6.6.6.6" }))).toBe("7.7.7.7");
  });

  it("refuses a payment for a different amount or payee", async () => {
    const first = (await call(store, s, `/api/x402/standing/${BADGE}`)).json as PaymentRequired;
    const accepted = first.accepts[0] as PaymentRequirements;
    for (const wrong of [
      { ...accepted, amount: "1" },
      { ...accepted, payTo: PAYER },
    ]) {
      const r = await call(store, s, `/api/x402/standing/${BADGE}`, {
        "payment-signature": pay(first, true, wrong),
      });
      expect(r.status).toBe(402);
      expect(r.json.error).toMatch(/does not match/);
    }
    expect(
      await call(store, s, `/api/x402/standing/${BADGE}`, { "payment-signature": "%%%" }),
    ).toMatchObject({ status: 402 });
    expect(calls).toEqual([]);
  });

  it("publishes the report key and says when x402 is off", async () => {
    const key = await call(store, s, "/api/x402/key");
    expect(key.json).toMatchObject({
      algorithm: "ed25519",
      publicKey: issuer.publicKey,
      payTo: PAY_TO,
      anchorAccount: OPERATOR,
    });
    expect((await call(store, null, "/api/x402/key")).status).toBe(503);
    expect((await call(store, s, "/api/agents/x")).handled).toBe(false);
  });
});

describe("report", () => {
  it("proves every anchored event against its batch", async () => {
    const store = new Store();
    seed(store);
    const anchorer = new MockAnchorer();
    await anchorPending(store, anchorer);
    const report = sellReport(
      store,
      BADGE,
      { txHash: TX, payer: PAYER, payTo: PAY_TO, amount: "100000", asset: "EUDemo" },
      issuer,
    );
    expect(report?.inclusion).toMatchObject({ seq: 3, fromSeq: 1, toSeq: 3 });
    const anchoredSeqs = report?.events.filter((e) => e.seq <= 3).map((e) => e.seq);
    expect(report?.inclusions?.map((i) => i.seq)).toEqual(anchoredSeqs);
    expect(anchoredSeqs?.length).toBeGreaterThan(1);
    const v = verifyReport(report, issuer.publicKey);
    expect(v.checks.find((c) => c.name === "merkle proofs")).toMatchObject({ ok: true });
    expect(v.ok).toBe(true);
  });

  it("keeps the anchored event even when it falls out of the recent window", async () => {
    const store = new Store();
    seed(store);
    await anchorPending(store, new MockAnchorer());
    for (let i = 0; i < 25; i++) {
      store.appendEvent({
        kind: "merged",
        repo: "a/b",
        pr: 10 + i,
        headSha: "x",
        body: { badge: BADGE },
      });
    }
    const logEvent = store.appendEvent({
      kind: "x402_paid",
      repo: "",
      pr: 0,
      headSha: "",
      body: { about: BADGE, txHash: TX },
    });
    const r = buildReport(store, BADGE, issuer, {
      txHash: TX,
      payer: PAYER,
      payTo: PAY_TO,
      amount: "1",
      asset: "EUDemo",
      logEvent,
    });
    expect(r?.events.length).toBe(21);
    expect(r?.events[0]?.seq).toBe(3);
  });
});
