import type { IncomingMessage, ServerResponse } from "node:http";
import { createGrpcClient, loadWalletFile } from "@byline/chain";
import { reportPublicKey } from "@byline/core";
import { buildAccountSigner, TokenId } from "@concordium/web-sdk";
import {
  CONCORDIUM_TESTNET_CAIP2,
  getConcordiumGrpcUrl,
  parseGrpcUrl,
  toConcordiumFacilitatorSigner,
} from "@x402/concordium";
import { ExactConcordiumScheme as FacilitatorScheme } from "@x402/concordium/exact/facilitator";
import { ExactConcordiumScheme as ServerScheme } from "@x402/concordium/exact/server";
import { x402Facilitator } from "@x402/core/facilitator";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
} from "@x402/core/types";
import { type ReportIssuer, sellReport } from "./paid-report.ts";
import { agentStanding } from "./standing.ts";
import type { Store } from "./store.ts";

// Byline's standing, sold over x402. An agent that asks without paying gets HTTP 402 with the
// price; it pays with a Concordium transfer that Byline's own facilitator sponsors (so the payer
// needs no CCD for the fee), and gets back a signed standing report.

const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;
const ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

/** "0.1 EUDemo" or "1 CCD": the amount in whole units and the asset. */
export type Price = { amount: string; asset: string };

export function parsePrice(raw: string): Price {
  const m = /^\s*(\d+(?:\.\d+)?)\s+([A-Za-z0-9.%-]{1,128})\s*$/.exec(raw);
  if (!m?.[1] || !m[2]) throw new Error(`X402_PRICE "${raw}" is not like "0.1 EUDemo" or "1 CCD"`);
  return { amount: m[1], asset: m[2].toUpperCase() === "CCD" ? "CCD" : m[2] };
}

/** "0.1" with 6 decimals is "100000". */
export function toAtomic(amount: string, decimals: number): string {
  const [whole = "0", frac = ""] = amount.split(".");
  if (frac.length > decimals) throw new Error(`${amount} has more than ${decimals} decimals`);
  const atomic = BigInt(whole + frac.padEnd(decimals, "0"));
  if (atomic <= 0n) throw new Error("the price must be above zero");
  return atomic.toString();
}

export type GateConfig = {
  network: Network;
  payTo: string;
  /** Atomic units. */
  amount: string;
  asset: string;
};

export type Settled = {
  txHash: string;
  payer: string;
  requirements: PaymentRequirements;
  settle: SettleResponse;
};

export type Gate = {
  paymentRequired(resourceUrl: string, error?: string): Promise<PaymentRequired>;
  /** Verifies and settles one payment. Throws PaymentRefused when it does not pay what is asked. */
  settle(header: string): Promise<Settled>;
};

export class PaymentRefused extends Error {}

/**
 * A failure from reading the chain before anything was submitted, such as a balance lookup that
 * timed out. Nothing moved, so the same payment can be tried again.
 */
function lookupFailed(s: SettleResponse): boolean {
  return (
    !s.success &&
    !s.transaction &&
    /lookup_failed|signature_verification_failed/.test(s.errorReason ?? "")
  );
}

/** The x402 resource server side, over any facilitator: Byline's own in production, a fake in tests. */
export function createGate(
  cfg: GateConfig,
  facilitator: FacilitatorClient,
  opts: { retryDelayMs?: number } = {},
): Gate {
  const retryDelayMs = opts.retryDelayMs ?? 1000;
  const server = new x402ResourceServer(facilitator).register(cfg.network, new ServerScheme());
  let ready: Promise<PaymentRequirements[]> | undefined;
  const requirements = () => {
    ready ??= server.initialize().then(() =>
      server.buildPaymentRequirements({
        scheme: "exact",
        network: cfg.network,
        payTo: cfg.payTo,
        price: { amount: cfg.amount, asset: cfg.asset },
        maxTimeoutSeconds: 120,
      }),
    );
    ready.catch(() => {
      ready = undefined;
    });
    return ready;
  };

  return {
    async paymentRequired(resourceUrl, error) {
      return server.createPaymentRequiredResponse(
        await requirements(),
        {
          url: resourceUrl,
          description: "Signed Byline standing report for one agent",
          mimeType: "application/json",
        },
        error,
      );
    },
    async settle(header) {
      let payload: PaymentPayload;
      try {
        payload = decodePaymentSignatureHeader(header);
      } catch {
        throw new PaymentRefused("the PAYMENT-SIGNATURE header is not a valid x402 payload");
      }
      const match = server.findMatchingRequirements(await requirements(), payload);
      if (!match) throw new PaymentRefused("the payment does not match what this resource asks");
      // The facilitator verifies inside settle: a separate verify first reads the chain twice.
      let settle = await server.settlePayment(payload, match);
      if (lookupFailed(settle)) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
        settle = await server.settlePayment(payload, match);
      }
      if (!settle.success || !settle.transaction) {
        const why = `${settle.errorReason ?? "unknown"}${settle.errorMessage ? ` (${settle.errorMessage})` : ""}`;
        throw new PaymentRefused(
          settle.transaction
            ? `settlement failed after submitting ${settle.transaction}: ${why}`
            : `payment refused: ${why}`,
        );
      }
      return { txHash: settle.transaction, payer: settle.payer ?? "", requirements: match, settle };
    },
  };
}

