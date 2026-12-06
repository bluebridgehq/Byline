// Buying an agent's standing from Byline over x402. The owner's wallet pays, never more than the
// cap the owner set for that asset, and the report is checked before it is handed back.
import { createGrpcClient, type LoadedWallet } from "@byline/chain";
import {
  type AnchorRead,
  checkReportAnchors,
  type ReportVerification,
  type SignedStandingReport,
  verifyReport,
} from "@byline/core";
import { AccountAddress, buildAccountSigner, TokenId } from "@concordium/web-sdk";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import { x402Client } from "@x402/core/client";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import type { Network, PaymentRequired, SchemeNetworkClient } from "@x402/core/types";

export const X402_NETWORK = CONCORDIUM_TESTNET_CAIP2 as Network;
const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;

export class PaymentRefusedByCap extends Error {}

/** Largest payment per call, in whole units, by asset ("CCD", "EUDemo", ...). */
export type PayCaps = Record<string, number>;

/** `--max-pay "0.5 EUDemo"` (repeatable as "0.5 EUDemo, 1 CCD"). */
export function parseCaps(raw: string | undefined): PayCaps {
  const caps: PayCaps = {};
  for (const part of (raw ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^(\d+(?:\.\d+)?)\s+([A-Za-z0-9.%-]{1,128})$/.exec(part);
    if (!m?.[1] || !m[2]) throw new Error(`"${part}" is not a cap like "0.5 EUDemo" or "1 CCD"`);
    caps[m[2].toUpperCase() === "CCD" ? "CCD" : m[2]] = Number(m[1]);
  }
  return caps;
}

/** Decimals of CCD, or of a PLT as the chain reports them. */
export async function chainDecimals(asset: string): Promise<number> {
  if (asset === "CCD") return 6;
  const info = await createGrpcClient().getTokenInfo(TokenId.fromString(asset));
  return info.state.decimals;
}

export type BuyDeps = {
  fetch: typeof globalThis.fetch;
  /** Decimals of an asset, read from chain for a PLT. */
  decimalsOf: (asset: string) => Promise<number>;
  /** The x402 scheme that builds and signs the payer's half of the transfer. */
  scheme: SchemeNetworkClient;
  /** Reads an anchor transaction from chain; when given, every anchor in the report is checked. */
  readAnchor?: (txHash: string) => Promise<AnchorRead>;
};

/** What Byline publishes at /api/x402/key: the key that signs reports and who sends its anchors. */
export type IssuerKeys = { publicKey?: string; anchorAccount?: string };

export async function fetchIssuerKeys(
  bylineUrl: string,
  fetchFn: typeof globalThis.fetch = fetch,
): Promise<IssuerKeys> {
  const res = await fetchFn(`${bylineUrl.replace(/\/$/, "")}/api/x402/key`);
  if (!res.ok) return {};
  const body = (await res.json()) as IssuerKeys;
  return { publicKey: body.publicKey, anchorAccount: body.anchorAccount };
}

export type Bought = {
  report: SignedStandingReport;
  verification: ReportVerification;
  paid: { amount: string; asset: string; payTo: string; txHash: string };
};

/** The real scheme: a V1 sponsored transfer signed by the wallet, sponsored by Byline. */
export function walletScheme(wallet: LoadedWallet): SchemeNetworkClient {
  return new ExactConcordiumScheme({
    accountAddress: AccountAddress.fromBase58(wallet.address),
    signer: buildAccountSigner(wallet.exportData),
  });
}

function atomicCap(whole: number, decimals: number): bigint {
  const [w = "0", f = ""] = whole.toFixed(decimals).split(".");
  return BigInt(w + f);
}

const human = (atomic: string, decimals: number) => {
  const s = atomic.padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return `${s.slice(0, -decimals) || "0"}${frac ? `.${frac}` : ""}`;
};

export async function buyStanding(
  bylineUrl: string,
  badge: string,
  caps: PayCaps,
  deps: BuyDeps,
): Promise<Bought> {
  if (!BADGE.test(badge)) throw new PaymentRefusedByCap(`"${badge}" is not a badge address`);
  const base = bylineUrl.replace(/\/$/, "");
  const url = `${base}/api/x402/standing/${badge}`;

  const first = await deps.fetch(url);
  if (first.status === 404)
    throw new Error("Byline has no record of this agent, so nothing to buy");
  if (first.status !== 402) throw new Error(`expected 402 from ${url}, got ${first.status}`);
  const header = first.headers.get("PAYMENT-REQUIRED");
  const required: PaymentRequired = header
    ? decodePaymentRequiredHeader(header)
    : ((await first.json()) as PaymentRequired);

  const offer = required.accepts.find((r) => r.scheme === "exact" && r.network === X402_NETWORK);
  if (!offer) throw new Error("Byline offers no Concordium testnet payment for this resource");

  const decimals = await deps.decimalsOf(offer.asset);
  const cap = caps[offer.asset];
  const price = `${human(offer.amount, decimals)} ${offer.asset}`;
  if (cap === undefined || BigInt(offer.amount) > atomicCap(cap, decimals)) {
    throw new PaymentRefusedByCap(
      `Byline asks ${price}, over the owner's cap of ${cap ?? 0} ${offer.asset}. Nothing was signed.`,
    );
  }

  // The x402 client enforces the same cap again before the scheme signs anything.
  const client = new x402Client()
    .setSpendControls({
      maxAmountPerPayment: false,
      allowedAssets: [
        {
          network: X402_NETWORK,
          asset: offer.asset,
          maxAmountPerPayment: atomicCap(cap, decimals).toString(),
        },
      ],
    })
    .register(X402_NETWORK, deps.scheme);
  const payload = await client.createPaymentPayload({ ...required, accepts: [offer] });

  const paidRes = await deps.fetch(url, {
    headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) },
  });
  if (paidRes.status !== 200) {
    const why = (await paidRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(`payment not accepted (${paidRes.status}): ${why.error ?? "no reason given"}`);
  }
  const settled = paidRes.headers.get("PAYMENT-RESPONSE");
  const txHash = settled ? decodePaymentResponseHeader(settled).transaction : "";
  const report = (await paidRes.json()) as SignedStandingReport;

  const keys = await fetchIssuerKeys(base, deps.fetch);
  const verification = verifyReport(report, keys.publicKey);
  if (deps.readAnchor) {
    const check = await checkReportAnchors(report, keys.anchorAccount, deps.readAnchor);
    verification.checks.push(check);
    verification.ok = verification.ok && check.ok;
  }
  const matches =
    report.agent?.badge === badge &&
    report.payment?.payTo === offer.payTo &&
    report.payment?.amount === offer.amount &&
    (!txHash || report.payment?.txHash === txHash);
  verification.checks.push({
    name: "what was bought",
    ok: matches,
    detail: matches
      ? `report for ${badge}, paid ${price}`
      : "the report does not match the purchase",
  });
  verification.ok = verification.ok && matches;
  return {
    report,
    verification,
    paid: {
      amount: price,
      asset: offer.asset,
      payTo: offer.payTo,
      txHash: txHash || report.payment?.txHash,
    },
  };
}
