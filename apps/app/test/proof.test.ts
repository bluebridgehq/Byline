import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type ChainReader,
  isLegacyDepositContract,
  MOCK_ANCHOR_ACCOUNT,
  MockAnchorer,
  type TokenTransferEvent,
  type TxState,
} from "@byline/chain";
import { type BadgeCheck, type DepositInfo, encodeAnchor } from "@byline/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { anchorPending } from "../src/anchoring.ts";
import { cardUri } from "../src/cards.ts";
import {
  type ClaimId,
  depositsInLog,
  type ProofDeps,
  type ProofInputs,
  runProof,
  toUnits,
} from "../src/proof.ts";
import { ProofRunner, proofHandler, RECHECK_COOLDOWN_MS } from "../src/proofserver.ts";
import { type LogExport, type OwnerProofRecord, Store } from "../src/store.ts";

const PUBLIC = "https://byline.example";
const BADGE = "JyP9YSCjpdgazGZyjhnnX";
const OTHER_BADGE = "JyP9VxpeoFM1HvSeQCfY9";
const OWNER_A = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const OWNER_B = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const WALLET = "4owvMHZSKsPW8QGYUEWSdgqxfoPBh3ZwPameBV46pSvmeHDkEe";
const CARD = JSON.stringify({ name: "Test agent" });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const T0 = new Date("2026-12-01T10:00:00Z");
const NOW = new Date("2026-12-01T10:05:00Z");

const verified = (owner: string, tokenId: string) => ({
  kind: "verified",
  agent: { ownerAccount: owner, tokenId },
});
const V4 = "13300,0";
const V2 = "13255,0";
const none = {
  status: "none" as const,
  depositor: null,
  amountMicroCcd: 0n,
  agentToken: null,
  forfeitTo: null,
  round: 0,
};

/**
 * A small honest log, all anchored: a held deposit on the v4 contract, a refunded one from before
 * Byline logged the contract (so on v2), and a paid bounty.
 */
async function honestLog(): Promise<{ log: LogExport; chain: FakeChain }> {
  const store = new Store();
  const mock = new MockAnchorer();
  const add = (kind: string, pr: number, body: Record<string, unknown>) =>
    store.appendEvent({ kind, repo: "o/r", pr, headSha: `sha${pr}`, body }, T0);
  add("verdict", 1, { verdict: verified(OWNER_A, "11"), deposit: "held", depositContract: V4 });
  add("verdict", 2, { verdict: verified(OWNER_B, "12"), deposit: "held" });
  add("released", 2, { txHash: "rel".padEnd(64, "0"), amountMicroCcd: "2000000", merged: true });
  add("bounty", 2, { amount: "5", token: "EUDemo", to: WALLET, txHash: "bty".padEnd(64, "0") });
  await anchorPending(store, mock);
  const log = store.exportLog();
  store.close();
  const chain = new FakeChain(mock);
  chain.deposits.set(`${V4}|o/r#1|11`, {
    ...none,
    status: "held",
    depositor: OWNER_A,
    amountMicroCcd: 1_000_000n,
  });
  chain.deposits.set(`${V2}|o/r#2|${OWNER_B}`, {
    ...none,
    status: "released",
    depositor: OWNER_B,
    amountMicroCcd: 2_000_000n,
  });
  chain.balances.set(V4, 1_000_000n);
  chain.txs.set("rel".padEnd(64, "0"), { finalized: true, rejected: false });
  chain.txs.set("aud".padEnd(64, "0"), { finalized: true, rejected: false });
  chain.transfers.set("bty".padEnd(64, "0"), [
    { tokenId: "EUDemo", to: WALLET, value: 5_000_000n, decimals: 6, memo: "o/r#2" },
  ]);
  return { log, chain };
}

class FakeChain implements ChainReader {
  deposits = new Map<string, DepositInfo>();
  txs = new Map<string, TxState>();
  transfers = new Map<string, TokenTransferEvent[]>();
  /** Balance per "index,subindex"; unknown contracts hold nothing. */
  balances = new Map<string, bigint>();
  hang = false;
  gate: Promise<unknown> = Promise.resolve();
  constructor(readonly anchors: MockAnchorer) {}
  private wait<T>(v: T): Promise<T> {
    return this.hang ? new Promise(() => {}) : this.gate.then(() => v);
  }
  readAnchor(tx: string) {
    return this.anchors.read(tx).then((a) => this.wait(a));
  }
  txState(tx: string) {
    return this.wait(this.txs.get(tx) ?? null);
  }
  tokenTransfers(tx: string) {
    return this.wait(this.transfers.get(tx) ?? null);
  }
  /** Keyed like the contracts: earlier ones by depositor, the current one by agent token. */
  depositInfo(
    prKey: string,
    who: { depositor: string; agentToken: string },
    c: { index: number; subindex: number } = { index: 0, subindex: 0 },
  ) {
    const by = isLegacyDepositContract(c) ? who.depositor : who.agentToken;
    return this.wait(this.deposits.get(`${c.index},${c.subindex}|${prKey}|${by}`) ?? none);
  }
  contractBalance(c?: { index: number; subindex: number }) {
    return this.wait(this.balances.get(`${c?.index},${c?.subindex}`) ?? 0n);
  }
}

