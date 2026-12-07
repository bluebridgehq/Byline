import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventHash } from "@byline/core";

export { eventHash };

export type EventInput = {
  kind: string;
  repo: string;
  pr: number;
  headSha: string;
  body: Record<string, unknown>;
};

export type StoredEvent = EventInput & { seq: number; at: string; prevHash: string; hash: string };

/** One batch of log events whose Merkle root was posted on Concordium. */
export type AnchorRecord = {
  fromSeq: number;
  toSeq: number;
  root: string;
  headHash: string;
  txHash: string;
  at: string;
};

/** A Concordium ID proof by an agent's owner, checked against the chain. */
export type OwnerProofRecord = {
  badge: string;
  /** The account whose credential made the proof: the agent's owner when it was made. */
  account: string;
  /** What was proven, in plain words. Nothing else about the person is known. */
  proved: string[];
  issuer: string;
  credId: string;
  requestTx: string;
  /** For a business proof: what the company identity revealed. */
  business?: { legalName: string; country: string };
  /** The audit record's anchor, when it landed. */
  auditTx?: string;
  at: string;
};

export type LogExport = { events: StoredEvent[]; anchors: AnchorRecord[] };

const GENESIS = "0".repeat(64);

/**
 * SQLite storage for the app. Webhook deliveries are claimed once by id, and every decision
 * goes into a hash-chained log, so a row edited later breaks the chain.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        event TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        repo TEXT NOT NULL,
        pr INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        body TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS anchors (
        from_seq INTEGER PRIMARY KEY,
        to_seq INTEGER NOT NULL,
        root TEXT NOT NULL,
        head_hash TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_proofs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        badge TEXT NOT NULL,
        account TEXT NOT NULL,
        body TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cards (
        token_id TEXT PRIMARY KEY,
        pub_key_hex TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        body TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `);
  }

  /** Keeps an Agent Card Byline serves at /cards/<token>.json. A newer card for a token replaces it. */
  saveCard(card: { tokenId: string; pubKeyHex: string; sha256: string; body: string }): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO cards (token_id, pub_key_hex, sha256, body, at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(card.tokenId, card.pubKeyHex, card.sha256, card.body, new Date().toISOString());
  }

  card(tokenId: string): { body: string; sha256: string } | undefined {
    return this.db.prepare("SELECT body, sha256 FROM cards WHERE token_id = ?").get(tokenId) as
      | { body: string; sha256: string }
      | undefined;
  }

  /** Keeps a checked Concordium ID proof made by an agent's owner. */
  saveOwnerProof(proof: OwnerProofRecord): void {
    this.db
      .prepare("INSERT INTO owner_proofs (badge, account, body, at) VALUES (?, ?, ?, ?)")
      .run(proof.badge, proof.account, JSON.stringify(proof), proof.at);
  }

  /** The newest proof for this agent made from this account, if any. */
  ownerProof(badge: string, account: string): OwnerProofRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT body FROM owner_proofs WHERE badge = ? AND account = ? ORDER BY id DESC LIMIT 1",
      )
      .get(badge, account) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as OwnerProofRecord) : undefined;
  }

  /** The newest business this owner proved for this agent, if any. */
  ownerBusiness(badge: string, account: string): OwnerProofRecord["business"] {
    const rows = this.db
      .prepare("SELECT body FROM owner_proofs WHERE badge = ? AND account = ? ORDER BY id DESC")
      .all(badge, account) as { body: string }[];
    for (const r of rows) {
      const b = (JSON.parse(r.body) as OwnerProofRecord).business;
      if (b) return b;
    }
    return undefined;
  }

  /** Everything the owner has proved for this agent, across all their proofs. */
  ownerProved(badge: string, account: string): Set<string> {
    const rows = this.db
      .prepare("SELECT body FROM owner_proofs WHERE badge = ? AND account = ?")
      .all(badge, account) as { body: string }[];
    return new Set(rows.flatMap((r) => (JSON.parse(r.body) as OwnerProofRecord).proved));
  }

  /** The newest proof for each agent and owner account, oldest first. */
  ownerProofs(): OwnerProofRecord[] {
    const rows = this.db
      .prepare(
        "SELECT body FROM owner_proofs WHERE id IN (SELECT MAX(id) FROM owner_proofs GROUP BY badge, account) ORDER BY id",
      )
      .all() as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as OwnerProofRecord);
  }

  /** Headline numbers for the judges page. */
  stats(): {
    prsJudged: number;
    anchors: number;
    lastAnchorTx: string | null;
    ownerProofs: number;
  } {
    const one = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    const last = this.db
      .prepare("SELECT tx_hash AS tx FROM anchors ORDER BY to_seq DESC LIMIT 1")
      .get() as { tx: string } | undefined;
    return {
      prsJudged: one(
        "SELECT COUNT(DISTINCT repo || '#' || pr) AS n FROM events WHERE kind = 'verdict'",
      ),
      anchors: one("SELECT COUNT(*) AS n FROM anchors"),
      lastAnchorTx: last?.tx ?? null,
      ownerProofs: one("SELECT COUNT(DISTINCT badge) AS n FROM owner_proofs"),
    };
  }

  /** Every card Byline hosts, newest first. */
  cards(): { tokenId: string; body: string; at: string }[] {
    return this.db
      .prepare("SELECT token_id AS tokenId, body, at FROM cards ORDER BY at DESC")
      .all() as { tokenId: string; body: string; at: string }[];
  }

  /** Every agent the log mentions, with when Byline first and last saw it. */
  agentBadges(): { badge: string; firstAt: string; lastAt: string }[] {
    return this.db
      .prepare(
        `SELECT badge, MIN(at) AS firstAt, MAX(at) AS lastAt FROM (
           SELECT COALESCE(json_extract(body, '$.badge'), json_extract(body, '$.verdict.agent.badge')) AS badge, at
           FROM events
         ) WHERE badge IS NOT NULL GROUP BY badge`,
      )
      .all() as { badge: string; firstAt: string; lastAt: string }[];
  }

  /** True the first time a delivery id is seen, false for a duplicate. */
  claimDelivery(id: string, event: string): boolean {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO deliveries (id, event, received_at) VALUES (?, ?, ?)")
      .run(id, event, new Date().toISOString());
    return res.changes === 1;
  }

  /** Lets a delivery be processed again, after its processing failed. */
  releaseDelivery(id: string): void {
    this.db.prepare("DELETE FROM deliveries WHERE id = ?").run(id);
  }

  appendEvent(input: EventInput, now = new Date()): StoredEvent {
    const last = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; hash: string }
      | undefined;
    const partial = {
      ...input,
      seq: (last?.seq ?? 0) + 1,
      at: now.toISOString(),
      prevHash: last?.hash ?? GENESIS,
    };
    const event: StoredEvent = { ...partial, hash: eventHash(partial) };
    this.db
      .prepare(
        "INSERT INTO events (seq, at, kind, repo, pr, head_sha, body, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.seq,
        event.at,
        event.kind,
        event.repo,
        event.pr,
        event.headSha,
        JSON.stringify(event.body),
        event.prevHash,
        event.hash,
      );
    return event;
  }

  events(): StoredEvent[] {
    return this.select("SELECT * FROM events ORDER BY seq");
  }

  /** Every event about one PR, oldest first. */
  eventsForPr(repo: string, pr: number): StoredEvent[] {
    return this.select("SELECT * FROM events WHERE repo = ? AND pr = ? ORDER BY seq", repo, pr);
  }

  private select(sql: string, ...params: (string | number)[]): StoredEvent[] {
    const rows = this.db.prepare(sql).all(...params) as {
      seq: number;
      at: string;
      kind: string;
      repo: string;
      pr: number;
      head_sha: string;
      body: string;
      prev_hash: string;
      hash: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      at: r.at,
      kind: r.kind,
      repo: r.repo,
      pr: r.pr,
      headSha: r.head_sha,
      body: JSON.parse(r.body) as Record<string, unknown>,
      prevHash: r.prev_hash,
      hash: r.hash,
    }));
  }

  /** The most recent verdict Byline gave a PR, if any. */
  latestVerdict(repo: string, pr: number): StoredEvent | undefined {
    return this.eventsForPr(repo, pr)
      .filter((e) => e.kind === "verdict")
      .at(-1);
  }

  /** Whether an agent has any event of this kind (e.g. "merged", "spam") in any repo. */
  agentHas(kind: "merged" | "spam", badge: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM events WHERE kind = ? AND json_extract(body, '$.badge') = ? LIMIT 1")
      .get(kind, badge);
    return row !== undefined;
  }

  /** Every event about one agent, oldest first: its verdicts, merges, refunds and spam flags. */
  eventsForBadge(badge: string): StoredEvent[] {
    const seqs = new Set(
      (
        this.db
          .prepare(
            "SELECT seq FROM events WHERE json_extract(body, '$.badge') = ? OR json_extract(body, '$.verdict.agent.badge') = ?",
          )
          .all(badge, badge) as { seq: number }[]
      ).map((r) => r.seq),
    );
    return this.events().filter((e) => seqs.has(e.seq));
  }

  /** Events after the last anchored batch, oldest first. */
  unanchoredEvents(): StoredEvent[] {
    const last = this.anchors().at(-1)?.toSeq ?? 0;
    return this.select("SELECT * FROM events WHERE seq > ? ORDER BY seq", last);
  }

  /** Events in one seq range, oldest first. */
  eventRange(fromSeq: number, toSeq: number): StoredEvent[] {
    return this.select(
      "SELECT * FROM events WHERE seq BETWEEN ? AND ? ORDER BY seq",
      fromSeq,
      toSeq,
    );
  }

  recordAnchor(a: Omit<AnchorRecord, "at">, now = new Date()): AnchorRecord {
    const record = { ...a, at: now.toISOString() };
    this.db
      .prepare(
        "INSERT INTO anchors (from_seq, to_seq, root, head_hash, tx_hash, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(a.fromSeq, a.toSeq, a.root, a.headHash, a.txHash, record.at);
    return record;
  }

  anchors(): AnchorRecord[] {
    const rows = this.db.prepare("SELECT * FROM anchors ORDER BY from_seq").all() as {
      from_seq: number;
      to_seq: number;
      root: string;
      head_hash: string;
      tx_hash: string;
      at: string;
    }[];
    return rows.map((r) => ({
      fromSeq: r.from_seq,
      toSeq: r.to_seq,
      root: r.root,
      headHash: r.head_hash,
      txHash: r.tx_hash,
      at: r.at,
    }));
  }

  /** The whole log and its anchors, for anyone to check without the app. */
  exportLog(): LogExport {
    return { events: this.events(), anchors: this.anchors() };
  }

  /**
   * Loads an exported log as is, hashes included, into an empty store. Nothing is recomputed, so
   * verifyChain and the anchor checks catch any row edited after the export.
   */
  importLog(log: LogExport): void {
    if (this.head()) throw new Error("importLog needs an empty store");
    const insert = this.db.prepare(
      "INSERT INTO events (seq, at, kind, repo, pr, head_sha, body, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const e of log.events) {
      insert.run(
        e.seq,
        e.at,
        e.kind,
        e.repo,
        e.pr,
        e.headSha,
        JSON.stringify(e.body),
        e.prevHash,
        e.hash,
      );
    }
    for (const a of log.anchors) this.recordAnchor(a, new Date(a.at));
  }

  /** Hash of the newest event, which commits to the whole log. */
  head(): { seq: number; hash: string } | undefined {
    return this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; hash: string }
      | undefined;
  }

  /** Recomputes the whole chain. Returns the seq of the first broken event, or null if intact. */
  verifyChain(): number | null {
    let prev = GENESIS;
    for (const e of this.events()) {
      const { hash, ...rest } = e;
      if (e.prevHash !== prev || eventHash(rest) !== hash) return e.seq;
      prev = hash;
    }
    return null;
  }

  close(): void {
    this.db.close();
  }
}

/** Opens the store and, when it is empty and a seed log is given, starts it from that log. */
export function openStore(path: string, seedLog?: string): Store {
  const store = new Store(path);
  if (seedLog && !store.head()) store.importLog(JSON.parse(readFileSync(seedLog, "utf8")));
  return store;
}
