import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { decodeAnchor, type ProofStep, verifyMerkleProof } from "./anchor.ts";

// The standing report Byline sells over x402, signed with an Ed25519 key whose public half Byline
// publishes. What it proves without trusting Byline: each anchored event in it, by a Merkle proof
// against a RegisterData that Byline's operator account sent. The totals, the events not anchored
// yet and the choice of events are Byline's signed claim, so a report only means something when
// the key that signed it is pinned.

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

export type Inclusion = {
  seq: number;
  anchorTx: string;
  root: string;
  fromSeq: number;
  toSeq: number;
  headHash: string;
  proof: ProofStep[];
};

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
  inclusion: Inclusion | null;
  /** A proof for every anchored event in `events`. Reports from before 7 Dec 2026 lack it. */
  inclusions?: Inclusion[];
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

/** The anchored events a report proves: every one in new reports, only the latest in old ones. */
export function reportInclusions(r: Partial<StandingReport>): Inclusion[] {
  if (Array.isArray(r.inclusions)) return r.inclusions;
  return r.inclusion ? [r.inclusion] : [];
}

/**
 * Checks a saved report without any network access: the signature against the key you pinned
 * (from Byline's /api/x402/key or its docs), every log event's hash, the links between
 * consecutive events, the payment's log entry and every Merkle proof. Without a pinned key the
 * report fails: anyone can sign a report with a key of their own.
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

  if (!expectedKey) {
    add("issuer", false, "no key pinned, so anyone could have signed this with their own key");
  } else if (expectedKey.toLowerCase() !== r.issuer.publicKey.toLowerCase()) {
    add("issuer", false, `signed for key ${r.issuer.publicKey}, expected ${expectedKey}`);
  } else {
    add("issuer", true, "matches the pinned key");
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

  const inclusions = reportInclusions(r);
  const unproven: number[] = [];
  for (const inc of inclusions) {
    const ev = events.find((e) => e.seq === inc.seq);
    const inRange = inc.fromSeq <= inc.seq && inc.seq <= inc.toSeq;
    if (!ev || !inRange || !verifyMerkleProof(ev.hash, inc.proof, inc.root)) unproven.push(inc.seq);
  }
  const proven = new Set(inclusions.map((i) => i.seq).filter((s) => !unproven.includes(s)));
  add(
    "merkle proofs",
    unproven.length === 0,
    unproven.length
      ? `events ${unproven.join(", ")} do not prove into their anchored root`
      : `${proven.size} of ${events.length} events proven against an anchor; the rest, and the totals, rest on the signature`,
  );

  return { ok: checks.every((c) => c.ok), checks };
}

/** A RegisterData transaction as the chain reports it, or null when there is none. */
export type AnchorRead = { data: Uint8Array; sender: string } | null;

/**
 * Reads every anchor the report relies on back from Concordium and compares it with the report.
 * Each must be a RegisterData sent by `anchorAccount`, Byline's operator: anyone can register
 * data that looks like a Byline anchor.
 */
export async function checkReportAnchors(
  report: StandingReport,
  anchorAccount: string | undefined,
  read: (txHash: string) => Promise<AnchorRead>,
): Promise<ReportCheck> {
  const name = "anchors on chain";
  const inclusions = reportInclusions(report);
  if (!inclusions.length) return { name, ok: true, detail: "no event is anchored yet" };
  if (!anchorAccount) {
    return { name, ok: false, detail: "no anchor account pinned, so anyone could have sent it" };
  }
  const txs = [...new Set(inclusions.map((i) => i.anchorTx))];
  for (const tx of txs) {
    const got = await read(tx);
    const onChain = got ? decodeAnchor(got.data) : null;
    if (!got || !onChain) return { name, ok: false, detail: `${tx} is not a Byline anchor` };
    if (got.sender !== anchorAccount) {
      return { name, ok: false, detail: `${tx} was sent by ${got.sender}, not ${anchorAccount}` };
    }
    for (const inc of inclusions.filter((i) => i.anchorTx === tx)) {
      for (const k of ["root", "fromSeq", "toSeq", "headHash"] as const) {
        if (onChain[k] !== inc[k]) {
          return { name, ok: false, detail: `${k} of ${tx} on chain differs from the report` };
        }
      }
    }
  }
  return {
    name,
    ok: true,
    detail: `${txs.length} anchor${txs.length === 1 ? "" : "s"} sent by ${anchorAccount} match`,
  };
}

function withoutHash(e: LogEvent): Omit<LogEvent, "hash"> {
  const { hash: _, ...rest } = e;
  return rest;
}