const proof: OwnerProofRecord = {
  badge: BADGE,
  account: OWNER_A,
  proved: ["age over 18"],
  issuer: "issuer",
  credId: "cred",
  requestTx: "req".padEnd(64, "0"),
  auditTx: "aud".padEnd(64, "0"),
  at: T0.toISOString(),
};

function badgeCheck(overrides: Partial<NonNullable<BadgeCheck["agent"]>> = {}): BadgeCheck {
  return {
    badgeValid: true,
    checks: {},
    issues: [],
    agent: {
      tokenId: "7",
      ownerAccount: OWNER_A,
      agentUri: cardUri(PUBLIC, "7"),
      metadataHashHex: sha(CARD),
      status: "Active",
      ...overrides,
    },
  };
}

describe("runProof", () => {
  let log: LogExport;
  let chain: FakeChain;
  let badges: Record<string, BadgeCheck>;
  let cards: Record<string, string>;

  beforeEach(async () => {
    ({ log, chain } = await honestLog());
    badges = {
      [BADGE]: badgeCheck(),
      [OTHER_BADGE]: { badgeValid: false, checks: {}, issues: [] },
    };
    cards = { "7": CARD };
  });

  const inputs = (over: Partial<ProofInputs> = {}): ProofInputs => ({
    log: { ...log, ownerProofs: [proof] },
    badges: [BADGE, OTHER_BADGE],
    publicUrl: PUBLIC,
    anchorAccount: MOCK_ANCHOR_ACCOUNT,
    cardBytes: async (t) => (cards[t] ? Buffer.from(cards[t]) : null),
    source: "test",
    ...over,
  });
  const deps = (over: Partial<ProofDeps> = {}): ProofDeps => ({
    chain,
    checkBadge: async (b) => badges[b] ?? { badgeValid: false, checks: {}, issues: [] },
    now: () => NOW,
    ...over,
  });
  const claim = async (id: ClaimId, i = inputs(), d = deps()) => {
    const c = (await runProof(i, d)).claims.find((x) => x.id === id);
    if (!c) throw new Error(`no claim ${id}`);
    return c;
  };

  it("passes every claim on an honest log", async () => {
    const r = await runProof(inputs(), deps());
    expect(r.claims.filter((c) => c.status !== "pass")).toEqual([]);
    expect(r).toMatchObject({ ok: true, passed: 8, total: 8, checkedAt: NOW.toISOString() });
  });

  it("fails an anchor whose root on chain differs from the log", async () => {
    const [batch] = log.anchors;
    if (!batch) throw new Error("no anchor");
    chain.anchors.posted.set(batch.txHash, encodeAnchor({ ...batch, root: "ab".repeat(32) }));
    const c = await claim("anchors");
    expect(c.status).toBe("fail");
    expect(c.summary).toBe("0 of 1 roots match");
  });

  it("fails an anchor sent by someone other than the operator", async () => {
    const c = await claim(
      "anchors",
      inputs({ anchorAccount: "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G" }),
    );
    expect(c.status).toBe("fail");
    expect(c.evidence[0]?.note).toMatch(/^sent by 4n3gia6r/);
    const unknown = await claim("anchors", inputs({ anchorAccount: undefined }));
    expect(unknown.status).toBe("fail");
  });

  it("fails a gap between anchored batches", async () => {
    const [batch] = log.anchors;
    if (!batch) throw new Error("no anchor");
    const c = await claim(
      "anchors",
      inputs({ log: { ...log, anchors: [{ ...batch, fromSeq: 2 }] } }),
    );
    expect(c.status).toBe("fail");
  });

  it("fails a log event edited after it was written", async () => {
    const events = log.events.map((e) =>
      e.seq === 2 ? { ...e, body: { ...e.body, deposit: "none" } } : e,
    );
    const c = await claim("log-chain", inputs({ log: { ...log, events } }));
    expect(c).toMatchObject({ status: "fail", summary: "broken at event 2" });
  });

  it("fails when an event waits for an anchor past the grace period", async () => {
    const extra = { ...log, anchors: [] };
    expect((await claim("anchor-fresh", inputs({ log: extra }))).status).toBe("pass");
    const late = () => new Date(T0.getTime() + 16 * 60_000);
    const c = await claim("anchor-fresh", inputs({ log: extra }), deps({ now: late }));
    expect(c).toMatchObject({ status: "fail", summary: "4 waiting, oldest 16 min" });
  });

  it("fails a deposit the contract no longer holds", async () => {
    chain.deposits.set(`${V4}|o/r#1|11`, {
      ...none,
      status: "forfeited",
      depositor: OWNER_A,
      amountMicroCcd: 1_000_000n,
    });
    const c = await claim("deposits");
    expect(c.status).toBe("fail");
    expect(c.problem).toContain("the contract says forfeited, the log says held");
  });

  it("accepts a held deposit returned to its depositor outside Byline", async () => {
    chain.deposits.set(`${V4}|o/r#1|11`, {
      ...none,
      status: "waived",
      depositor: OWNER_A,
      amountMicroCcd: 1_000_000n,
    });
    chain.balances.set(V4, 0n);
    const c = await claim("deposits");
    expect(c.status).toBe("pass");
    expect(c.evidence.find((e) => e.label.startsWith("o/r#1"))?.note).toContain(
      "returned to the depositor outside Byline",
    );
  });

  it("fails when the contract balance differs from the held deposits", async () => {
    chain.balances.set(V4, 3_000_000n);
    const c = await claim("deposits");
    expect(c.status).toBe("fail");
    expect(c.problem).toContain("held deposits there add up to 1 CCD");
  });

  it("checks each deposit, and each balance, in the contract it was made on", async () => {
    const c = await claim("deposits");
    expect(c.status).toBe("pass");
    const labels = c.evidence.map((e) => e.label);
    expect(labels).toContain("Balance of <13300,0>");
    expect(labels).toContain("Balance of <13255,0>");
    // The v2 refund is not found if it is looked up in the v3 contract.
    chain.deposits.set(
      `${V4}|o/r#2|${OWNER_B}`,
      chain.deposits.get(`${V2}|o/r#2|${OWNER_B}`) ?? none,
    );
    chain.deposits.delete(`${V2}|o/r#2|${OWNER_B}`);
    expect((await claim("deposits")).problem).toContain("the contract says none");
  });

  it("fails a refund whose transaction was rejected", async () => {
    chain.txs.set("rel".padEnd(64, "0"), { finalized: true, rejected: true });
    expect((await claim("deposits")).problem).toContain("the transaction was rejected");
  });

  it("fails a listed agent that is no longer active, and skips unknown badges", async () => {
    expect((await claim("agents")).summary).toBe("1 of 1 active, badges valid");
    badges[BADGE] = badgeCheck({ status: "Revoked" });
    expect((await claim("agents")).status).toBe("fail");
  });

  it("fails a hosted card whose bytes differ from the pinned hash", async () => {
    cards["7"] = `${CARD} `;
    expect((await claim("cards")).status).toBe("fail");
    delete cards["7"];
    expect((await claim("cards")).problem).toContain("Byline does not serve this card");
  });

  it("only checks cards whose URI points at this Byline", async () => {
    badges[BADGE] = badgeCheck({ agentUri: "https://elsewhere.example/card.json" });
    expect(await claim("cards")).toMatchObject({ status: "pass", summary: "no cards hosted" });
    expect(await claim("cards", inputs({ publicUrl: undefined }))).toMatchObject({
      summary: "no cards hosted",
    });
  });

  it("fails an owner proof without a finalized audit transaction", async () => {
    const { auditTx: _, ...noAudit } = proof;
    expect(
      (await claim("owner-proofs", inputs({ log: { ...log, ownerProofs: [noAudit] } }))).status,
    ).toBe("fail");
    chain.txs.delete("aud".padEnd(64, "0"));
    expect((await claim("owner-proofs")).problem).toContain("not found on chain");
  });

  it("fails a bounty whose transfer does not match the log", async () => {
    expect((await claim("bounties")).summary).toBe("1 of 1 paid, 5 EUDemo");
    chain.transfers.set("bty".padEnd(64, "0"), [
      { tokenId: "EUDemo", to: WALLET, value: 5_000_000n, decimals: 6, memo: "o/r#3" },
    ]);
    expect((await claim("bounties")).status).toBe("fail");
    chain.transfers.set("bty".padEnd(64, "0"), [
      { tokenId: "EUDemo", to: WALLET, value: 4_000_000n, decimals: 6, memo: "o/r#2" },
    ]);
    expect((await claim("bounties")).status).toBe("fail");
  });

  it("marks claims unchecked, never passed, when the chain does not answer", async () => {
    chain.hang = true;
    const r = await runProof(inputs(), deps({ timeoutMs: 20 }));
    expect(r.ok).toBe(false);
    const byId = Object.fromEntries(r.claims.map((c) => [c.id, c.status]));
    expect(byId).toMatchObject({
      anchors: "unchecked",
      deposits: "unchecked",
      "owner-proofs": "unchecked",
      bounties: "unchecked",
      "log-chain": "pass",
    });
    expect(r.claims[0]?.problem).toMatch(/^Could not check just now: Concordium did not answer/);
  });
});

