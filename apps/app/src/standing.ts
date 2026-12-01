import type { IncomingMessage, ServerResponse } from "node:http";
import { type Registry, RegistryUnreachable, type Verdict } from "@byline/core";
import type { Store, StoredEvent } from "./store.ts";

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
  txHash?: string;
};

export type AgentStanding = {
  badge: string;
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
  };
  prs: PrStanding[];
  timeline: TimelineEntry[];
  log: { length: number; head?: string; intact: boolean; brokenAt?: number };
  /** Filled in once the anchor batcher posts Merkle roots on chain. */
  anchors: { status: "not_anchored_yet" };
};

const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;

type VerdictBody = { verdict?: Verdict; outcome?: string; conclusion?: string };
type TxBody = { txHash?: string; amountMicroCcd?: string };

export function agentStanding(store: Store, badge: string): AgentStanding | null {
  const events = store.eventsForBadge(badge);
  if (events.length === 0) return null;

  const prs = new Map<string, PrStanding>();
  const timeline: TimelineEntry[] = [];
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
      if (tx.txHash) pr.deposit = { status: "forfeited", txHash: tx.txHash };
    } else if (e.kind === "released" && tx.txHash) {
      pr.deposit = { status: "refunded", txHash: tx.txHash, amountMicroCcd: tx.amountMicroCcd };
    }
    prs.set(id, pr);
    timeline.push({
      seq: e.seq,
      at: e.at,
      kind: e.kind,
      repo: e.repo,
      pr: e.pr,
      hash: e.hash,
      ...(tx.txHash ? { txHash: tx.txHash } : {}),
    });
  }

  const list = [...prs.values()];
  const brokenAt = store.verifyChain();
  return {
    badge,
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
    },
    prs: list,
    timeline,
    log: {
      length: store.head()?.seq ?? 0,
      head: store.head()?.hash,
      intact: brokenAt === null,
      ...(brokenAt === null ? {} : { brokenAt }),
    },
    anchors: { status: "not_anchored_yet" },
  };
}

export type VerifyResult = {
  badge: string;
  registry:
    | { reachable: true; badgeValid: boolean; issues: string[] }
    | { reachable: false; reason: string };
  log: { intact: boolean; brokenAt?: number; head?: string };
  anchors: { status: "not_anchored_yet" };
};

/** "Verify against chain": re-runs the registry badge checks now and re-hashes the whole log. */
export async function verifyAgent(
  store: Store,
  registry: Registry,
  badge: string,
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
    anchors: { status: "not_anchored_yet" },
  };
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
 * GET /api/agents/<badge>         standing built from the log
 * GET /api/agents/<badge>/verify  live registry check plus a full re-hash of the log
 */
export function standingHandler(getStore: () => Store, getRegistry: () => Registry) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.method !== "GET") return false;
    const path = (req.url ?? "").split("?")[0] ?? "";
    const m = /^\/api\/agents\/([^/]+)(\/verify)?\/?$/.exec(path);
    if (!m) return false;
    const badge = decodeURIComponent(m[1] ?? "");
    if (!BADGE.test(badge)) return send(res, 400, { error: "not a badge address" });

    if (m[2]) return send(res, 200, await verifyAgent(getStore(), getRegistry(), badge));
    const standing = agentStanding(getStore(), badge);
    return standing
      ? send(res, 200, standing)
      : send(res, 404, { error: "Byline has no record of this agent" });
  };
}

export type { StoredEvent };
