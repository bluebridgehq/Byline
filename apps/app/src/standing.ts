import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Anchorer, type Registry, RegistryUnreachable, type Verdict } from "@byline/core";
import { checkBatch } from "./anchoring.ts";
import type { AnchorRecord, Store, StoredEvent } from "./store.ts";
import { themed } from "./theme.js";

// An agent's standing across every repo Byline watches, built only from the hash-chained log.

export type PrStanding = {
  repo: string;
  pr: number;
  url: string;
  lastOutcome: string;
  lastConclusion?: string;
  merged: boolean;
  spam: boolean;
  deposit?: { status: "refunded" | "forfeited"; txHash: string; amountMicroCcd?: string };
  bounty?: { amount: string; token: string; txHash: string };
  firstSeen: string;
  lastSeen: string;
};

export type TimelineEntry = {
  seq: number;
  at: string;
  kind: string;
  repo: string;
  pr: number;
  hash: string;
  /** For verdicts: verified, enforced, exempt or unreachable. */
  outcome?: string;
  txHash?: string;
  amountMicroCcd?: string;
  /** For vouch_pr: the PR Byline opened on the repo's Vouch file. */
  vouchPr?: number;
  /** The RegisterData transaction whose Merkle root covers this event. */
  anchorTx?: string;
  /** For bounty: what was paid. */
  bounty?: { amount: string; token: string };
};

export type AnchorSummary = {
  status: "anchored" | "partly_anchored" | "not_anchored_yet";
  /** Batches holding this agent's events, oldest first. */
  batches: AnchorRecord[];
  /** This agent's events still waiting for the next batch. */
  unanchored: number;
};

export type AgentStanding = {
  badge: string;
  pubKeyHex?: string;
  tokenId?: string;
  ownerAccount?: string;
  githubLogin?: string;
  totals: {
    prs: number;
    repos: number;
    verified: number;
    merged: number;
    spam: number;
    refunded: number;
    forfeited: number;
    bounties: number;
  };
  prs: PrStanding[];
  timeline: TimelineEntry[];
  log: { length: number; head?: string; intact: boolean; brokenAt?: number };
  anchors: AnchorSummary;
};

/** Which anchored batches cover these events. */
function anchorSummary(store: Store, events: StoredEvent[]) {
  const all = store.anchors();
  const batchOf = (seq: number) => all.find((a) => a.fromSeq <= seq && seq <= a.toSeq);
  const batches = new Map<number, AnchorRecord>();
  let unanchored = 0;
  for (const e of events) {
    const b = batchOf(e.seq);
    if (b) batches.set(b.fromSeq, b);
    else unanchored++;
  }
  const summary: AnchorSummary = {
    status: batches.size === 0 ? "not_anchored_yet" : unanchored ? "partly_anchored" : "anchored",
    batches: [...batches.values()].sort((a, b) => a.fromSeq - b.fromSeq),
    unanchored,
  };
  return { summary, batchOf };
}

const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;

type VerdictBody = { verdict?: Verdict; outcome?: string; conclusion?: string };
type TxBody = { txHash?: string; amountMicroCcd?: string };

export function agentStanding(store: Store, badge: string): AgentStanding | null {
  const events = store.eventsForBadge(badge);
  if (events.length === 0) return null;

  const prs = new Map<string, PrStanding>();
  const timeline: TimelineEntry[] = [];
  const { summary: anchors, batchOf } = anchorSummary(store, events);
  let identity: Extract<Verdict, { kind: "verified" }>["agent"] | undefined;

  for (const e of events) {
    const id = `${e.repo}#${e.pr}`;
    const pr =
      prs.get(id) ??
      ({
        repo: e.repo,
        pr: e.pr,
        url: `https://github.com/${e.repo}/pull/${e.pr}`,
        lastOutcome: "unknown",
        merged: false,
        spam: false,
        firstSeen: e.at,
        lastSeen: e.at,
      } satisfies PrStanding);
    pr.lastSeen = e.at;
    const tx = e.body as TxBody;

    if (e.kind === "verdict") {
      const body = e.body as VerdictBody;
      pr.lastOutcome = body.outcome ?? "unknown";
      pr.lastConclusion = body.conclusion;
      if (body.verdict?.kind === "verified") identity = body.verdict.agent;
    } else if (e.kind === "merged") {
      pr.merged = true;
    } else if (e.kind === "spam") {
      pr.spam = true;
      if (tx.txHash) {
        pr.deposit = { status: "forfeited", txHash: tx.txHash, amountMicroCcd: tx.amountMicroCcd };
      }
    } else if (e.kind === "released" && tx.txHash) {
      pr.deposit = { status: "refunded", txHash: tx.txHash, amountMicroCcd: tx.amountMicroCcd };
    } else if (e.kind === "bounty" && tx.txHash) {
      const b = e.body as { amount?: string; token?: string };
      pr.bounty = { amount: b.amount ?? "?", token: b.token ?? "", txHash: tx.txHash };
    }
    prs.set(id, pr);
    timeline.push({
      seq: e.seq,
      at: e.at,
      kind: e.kind,
      repo: e.repo,
      pr: e.pr,
      hash: e.hash,
      ...(e.kind === "verdict" ? { outcome: (e.body as VerdictBody).outcome } : {}),
      ...(tx.txHash ? { txHash: tx.txHash } : {}),
      ...(tx.amountMicroCcd ? { amountMicroCcd: tx.amountMicroCcd } : {}),
      ...(e.kind === "vouch_pr" ? { vouchPr: (e.body as { vouchPr?: number }).vouchPr } : {}),
      ...(batchOf(e.seq) ? { anchorTx: batchOf(e.seq)?.txHash } : {}),
      ...(e.kind === "bounty"
        ? {
            bounty: {
              amount: String((e.body as { amount?: unknown }).amount ?? "?"),
              token: String((e.body as { token?: unknown }).token ?? ""),
            },
          }
        : {}),
    });
  }

  const list = [...prs.values()];
  const brokenAt = store.verifyChain();
  return {
    badge,
    pubKeyHex: identity?.pubKeyHex,
    tokenId: identity?.tokenId,
    ownerAccount: identity?.ownerAccount,
    githubLogin: identity?.githubLogin,
    totals: {
      prs: list.length,
      repos: new Set(list.map((p) => p.repo)).size,
      verified: list.filter((p) => p.lastOutcome === "verified").length,
      merged: list.filter((p) => p.merged).length,
      spam: list.filter((p) => p.spam).length,
      refunded: list.filter((p) => p.deposit?.status === "refunded").length,
      forfeited: list.filter((p) => p.deposit?.status === "forfeited").length,
      bounties: list.filter((p) => p.bounty).length,
    },
    prs: list,
    timeline,
    log: {
      length: store.head()?.seq ?? 0,
      head: store.head()?.hash,
      intact: brokenAt === null,
      ...(brokenAt === null ? {} : { brokenAt }),
    },
    anchors,
  };
}

