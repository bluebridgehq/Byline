import { REPORT_TYPE, type StandingReport, signReport } from "@byline/core";
import { anchorOf } from "./anchoring.ts";
import { agentStanding } from "./standing.ts";
import type { Store, StoredEvent } from "./store.ts";

// The report a paying agent gets for one badge: the agent's record built from the log, its
// owner's ID proof, its recent events with their hashes, and a Merkle proof for its latest
// anchored event. The payment itself goes into the log first, so it gets anchored too.

const RECENT_EVENTS = 20;

export type Payment = {
  txHash: string;
  payer: string;
  payTo: string;
  /** Atomic units, as settled. */
  amount: string;
  asset: string;
};

export type ReportIssuer = {
  url: string;
  network: string;
  seedHex: string;
  publicKey: string;
};

/** Writes the paid call into the log and returns the signed report, or null if the log has no record. */
export function sellReport(
  store: Store,
  badge: string,
  payment: Payment,
  issuer: ReportIssuer,
  now = new Date(),
) {
  const before = agentStanding(store, badge);
  if (!before) return null;
  const logEvent = store.appendEvent(
    {
      kind: "x402_paid",
      repo: "",
      pr: 0,
      headSha: "",
      // "about", not "badge": the buyer paid to read this agent; the agent did nothing.
      body: { about: badge, network: issuer.network, ...payment },
    },
    now,
  );
  const report = buildReport(store, badge, issuer, { ...payment, logEvent }, now);
  return report && signReport(report, issuer.seedHex);
}

export function buildReport(
  store: Store,
  badge: string,
  issuer: ReportIssuer,
  payment: StandingReport["payment"],
  now = new Date(),
): StandingReport | null {
  const s = agentStanding(store, badge);
  if (!s) return null;
  const events = store.eventsForBadge(badge);

  const held = new Set(
    events
      .filter((e) => e.kind === "verdict" && e.body.deposit === "held")
      .map((e) => `${e.repo}#${e.pr}`),
  );

  let anchored: { event: StoredEvent; anchor: NonNullable<ReturnType<typeof anchorOf>> } | null =
    null;
  for (let i = events.length - 1; i >= 0 && !anchored; i--) {
    const e = events[i] as StoredEvent;
    const a = anchorOf(store, e);
    if (a) anchored = { event: e, anchor: a };
  }

  const recent = events.slice(-RECENT_EVENTS);
  if (anchored && !recent.some((e) => e.seq === anchored.event.seq)) {
    recent.unshift(anchored.event);
  }

  const proof = s.ownerAccount ? store.ownerProof(badge, s.ownerAccount) : undefined;

  return {
    type: REPORT_TYPE,
    issuer: { url: issuer.url, publicKey: issuer.publicKey },
    issuedAt: now.toISOString(),
    network: issuer.network,
    agent: {
      badge,
      ...(s.tokenId ? { tokenId: s.tokenId } : {}),
      ...(s.pubKeyHex ? { pubKeyHex: s.pubKeyHex } : {}),
      ...(s.ownerAccount ? { ownerAccount: s.ownerAccount } : {}),
      ...(s.githubLogin ? { githubLogin: s.githubLogin } : {}),
    },
    record: {
      prs: s.totals.prs,
      repos: s.totals.repos,
      verified: s.totals.verified,
      merged: s.totals.merged,
      spam: s.totals.spam,
      depositsPaid: held.size,
      refunded: s.totals.refunded,
      forfeited: s.totals.forfeited,
      bounties: s.totals.bounties,
    },
    ownerProof: proof
      ? {
          status: "proved",
          account: proof.account,
          proved: proof.proved,
          issuer: proof.issuer,
          requestTx: proof.requestTx,
          ...(proof.auditTx ? { auditTx: proof.auditTx } : {}),
          at: proof.at,
        }
      : { status: "none" },
    events: recent,
    inclusion: anchored
      ? {
          seq: anchored.event.seq,
          anchorTx: anchored.anchor.batch.txHash,
          root: anchored.anchor.batch.root,
          fromSeq: anchored.anchor.batch.fromSeq,
          toSeq: anchored.anchor.batch.toSeq,
          headHash: anchored.anchor.batch.headHash,
          proof: anchored.anchor.proof,
        }
      : null,
    log: {
      length: s.log.length,
      ...(s.log.head ? { head: s.log.head } : {}),
      intact: s.log.intact,
    },
    payment,
  };
}
