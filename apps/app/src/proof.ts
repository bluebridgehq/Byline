import { createHash } from "node:crypto";
import { type ChainReader, isLegacyDepositContract } from "@byline/chain";
import { type BadgeCheck, cardDetails, type Verdict } from "@byline/core";
import { checkBatch } from "./anchoring.ts";
import { cardUri } from "./cards.ts";
import { explorerTx } from "./report.ts";
import { type LogExport, type OwnerProofRecord, Store } from "./store.ts";

// Byline's public claims, each rechecked against Concordium. The same code runs inside the app
// (GET /api/proof) and from a laptop (pnpm check:live), so a judge never has to trust either.

export type ClaimStatus = "pass" | "fail" | "unchecked";

export type Evidence = {
  label: string;
  ok: boolean;
  note?: string;
  tx?: string;
  url?: string;
};

export type ClaimResult = {
  id: string;
  title: string;
  /** How it was checked, in plain words. */
  how: string;
  status: ClaimStatus;
  /** The measured result, short: "7 of 7 roots match". */
  summary: string;
  /** Why it failed or could not be checked. */
  problem?: string;
  evidence: Evidence[];
};

export type ProofResult = {
  checkedAt: string;
  durationMs: number;
  source: string;
  passed: number;
  total: number;
  ok: boolean;
  claims: ClaimResult[];
};

/** Everything the checks read from Byline itself. The chain side comes from ChainReader. */
export type ProofInputs = {
  log: LogExport & { ownerProofs?: OwnerProofRecord[] };
  /** Agents Byline lists. */
  badges: string[];
  /** Where Byline hosts cards (its PUBLIC_URL), if it does. */
  publicUrl?: string;
  /** The operator account that sends Byline's anchors. An anchor from any other account fails. */
  anchorAccount?: string;
  /** The bytes Byline serves for a hosted card, or null when it serves none. */
  cardBytes(tokenId: string): Promise<Uint8Array | null>;
  /** Where the inputs came from, for the result. */
  source: string;
};

export type ProofDeps = {
  chain: ChainReader;
  checkBadge(badge: string): Promise<BadgeCheck>;
  now?: () => Date;
  /** Per chain call. */
  timeoutMs?: number;
};

/** An event may wait this long for its anchor before the freshness claim fails. */
export const ANCHOR_GRACE_MS = 15 * 60_000;
/** Deposits logged before Byline recorded the contract were all made on the v2 contract. */
export const V2_DEPOSIT_CONTRACT = "13255,0";

/** What each claim says and how it is checked, in the order the page lists them. */
export const CLAIMS = {
  anchors: {
    title: "Every anchor on chain matches the log events it covers",
    how: "Each RegisterData transaction was read back from Concordium, and its Merkle root, event range and head hash were rebuilt from the log.",
  },
  "log-chain": {
    title: "The verdict log's hash chain is intact",
    how: "Every event's hash was recomputed from its content and the hash before it, from the first event to the head.",
  },
  "anchor-fresh": {
    title: "No event waits more than 15 minutes for an anchor",
    how: "Events newer than the last anchor were counted, with the age of the oldest one.",
  },
  deposits: {
    title: "The deposit contracts hold exactly what the log says is held",
    how: "Each deposit in the log was looked up in the contract it was made on, its refund or forfeit transaction was read, and each contract's balance was compared with its deposits still held.",
  },
  agents: {
    title: "Every agent Byline lists is Active in the Agent Registry",
    how: "Each listed badge was checked with the CIS-8004 registry's own badge check, not Byline's cache.",
  },
  cards: {
    title: "Every Agent Card Byline hosts matches the hash pinned on chain",
    how: "The bytes served at /cards/<token>.json were hashed with sha256 and compared with the metadata hash in the registry.",
  },
  "owner-proofs": {
    title: "Every owner ID proof has a finalized audit record",
    how: "Each Concordium ID proof by an agent's owner is recorded on chain by an audit transaction. Each one was looked up.",
  },
  bounties: {
    title: "Every bounty in the log was paid on chain",
    how: "Each bounty transaction must be a transfer of the logged token and amount, to the logged wallet, with the pull request as its memo.",
  },
} as const;

export type ClaimId = keyof typeof CLAIMS;