export type VerifyResult = {
  badge: string;
  registry:
    | { reachable: true; badgeValid: boolean; issues: string[] }
    | { reachable: false; reason: string };
  log: { intact: boolean; brokenAt?: number; head?: string };
  anchors: {
    status: "verified" | "mismatch" | "unreachable" | "not_anchored_yet";
    /** Batches read back from chain. */
    checked: number;
    unanchored: number;
    problems: { txHash: string; problem: string }[];
  };
};

/**
 * "Verify against chain": re-runs the registry badge checks now, re-hashes the whole log, and
 * reads every batch holding this agent's events back from Concordium.
 */
export async function verifyAgent(
  store: Store,
  registry: Registry,
  badge: string,
  anchorer?: Anchorer,
  anchorAccount?: string,
): Promise<VerifyResult> {
  let reg: VerifyResult["registry"];
  try {
    const b = await registry.checkBadge(badge);
    reg = { reachable: true, badgeValid: b.badgeValid, issues: b.issues };
  } catch (err) {
    if (!(err instanceof RegistryUnreachable)) throw err;
    reg = { reachable: false, reason: err.message };
  }
  const brokenAt = store.verifyChain();
  return {
    badge,
    registry: reg,
    log: {
      intact: brokenAt === null,
      ...(brokenAt === null ? {} : { brokenAt }),
      head: store.head()?.hash,
    },
    anchors: await verifyAnchors(store, badge, anchorer, anchorAccount),
  };
}

async function verifyAnchors(
  store: Store,
  badge: string,
  anchorer?: Anchorer,
  anchorAccount?: string,
): Promise<VerifyResult["anchors"]> {
  const { summary } = anchorSummary(store, store.eventsForBadge(badge));
  const base = { checked: 0, unanchored: summary.unanchored, problems: [] };
  if (summary.batches.length === 0 || !anchorer) return { ...base, status: "not_anchored_yet" };
  try {
    const checks = await Promise.all(
      summary.batches.map((b) => checkBatch(store, anchorer, b, anchorAccount)),
    );
    const problems = checks
      .filter((c) => !c.ok)
      .map((c) => ({ txHash: c.batch.txHash, problem: c.problem ?? "mismatch" }));
    return {
      ...base,
      checked: checks.length,
      problems,
      status: problems.length ? "mismatch" : "verified",
    };
  } catch {
    return { ...base, status: "unreachable" };
  }
}

const PAGE = themed(readFileSync(new URL("./web/standing.html", import.meta.url), "utf8"));

/** The standing page with a fresh nonce for its one inline style and script. */
export function standingPage(): { html: string; csp: string } {
  const nonce = randomBytes(16).toString("base64");
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    "font-src https://fonts.gstatic.com",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return { html: PAGE.replaceAll("__NONCE__", nonce), csp };
}

function sendPage(res: ServerResponse): true {
  const { html, csp } = standingPage();
  res
    .writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    })
    .end(html);
  return true;
}

function send(res: ServerResponse, status: number, body: unknown): true {
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      // Standing is public by design: anyone can read it and check it against the chain.
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
  return true;
}

/**
 * GET /a/<badge>                  the standing page
 * GET /api/agents/<badge>         standing built from the log
 * GET /api/agents/<badge>/verify  live registry check plus a full re-hash of the log
 */
export function standingHandler(
  getStore: () => Store,
  getRegistry: () => Registry,
  getAnchorer?: () => Anchorer,
  getAnchorAccount?: () => string | undefined,
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.method !== "GET") return false;
    const path = (req.url ?? "").split("?")[0] ?? "";
    // The page reads the badge from its own URL and fetches the JSON below, so it is the same for every agent.
    if (/^\/a\/[^/]+\/?$/.test(path)) return sendPage(res);
    const m = /^\/api\/agents\/([^/]+)(\/verify)?\/?$/.exec(path);
    if (!m) return false;
    const badge = decodeURIComponent(m[1] ?? "");
    if (!BADGE.test(badge)) return send(res, 400, { error: "not a badge address" });

    if (m[2]) {
      const anchorer = getAnchorer?.();
      const account = getAnchorAccount?.();
      return send(res, 200, await verifyAgent(getStore(), getRegistry(), badge, anchorer, account));
    }
    const standing = agentStanding(getStore(), badge);
    return standing
      ? send(res, 200, standing)
      : send(res, 404, { error: "Byline has no record of this agent" });
  };
}

export type { StoredEvent };