/** Byline's own facilitator: verifies the payer's half signed transfer, sponsors it and submits it. */
export function localFacilitator(network: Network, sponsorExport: string): FacilitatorClient {
  const wallet = loadWalletFile(sponsorExport);
  const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(network));
  const signer = toConcordiumFacilitatorSigner(
    wallet.address,
    buildAccountSigner(wallet.exportData),
    { host, port, useTls: true, network },
  );
  const facilitator = new x402Facilitator().register(network, new FacilitatorScheme({ signer }));
  return {
    verify: (p, r) => facilitator.verify(p, r),
    settle: (p, r) => facilitator.settle(p, r),
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
}

export type X402Setup = {
  gate: Gate;
  issuer: ReportIssuer;
  price: string;
  payTo: string;
  /** The operator account that sends Byline's anchors, so buyers can tell them from look alikes. */
  anchorAccount?: string;
};

/**
 * From the environment: REPORT_SIGNING_KEY (32 byte hex Ed25519 seed) turns it on. X402_PRICE
 * (default "0.1 EUDemo"), X402_PAY_TO (default: the bounty account), and the fee sponsor is
 * SPONSOR_WALLET_EXPORT or else the operator. The x402 rules forbid the sponsor being paid.
 */
export async function x402FromEnv(
  env: NodeJS.ProcessEnv = process.env,
  decimalsOf: (asset: string) => Promise<number> = tokenDecimals,
): Promise<X402Setup | { disabled: string }> {
  const seedHex = env.REPORT_SIGNING_KEY;
  if (!seedHex) return { disabled: "REPORT_SIGNING_KEY is not set" };
  const sponsorExport = env.SPONSOR_WALLET_EXPORT ?? env.OPERATOR_WALLET_EXPORT;
  if (!sponsorExport) return { disabled: "no SPONSOR_WALLET_EXPORT or OPERATOR_WALLET_EXPORT" };
  const payTo =
    env.X402_PAY_TO ??
    (env.BOUNTY_WALLET_EXPORT ? loadWalletFile(env.BOUNTY_WALLET_EXPORT).address : undefined);
  if (!payTo || !ACCOUNT.test(payTo)) {
    return { disabled: "set X402_PAY_TO (or BOUNTY_WALLET_EXPORT) to the account that gets paid" };
  }
  const sponsor = loadWalletFile(sponsorExport).address;
  if (sponsor === payTo) {
    return {
      disabled: "the fee sponsor cannot also be the payee; set X402_PAY_TO to another account",
    };
  }
  const network = CONCORDIUM_TESTNET_CAIP2 as Network;
  const priceText = env.X402_PRICE ?? "0.1 EUDemo";
  const price = parsePrice(priceText);
  const amount = toAtomic(price.amount, await decimalsOf(price.asset));
  const gate = createGate(
    { network, payTo, amount, asset: price.asset },
    localFacilitator(network, sponsorExport),
  );
  const url = (env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");
  return {
    gate,
    issuer: { url, network, seedHex, publicKey: reportPublicKey(seedHex) },
    price: priceText,
    payTo,
    ...(env.OPERATOR_WALLET_EXPORT
      ? { anchorAccount: loadWalletFile(env.OPERATOR_WALLET_EXPORT).address }
      : {}),
  };
}

async function tokenDecimals(asset: string): Promise<number> {
  if (asset === "CCD") return 6;
  const info = await createGrpcClient().getTokenInfo(TokenId.fromString(asset));
  return info.state.decimals;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
};

/**
 * Counts paid attempts per client address over a sliding window. Each attempt makes the
 * facilitator read the chain, so one address cannot keep it busy.
 */
export class AttemptLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max = 6,
    private readonly windowMs = 60_000,
    private readonly now = Date.now,
  ) {}

  /** 0 when this attempt may go ahead, which counts it; otherwise the seconds to wait. */
  take(key: string): number {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil(((recent[0] ?? t) + this.windowMs - t) / 1000));
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits)
        if (v.every((x) => t - x >= this.windowMs)) this.hits.delete(k);
    }
    return 0;
  }
}