const claimBase = (id: ClaimId) => ({ id, ...CLAIMS[id] });

class Unchecked extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Unchecked(`${what} did not answer in ${ms / 1000}s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const short = (h: string) => (h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-7)}` : h);
const ccd = (micro: bigint) => `${Number(micro) / 1_000_000} CCD`;
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function settle(
  base: Omit<ClaimResult, "status" | "summary" | "evidence">,
  evidence: Evidence[],
  summary: string,
  problem?: string,
): ClaimResult {
  const failed = evidence.filter((e) => !e.ok);
  const why =
    problem ?? (failed.length ? failed.map((e) => `${e.label}: ${e.note}`).join("; ") : undefined);
  return {
    ...base,
    status: why ? "fail" : "pass",
    summary,
    ...(why ? { problem: why } : {}),
    evidence,
  };
}

/** Units of a decimal amount like "5" or "2.5" at a token's decimals, or null if it does not fit. */
export function toUnits(amount: string, decimals: number): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  return BigInt(m[1] + frac.padEnd(decimals, "0"));
}

type Ctx = {
  store: Store;
  inputs: ProofInputs;
  deps: ProofDeps;
  call<T>(p: Promise<T>, what: string): Promise<T>;
  badge(badge: string): Promise<BadgeCheck>;
  now: Date;
};

function chainClaim(ctx: Ctx): ClaimResult {
  const base = claimBase("log-chain");
  const brokenAt = ctx.store.verifyChain();
  const head = ctx.store.head();
  const events = head?.seq ?? 0;
  if (brokenAt !== null) {
    return settle(
      base,
      [{ label: `Event ${brokenAt}`, ok: false, note: "its hash does not match its content" }],
      `broken at event ${brokenAt}`,
    );
  }
  return settle(
    base,
    head ? [{ label: `Head, event ${head.seq}`, ok: true, note: head.hash }] : [],
    head
      ? `${count(events, "event")}, head ${head.hash.slice(0, 4)}…${head.hash.slice(-4)}`
      : "empty log",
  );
}

async function anchorsClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("anchors");
  const anchors = ctx.store.anchors();
  const reader = { read: (tx: string) => ctx.call(ctx.deps.chain.readAnchor(tx), "Concordium") };
  const account = ctx.inputs.anchorAccount;
  const evidence: Evidence[] = [];
  let expectFrom = 1;
  for (const batch of anchors) {
    const c = await checkBatch(ctx.store, reader, batch, account);
    const gap = batch.fromSeq !== expectFrom;
    expectFrom = batch.toSeq + 1;
    evidence.push({
      label: `Events ${batch.fromSeq} to ${batch.toSeq}`,
      tx: batch.txHash,
      url: explorerTx(batch.txHash),
      ok: c.ok && !gap,
      note: gap
        ? `starts at ${batch.fromSeq}, but the batch before ended at ${expectFrom - 1}`
        : (c.problem ?? "root matches"),
    });
  }
  const good = evidence.filter((e) => e.ok).length;
  return settle(base, evidence.reverse(), `${good} of ${anchors.length} roots match`);
}

function freshnessClaim(ctx: Ctx): ClaimResult {
  const base = claimBase("anchor-fresh");
  const waiting = ctx.store.unanchoredEvents();
  const oldest = waiting[0];
  if (!oldest) return settle(base, [], "0 waiting");
  const ageMs = ctx.now.getTime() - new Date(oldest.at).getTime();
  const minutes = Math.floor(ageMs / 60_000);
  const last = ctx.store.anchors().at(-1);
  return settle(
    base,
    [
      {
        label: `Event ${oldest.seq}, ${oldest.kind} on ${oldest.repo}#${oldest.pr}`,
        ok: ageMs <= ANCHOR_GRACE_MS,
        note: `waiting ${minutes} min`,
      },
      ...(last
        ? [
            {
              label: "Last anchor",
              ok: true,
              tx: last.txHash,
              url: explorerTx(last.txHash),
              note: last.at,
            },
          ]
        : []),
    ],
    `${waiting.length} waiting, oldest ${minutes} min`,
  );
}

