import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { decodeAnchor, type ProofStep, verifyMerkleProof } from "./anchor.ts";

// The standing report Byline sells over x402. Byline signs it with an Ed25519 key whose public
// half it publishes, and every claim in it can be checked without trusting Byline: the log
// events carry their hashes, and one of them carries a Merkle proof against an anchor on chain.

export const REPORT_TYPE = "byline.standing-report/v1";
const SIGNING_DOMAIN = "Byline standing report v1\n";

/** One entry of the hash chained verdict log, exactly as Byline stores it. */
export type LogEvent = {
  seq: number;
  at: string;
  kind: string;
  repo: string;
  pr: number;
  headSha: string;
  body: Record<string, unknown>;
  prevHash: string;
  hash: string;
};

/** Hash of one event: binds its position, its content and the previous hash. */
export function eventHash(e: Omit<LogEvent, "hash">): string {
  const canonical = JSON.stringify([
    e.seq,
    e.at,
    e.kind,
    e.repo,
    e.pr,
    e.headSha,
    e.body,
    e.prevHash,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export type StandingReport = {
  type: typeof REPORT_TYPE;
  issuer: { url: string; publicKey: string };
  issuedAt: string;
  network: string;
  agent: {
    badge: string;
    tokenId?: string;
    pubKeyHex?: string;
    ownerAccount?: string;
    githubLogin?: string;
  };
  record: {
    prs: number;
    repos: number;
    verified: number;
    merged: number;
    spam: number;
    depositsPaid: number;
    refunded: number;
    forfeited: number;
    bounties: number;
  };
  ownerProof:
    | { status: "none" }
    | {
        status: "proved";
        account: string;
        proved: string[];
        issuer: string;
        requestTx: string;
        auditTx?: string;
        at: string;
      };
  /** The agent's most recent log events, oldest first. */
  events: LogEvent[];
  /** The agent's latest anchored event, proven against the RegisterData that carries its root. */
  inclusion: {
    seq: number;
    anchorTx: string;
    root: string;
    fromSeq: number;
    toSeq: number;
    headHash: string;
    proof: ProofStep[];
  } | null;
  log: { length: number; head?: string; intact: boolean };
  /** The x402 payment for this report, and the log entry Byline wrote for it. */
  payment: {
    txHash: string;
    payer: string;
    payTo: string;
    amount: string;
    asset: string;
    logEvent: LogEvent;
  };
};

export type SignedStandingReport = StandingReport & { signature: string };

/** JSON with object keys sorted at every level, so the signed bytes do not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

const signedBytes = (report: StandingReport) =>
  Buffer.from(SIGNING_DOMAIN + canonicalJson(report), "utf8");

// DER wrappers that turn a raw 32 byte Ed25519 seed or public key into a node KeyObject.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function hex32(hex: string, what: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${what} must be 32 bytes of hex`);
  return Buffer.from(hex, "hex");
}

const privateKey = (seedHex: string) =>
  createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, hex32(seedHex, "the report signing key")]),
    format: "der",
    type: "pkcs8",
  });

const publicKey = (pubHex: string) =>
  createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, hex32(pubHex, "the public key")]),
    format: "der",
    type: "spki",
  });

/** The public key, hex, for a 32 byte Ed25519 seed. */
export function reportPublicKey(seedHex: string): string {
  const der = createPublicKey(privateKey(seedHex)).export({ format: "der", type: "spki" });
  return der.subarray(SPKI_PREFIX.length).toString("hex");
}

export function signReport(report: StandingReport, seedHex: string): SignedStandingReport {
  if (report.issuer.publicKey !== reportPublicKey(seedHex)) {
    throw new Error("the report names a different issuer key than the one signing it");
  }
  const signature = sign(null, signedBytes(report), privateKey(seedHex)).toString("hex");
  return { ...report, signature };
}

export type ReportCheck = { name: string; ok: boolean; detail: string };

export type ReportVerification = { ok: boolean; checks: ReportCheck[] };

/**
 * Checks a saved report without any network access: the signature, every log event's hash, the
 * links between consecutive events, the payment's log entry and the Merkle proof. Pass the key
 * you expect (from Byline's /api/x402/key) to pin the issuer; otherwise the key inside is used.
 */
export function verifyReport(input: unknown, expectedKey?: string): ReportVerification {
  const checks: ReportCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const r = input as Partial<SignedStandingReport> | null;

  if (!r || r.type !== REPORT_TYPE || typeof r.signature !== "string" || !r.issuer) {
    add("format", false, `not a ${REPORT_TYPE} report`);
    return { ok: false, checks };
  }
  const { signature, ...unsigned } = r as SignedStandingReport;

  if (expectedKey && expectedKey.toLowerCase() !== r.issuer.publicKey.toLowerCase()) {
    add("issuer", false, `signed for key ${r.issuer.publicKey}, expected ${expectedKey}`);
  } else {
    add("issuer", true, expectedKey ? "matches the pinned key" : "key taken from the report");
  }

  let sigOk = false;
  try {
    sigOk = verify(
      null,
      signedBytes(unsigned),
      publicKey(r.issuer.publicKey),
      Buffer.from(signature, "hex"),
    );
  } catch {
    sigOk = false;
  }
  add("signature", sigOk, sigOk ? "Ed25519 signature is valid" : "signature does not match");

  const events = Array.isArray(r.events) ? r.events : [];
  const bad = events.filter((e) => eventHash(withoutHash(e)) !== e.hash).map((e) => e.seq);
  add(
    "event hashes",
    bad.length === 0,
    bad.length ? `events ${bad.join(", ")} do not hash to what they claim` : `${events.length} ok`,
  );

  const broken: number[] = [];
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1] as LogEvent;
    const cur = events[i] as LogEvent;
    if (cur.seq === prev.seq + 1 && cur.prevHash !== prev.hash) broken.push(cur.seq);
  }
  add(
    "event links",
    broken.length === 0,
    broken.length ? `events ${broken.join(", ")} do not follow the event before` : "ok",
  );

  const pay = r.payment;
  const paidOk =
    !!pay &&
    pay.logEvent.kind === "x402_paid" &&
    pay.logEvent.body.txHash === pay.txHash &&
    pay.logEvent.body.about === r.agent?.badge &&
    eventHash(withoutHash(pay.logEvent)) === pay.logEvent.hash;
  add(
    "payment entry",
    paidOk,
    paidOk
      ? `log entry ${pay?.logEvent.seq} records tx ${pay?.txHash}`
      : "payment log entry is wrong",
  );

  const inc = r.inclusion;
  if (!inc) {
    add("merkle proof", true, "no event of this agent is anchored yet");
  } else {
    const ev = events.find((e) => e.seq === inc.seq);
    const inRange = inc.fromSeq <= inc.seq && inc.seq <= inc.toSeq;
    const ok = !!ev && inRange && verifyMerkleProof(ev.hash, inc.proof, inc.root);
    add(
      "merkle proof",
      ok,
      ok
        ? `event ${inc.seq} is in the batch ${inc.fromSeq}..${inc.toSeq} anchored by ${inc.anchorTx}`
        : `event ${inc.seq} does not prove into root ${inc.root}`,
    );
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * Reads the anchor transaction back from Concordium and compares it with the report. `read`
 * returns the RegisterData bytes, or null when the transaction is not found.
 */
export async function checkReportAnchor(
  report: StandingReport,
  read: (txHash: string) => Promise<Uint8Array | null>,
): Promise<ReportCheck> {
  const inc = report.inclusion;
  if (!inc) return { name: "anchor on chain", ok: true, detail: "nothing to check" };
  const data = await read(inc.anchorTx);
  const onChain = data ? decodeAnchor(data) : null;
  if (!onChain) {
    return { name: "anchor on chain", ok: false, detail: `${inc.anchorTx} is not a Byline anchor` };
  }
  for (const k of ["root", "fromSeq", "toSeq", "headHash"] as const) {
    if (onChain[k] !== inc[k]) {
      return {
        name: "anchor on chain",
        ok: false,
        detail: `${k} on chain differs from the report`,
      };
    }
  }
  return { name: "anchor on chain", ok: true, detail: `${inc.anchorTx} carries root ${inc.root}` };
}

function withoutHash(e: LogEvent): Omit<LogEvent, "hash"> {
  const { hash: _, ...rest } = e;
  return rest;
}