describe("toUnits", () => {
  it("scales decimal amounts to a token's units", () => {
    expect(toUnits("5", 6)).toBe(5_000_000n);
    expect(toUnits("2.5", 6)).toBe(2_500_000n);
    expect(toUnits("0.0000001", 6)).toBeNull();
    expect(toUnits("-1", 6)).toBeNull();
  });
});

describe("depositsInLog", () => {
  it("reads each pull request's deposit from its verdicts and settlements", async () => {
    const { log } = await honestLog();
    const store = new Store();
    store.importLog(log);
    expect(depositsInLog(store)).toEqual([
      { key: "o/r#1", depositor: OWNER_A, agentToken: "11", contract: V4, expect: "held" },
      {
        key: "o/r#2",
        depositor: OWNER_B,
        agentToken: "12",
        contract: V2,
        expect: "released",
        tx: "rel".padEnd(64, "0"),
        amountMicroCcd: "2000000",
      },
    ]);
    store.close();
  });
});

describe("ProofRunner and its routes", () => {
  let server: Server;
  let base: string;
  let clock: number;
  let runs: number;
  let chain: FakeChain;
  let runner: ProofRunner;
  let store: Store;

  beforeEach(async () => {
    clock = 1_000_000;
    runs = 0;
    store = new Store();
    store.appendEvent({ kind: "verdict", repo: "o/r", pr: 1, headSha: "s", body: {} });
    chain = new FakeChain(new MockAnchorer());
    runner = new ProofRunner(
      () => ({
        log: { events: [], anchors: [] },
        badges: [],
        cardBytes: async () => null,
        source: "t",
      }),
      () => {
        runs++;
        return { chain, checkBadge: async () => ({ badgeValid: false, checks: {}, issues: [] }) };
      },
      { error: () => {} },
      () => clock,
    );
    const handle = proofHandler(() => store, runner);
    server = createServer(async (req, res) => {
      if (!(await handle(req, res))) res.writeHead(404).end();
    });
    await new Promise<void>((ok) => server.listen(0, ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((ok) => server.close(ok));
    store.close();
  });

  it("answers pending until the first run, then the result", async () => {
    const pending = await fetch(`${base}/api/proof`);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ pending: true, running: false });

    let open = () => {};
    chain.gate = new Promise<void>((ok) => {
      open = ok;
    });
    const run = runner.run();
    expect(runner.run()).toBe(run);
    expect(await (await fetch(`${base}/api/proof`)).json()).toMatchObject({ running: true });
    open();
    await run;
    const done = await fetch(`${base}/api/proof`);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ ok: true, total: 8, running: false });
    expect(runs).toBe(1);
  });

  it("lets a visitor recheck at most once every five minutes", async () => {
    await runner.run();
    const tooSoon = await fetch(`${base}/api/proof/recheck`, { method: "POST" });
    expect(tooSoon.status).toBe(429);
    expect(await tooSoon.json()).toMatchObject({ started: false });

    clock += RECHECK_COOLDOWN_MS;
    const ok = await fetch(`${base}/api/proof/recheck`, { method: "POST" });
    expect(ok.status).toBe(202);
    expect(runs).toBe(2);
  });

  it("serves the page with a nonce and the whole log", async () => {
    const page = await fetch(`${base}/proof`);
    const csp = page.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    const html = await page.text();
    expect(html).toContain(`nonce="${nonce}"`);
    expect(html).not.toContain("__NONCE__");

    const logRes = (await (await fetch(`${base}/api/log`)).json()) as LogExport;
    expect(logRes.events).toHaveLength(1);
    expect(logRes).toMatchObject({ anchors: [], ownerProofs: [] });
    expect((await fetch(`${base}/elsewhere`)).status).toBe(404);
  });
});