type ExpectedDeposit = {
  key: string;
  /** The verified agent's owner: how earlier contracts keyed a deposit. */
  depositor: string;
  /** The verified agent's token: how the current contract keys a deposit. */
  agentToken: string;
  /** "index,subindex" of the deposit contract. */
  contract: string;
  expect: "held" | "released" | "forfeited";
  tx?: string;
  amountMicroCcd?: string;
};

/**
 * What the log says about every deposit it knows: still held, refunded or forfeited. A PR can
 * take a new deposit after one is settled, so the last thing the log says about a PR wins, the
 * same way the contract keeps only the latest round.
 */
export function depositsInLog(store: Store): ExpectedDeposit[] {
  const prs = new Map<string, ReturnType<Store["events"]>>();
  for (const e of store.events()) {
    const k = `${e.repo}#${e.pr}`;
    prs.set(k, [...(prs.get(k) ?? []), e]);
  }
  const out: ExpectedDeposit[] = [];
  for (const [key, events] of prs) {
    let agent: { depositor: string; agentToken: string } | undefined;
    let last: Omit<ExpectedDeposit, "key" | "depositor" | "agentToken"> | undefined;
    let contract = V2_DEPOSIT_CONTRACT;
    for (const e of events) {
      const c = e.body.depositContract;
      if (e.kind === "verdict") {
        const v = e.body.verdict as Verdict | undefined;
        if (v?.kind === "verified") {
          agent = { depositor: v.agent.ownerAccount, agentToken: v.agent.tokenId };
        }
        if (e.body.deposit === "held") {
          if (typeof c === "string") contract = c;
          last = { contract, expect: "held" };
        }
      } else if ((e.kind === "released" || e.kind === "spam") && e.body.txHash) {
        if (typeof c === "string") contract = c;
        last = {
          contract,
          expect: e.kind === "released" ? "released" : "forfeited",
          tx: String(e.body.txHash),
          ...(e.body.amountMicroCcd ? { amountMicroCcd: String(e.body.amountMicroCcd) } : {}),
        };
      }
    }
    if (agent && last) out.push({ key, ...agent, ...last });
  }
  return out;
}

function contractRef(c: string): { index: number; subindex: number } {
  const [index = 0, subindex = 0] = c.split(",").map(Number);
  return { index, subindex };
}

async function depositsClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("deposits");
  const { chain } = ctx.deps;
  const evidence: Evidence[] = [];
  const expected = depositsInLog(ctx.store);
  // The contract Byline uses now is checked even before it holds anything.
  const current = process.env.DEPOSIT_CONTRACT ?? V2_DEPOSIT_CONTRACT;
  const contracts = [...new Set([...expected.map((d) => d.contract), current])];
  const heldTotal = new Map<string, bigint>(contracts.map((c) => [c, 0n]));
  for (const d of expected) {
    const ref = contractRef(d.contract);
    const info = await ctx.call(
      chain.depositInfo(d.key, { depositor: d.depositor, agentToken: d.agentToken }, ref),
      "The deposit contract",
    );
    const words = { held: "held", released: "refunded", forfeited: "forfeited" } as const;
    const problems: string[] = [];
    // A waive or a reclaim settles a deposit without Byline, and only ever pays the depositor.
    // Earlier contracts recorded both as released.
    const returned =
      d.expect === "held" &&
      (info.status === "waived" ||
        info.status === "reclaimed" ||
        (isLegacyDepositContract(ref) && info.status === "released"));
    if (info.status !== d.expect && !returned)
      problems.push(`the contract says ${info.status}, the log says ${words[d.expect]}`);
    if (d.amountMicroCcd && info.amountMicroCcd !== BigInt(d.amountMicroCcd)) {
      problems.push(
        `the contract says ${ccd(info.amountMicroCcd)}, the log says ${ccd(BigInt(d.amountMicroCcd))}`,
      );
    }
    if (d.tx) {
      const tx = await ctx.call(chain.txState(d.tx), "Concordium");
      if (!tx?.finalized) problems.push("the transaction is not finalized");
      else if (tx.rejected) problems.push("the transaction was rejected");
    }
    if (d.expect === "held" && info.status === "held") {
      heldTotal.set(d.contract, (heldTotal.get(d.contract) ?? 0n) + info.amountMicroCcd);
    }
    evidence.push({
      label: `${d.key}, ${words[d.expect]}`,
      ok: problems.length === 0,
      note:
        problems.join("; ") ||
        (returned
          ? `${ccd(info.amountMicroCcd)}, returned to the depositor outside Byline (waived by the maintainer account or reclaimed)`
          : `${ccd(info.amountMicroCcd)}, matches the contract`),
      ...(d.tx ? { tx: d.tx, url: explorerTx(d.tx) } : {}),
    });
  }
  let balanceTotal = 0n;
  const balances: Evidence[] = [];
  for (const c of contracts) {
    const ref = contractRef(c);
    const balance = await ctx.call(chain.contractBalance(ref), "The deposit contract");
    const held = heldTotal.get(c) ?? 0n;
    balanceTotal += balance;
    balances.push({
      label: `Balance of <${ref.index},${ref.subindex}>`,
      ok: balance === held,
      note:
        balance === held
          ? `${ccd(balance)}, the sum of its deposits still held`
          : `${ccd(balance)}, but the log's held deposits there add up to ${ccd(held)}`,
      url: `https://ccdexplorer.io/testnet/instance/${ref.index}/${ref.subindex}`,
    });
  }
  evidence.unshift(...balances);
  const n = (k: ExpectedDeposit["expect"]) => expected.filter((d) => d.expect === k).length;
  return settle(
    base,
    evidence,
    `${ccd(balanceTotal)} held, ${count(n("released"), "refund")}, ${count(n("forfeited"), "forfeit")}`,
  );
}