/**
 * The caller's address. Behind Railway's proxy that is X-Real-IP, or the last X-Forwarded-For
 * entry, which the proxy adds itself; earlier entries come from the client and prove nothing.
 */
export function clientIp(req: IncomingMessage): string {
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  const fwd = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(fwd) ? fwd.join(",") : (fwd ?? ""))
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return hops.at(-1) ?? req.socket?.remoteAddress ?? "unknown";
}

function send(res: ServerResponse, status: number, body: unknown, headers = {}): true {
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS,
      ...headers,
    })
    .end(JSON.stringify(body, null, 2));
  return true;
}

/**
 * GET /api/x402/key               the public key that signs standing reports
 * GET /api/x402/standing/<badge>  402 with the price, or the signed report once paid
 */
export function x402Handler(
  getStore: () => Store,
  getSetup: () => Promise<X402Setup | null>,
  limiter = new AttemptLimiter(),
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (!path.startsWith("/api/x402/")) return false;
    if (req.method === "OPTIONS") {
      res
        .writeHead(204, {
          ...CORS,
          "access-control-allow-methods": "GET",
          "access-control-allow-headers": "PAYMENT-SIGNATURE",
        })
        .end();
      return true;
    }
    if (req.method !== "GET") return false;

    const setup = await getSetup();
    if (!setup) return send(res, 503, { error: "x402 is not configured on this Byline" });

    if (path === "/api/x402/key") {
      return send(res, 200, {
        algorithm: "ed25519",
        publicKey: setup.issuer.publicKey,
        signs: "byline.standing-report/v1",
        price: setup.price,
        payTo: setup.payTo,
        network: setup.issuer.network,
        ...(setup.anchorAccount ? { anchorAccount: setup.anchorAccount } : {}),
      });
    }

    const m = /^\/api\/x402\/standing\/([^/]+)\/?$/.exec(path);
    if (!m) return false;
    const badge = decodeURIComponent(m[1] ?? "");
    if (!BADGE.test(badge)) return send(res, 400, { error: "not a badge address" });
    // Nobody pays for nothing: an agent Byline has never seen is a free 404.
    if (!agentStanding(getStore(), badge)) {
      return send(res, 404, { error: "Byline has no record of this agent" });
    }

    const resourceUrl = `${setup.issuer.url}/api/x402/standing/${badge}`;
    const ask = async (error?: string) => {
      const required = await setup.gate.paymentRequired(resourceUrl, error);
      return send(res, 402, required, {
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required),
      });
    };
    const header = req.headers["payment-signature"];
    if (typeof header !== "string" || !header) return ask();
    const wait = limiter.take(clientIp(req));
    if (wait) {
      return send(
        res,
        429,
        { error: `too many paid attempts from this address, try again in ${wait}s` },
        { "retry-after": String(wait) },
      );
    }

    let paid: Settled;
    try {
      paid = await setup.gate.settle(header);
    } catch (err) {
      if (err instanceof PaymentRefused) return ask(err.message);
      throw err;
    }
    const { payTo, amount, asset } = paid.requirements;
    const paidHeader = { "PAYMENT-RESPONSE": encodePaymentResponseHeader(paid.settle) };
    let report: ReturnType<typeof sellReport>;
    try {
      report = sellReport(
        getStore(),
        badge,
        { txHash: paid.txHash, payer: paid.payer, payTo, amount, asset },
        setup.issuer,
      );
    } catch (err) {
      console.error("x402: paid but the report failed", paid.txHash, err);
      report = null;
    }
    // The money has moved, so say so: the buyer keeps the transaction as proof of payment.
    if (!report) {
      return send(
        res,
        500,
        {
          error: "the payment went through but the report could not be built",
          paidTx: paid.txHash,
        },
        paidHeader,
      );
    }
    return send(res, 200, report, paidHeader);
  };
}