async function agentsClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("agents");
  const evidence: Evidence[] = [];
  for (const badge of ctx.inputs.badges) {
    const c = await ctx.badge(badge);
    // A badge the registry does not know is not listed, as on the home page.
    if (!c.agent) continue;
    const status = c.agent.status;
    const ok = c.badgeValid && status === "Active";
    evidence.push({
      label: `Badge ${badge}, token ${c.agent.tokenId}`,
      ok,
      note: ok
        ? "Active, badge valid"
        : `${status}${c.badgeValid ? "" : `, badge invalid: ${c.issues.join(", ") || "no reason given"}`}`,
    });
  }
  const good = evidence.filter((e) => e.ok).length;
  return settle(base, evidence, `${good} of ${evidence.length} active, badges valid`);
}

async function cardsClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("cards");
  const { publicUrl } = ctx.inputs;
  const evidence: Evidence[] = [];
  if (publicUrl) {
    for (const badge of ctx.inputs.badges) {
      const agent = (await ctx.badge(badge)).agent;
      if (!agent?.agentUri || agent.agentUri !== cardUri(publicUrl, agent.tokenId)) continue;
      const bytes = await ctx.call(ctx.inputs.cardBytes(agent.tokenId), "Byline's card host");
      const sha = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
      const ok = sha !== null && sha === agent.metadataHashHex;
      evidence.push({
        label: `Token ${agent.tokenId}`,
        ok,
        url: agent.agentUri,
        note: !sha
          ? "Byline does not serve this card"
          : ok
            ? `sha256 ${short(sha)} matches the chain`
            : `sha256 ${short(sha)}, the chain pins ${short(agent.metadataHashHex ?? "nothing")}`,
      });
    }
  }
  const good = evidence.filter((e) => e.ok).length;
  return settle(
    base,
    evidence,
    evidence.length ? `${good} of ${evidence.length} cards match` : "no cards hosted",
  );
}

async function ownerProofsClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("owner-proofs");
  const evidence: Evidence[] = [];
  for (const p of ctx.inputs.log.ownerProofs ?? []) {
    const label = `Owner of ${p.badge}`;
    if (!p.auditTx) {
      evidence.push({ label, ok: false, note: "no audit transaction was recorded" });
      continue;
    }
    const tx = await ctx.call(ctx.deps.chain.txState(p.auditTx), "Concordium");
    const ok = Boolean(tx?.finalized && !tx.rejected);
    evidence.push({
      label,
      ok,
      tx: p.auditTx,
      url: explorerTx(p.auditTx),
      note: ok
        ? `finalized, proved ${p.proved.join(" and ")}`
        : tx
          ? "not finalized or rejected"
          : "not found on chain",
    });
  }
  const good = evidence.filter((e) => e.ok).length;
  return settle(base, evidence, `${good} of ${evidence.length} finalized`);
}

async function bountiesClaim(ctx: Ctx): Promise<ClaimResult> {
  const base = claimBase("bounties");
  const evidence: Evidence[] = [];
  const totals = new Map<string, number>();
  for (const e of ctx.store.events().filter((x) => x.kind === "bounty")) {
    const b = e.body as { amount?: string; token?: string; to?: string; txHash?: string };
    const key = `${e.repo}#${e.pr}`;
    const label = `${key}, ${b.amount} ${b.token}`;
    if (!b.txHash) {
      evidence.push({ label, ok: false, note: "the log has no transaction for it" });
      continue;
    }
    const transfers = await ctx.call(ctx.deps.chain.tokenTransfers(b.txHash), "Concordium");
    const match = transfers?.find(
      (t) =>
        t.tokenId === b.token &&
        t.to === b.to &&
        t.memo === key &&
        toUnits(b.amount ?? "", t.decimals) === t.value,
    );
    if (match) totals.set(b.token ?? "", (totals.get(b.token ?? "") ?? 0) + Number(b.amount));
    evidence.push({
      label,
      ok: Boolean(match),
      tx: b.txHash,
      url: explorerTx(b.txHash),
      note: match
        ? `paid to ${short(b.to ?? "")}, memo ${key}`
        : transfers
          ? "no transfer in it matches the token, amount, wallet and memo"
          : "not found or not finalized",
    });
  }
  const good = evidence.filter((e) => e.ok).length;
  const paid = [...totals].map(([t, n]) => `${n} ${t}`).join(", ");
  return settle(base, evidence, `${good} of ${evidence.length} paid${paid ? `, ${paid}` : ""}`);
}

/** Runs every check. A check that cannot reach the chain is marked unchecked, never passed. */
export async function runProof(inputs: ProofInputs, deps: ProofDeps): Promise<ProofResult> {
  const started = Date.now();
  const now = deps.now?.() ?? new Date();
  const timeoutMs = deps.timeoutMs ?? 20_000;
  const store = new Store(":memory:");
  store.importLog(inputs.log);
  const badges = new Map<string, Promise<BadgeCheck>>();
  const ctx: Ctx = {
    store,
    inputs,
    deps,
    now,
    call: (p, what) => withTimeout(p, timeoutMs, what),
    badge: (b) => {
      let hit = badges.get(b);
      if (!hit) {
        hit = withTimeout(deps.checkBadge(b), timeoutMs, "The Agent Registry");
        badges.set(b, hit);
      }
      return hit;
    },
  };
  const checks: [ClaimId, () => ClaimResult | Promise<ClaimResult>][] = [
    ["anchors", () => anchorsClaim(ctx)],
    ["log-chain", () => chainClaim(ctx)],
    ["anchor-fresh", () => freshnessClaim(ctx)],
    ["deposits", () => depositsClaim(ctx)],
    ["agents", () => agentsClaim(ctx)],
    ["cards", () => cardsClaim(ctx)],
    ["owner-proofs", () => ownerProofsClaim(ctx)],
    ["bounties", () => bountiesClaim(ctx)],
  ];
  const claims: ClaimResult[] = [];
  try {
    for (const [id, run] of checks) {
      try {
        claims.push(await run());
      } catch (err) {
        claims.push({
          ...claimBase(id),
          status: "unchecked",
          summary: "could not check",
          problem: `Could not check just now: ${(err as Error).message}`,
          evidence: [],
        });
      }
    }
  } finally {
    store.close();
  }
  const passed = claims.filter((c) => c.status === "pass").length;
  return {
    checkedAt: now.toISOString(),
    durationMs: Date.now() - started,
    source: inputs.source,
    passed,
    total: claims.length,
    ok: passed === claims.length,
    claims,
  };
}

/** Agents Byline lists: those in its log and those whose card it hosts, as on the home page. */
export function listedBadges(store: Store): string[] {
  const badges = new Set(store.agentBadges().map((a) => a.badge));
  for (const c of store.cards()) {
    try {
      const badge = cardDetails(JSON.parse(c.body)).badge;
      if (badge) badges.add(badge);
    } catch {
      // A card that is not JSON names no badge.
    }
  }
  return [...badges].filter((b) => /^[1-9A-HJ-NP-Za-km-z]{10,40}$/.test(b));
}
