import type { IncomingMessage, ServerResponse } from "node:http";
import { type Registry, RegistryUnreachable } from "@byline/core";
import { beforeEach, describe, expect, it } from "vitest";
import { agentStanding, standingHandler, verifyAgent } from "../src/standing.ts";
import { Store } from "../src/store.ts";

const BADGE = "JyP9UUMcDCwgk4fy8a9dH";
const agent = {
  pubKeyHex: "18".repeat(32),
  ownerAccount: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
  badge: BADGE,
  tokenId: "1567",
  githubLogin: "byline-good-agent",
  checks: {},
};

function seed(store: Store) {
  const verdict = (repo: string, pr: number, outcome = "verified") =>
    store.appendEvent({
      kind: "verdict",
      repo,
      pr,
      headSha: `sha${pr}`,
      body: { verdict: { kind: "verified", agent }, outcome, conclusion: "success" },
    });
  verdict("bluebridgehq/byline-demo", 2);
  store.appendEvent({
    kind: "merged",
    repo: "bluebridgehq/byline-demo",
    pr: 2,
    headSha: "sha2",
    body: { badge: BADGE },
  });
  store.appendEvent({
    kind: "released",
    repo: "bluebridgehq/byline-demo",
    pr: 2,
    headSha: "sha2",
    body: { badge: BADGE, txHash: "aa".repeat(32), amountMicroCcd: "10000000" },
  });
  verdict("other/repo", 5);
  store.appendEvent({
    kind: "spam",
    repo: "other/repo",
    pr: 5,
    headSha: "sha5",
    body: { badge: BADGE, by: "maintainer", txHash: "bb".repeat(32) },
  });
  // Another agent's PR must not show up.
  store.appendEvent({
    kind: "verdict",
    repo: "bluebridgehq/byline-demo",
    pr: 9,
    headSha: "sha9",
    body: { verdict: { kind: "verified", agent: { ...agent, badge: "JyP9X5PpNatg3zfjCcn3S" } } },
  });
}

describe("agentStanding", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store();
    seed(store);
  });

  it("sums up an agent across repos from the log", () => {
    const s = agentStanding(store, BADGE);
    expect(s).toMatchObject({
      badge: BADGE,
      tokenId: "1567",
      githubLogin: "byline-good-agent",
      totals: { prs: 2, repos: 2, verified: 2, merged: 1, spam: 1, refunded: 1, forfeited: 1 },
      log: { length: 6, intact: true },
      anchors: { status: "not_anchored_yet" },
    });
    expect(s?.prs.find((p) => p.pr === 2)).toMatchObject({
      url: "https://github.com/bluebridgehq/byline-demo/pull/2",
      merged: true,
      deposit: { status: "refunded", txHash: "aa".repeat(32), amountMicroCcd: "10000000" },
    });
    expect(s?.prs.find((p) => p.pr === 5)?.deposit).toEqual({
      status: "forfeited",
      txHash: "bb".repeat(32),
    });
    expect(s?.timeline.map((t) => t.kind)).toEqual([
      "verdict",
      "merged",
      "released",
      "verdict",
      "spam",
    ]);
    expect(s?.timeline.every((t) => /^[0-9a-f]{64}$/.test(t.hash))).toBe(true);
  });

  it("shows the Vouch PR Byline opened for the agent", () => {
    store.appendEvent({
      kind: "vouch_pr",
      repo: "bluebridgehq/byline-demo",
      pr: 2,
      headSha: "sha2",
      body: { badge: BADGE, login: "byline-good-agent", vouchPr: 7, url: "u" },
    });
    expect(agentStanding(store, BADGE)?.timeline.at(-1)).toMatchObject({
      kind: "vouch_pr",
      vouchPr: 7,
    });
  });

  it("returns null for an agent Byline has never seen", () => {
    expect(agentStanding(store, "JyP9Vd7jebVDAPNaAPM7W")).toBeNull();
  });
});

describe("verifyAgent", () => {
  const registry = (badgeValid: boolean | "down"): Registry => ({
    ownerOfKey: async () => null,
    agentByKey: async () => null,
    fetchCard: async () => ({ sha256Hex: "" }),
    checkBadge: async () => {
      if (badgeValid === "down") throw new RegistryUnreachable("timeout");
      return { badgeValid, checks: {}, issues: badgeValid ? [] : ["card hash mismatch"] };
    },
  });

  it("re-checks the badge live and re-hashes the log", async () => {
    const store = new Store();
    seed(store);
    expect(await verifyAgent(store, registry(true), BADGE)).toMatchObject({
      registry: { reachable: true, badgeValid: true, issues: [] },
      log: { intact: true },
    });
    expect((await verifyAgent(store, registry(false), BADGE)).registry).toMatchObject({
      badgeValid: false,
      issues: ["card hash mismatch"],
    });
  });

  it("says when the registry cannot be reached instead of failing", async () => {
    const store = new Store();
    seed(store);
    expect((await verifyAgent(store, registry("down"), BADGE)).registry).toEqual({
      reachable: false,
      reason: "timeout",
    });
  });
});

describe("standingHandler", () => {
  const call = async (url: string, method = "GET") => {
    const store = new Store();
    seed(store);
    const registry: Registry = {
      ownerOfKey: async () => null,
      agentByKey: async () => null,
      fetchCard: async () => ({ sha256Hex: "" }),
      checkBadge: async () => ({ badgeValid: true, checks: {}, issues: [] }),
    };
    const out: { status?: number; headers?: Record<string, string>; body?: string } = {};
    const res = {
      writeHead(status: number, headers: Record<string, string>) {
        out.status = status;
        out.headers = headers;
        return this;
      },
      end(body: string) {
        out.body = body;
      },
    } as unknown as ServerResponse;
    const handled = await standingHandler(
      () => store,
      () => registry,
    )({ method, url } as IncomingMessage, res);
    return {
      handled,
      ...out,
      json:
        out.headers?.["content-type"]?.startsWith("application/json") && out.body
          ? JSON.parse(out.body)
          : undefined,
    };
  };

  it("serves an agent's standing as public JSON", async () => {
    const r = await call(`/api/agents/${BADGE}`);
    expect(r.handled).toBe(true);
    expect(r.status).toBe(200);
    expect(r.headers?.["access-control-allow-origin"]).toBe("*");
    expect(r.json.totals.merged).toBe(1);
  });

  it("serves the live verification", async () => {
    const r = await call(`/api/agents/${BADGE}/verify?x=1`);
    expect(r.status).toBe(200);
    expect(r.json.registry.badgeValid).toBe(true);
  });

  it("answers 404 for an unknown agent and 400 for junk", async () => {
    expect((await call("/api/agents/JyP9Vd7jebVDAPNaAPM7W")).status).toBe(404);
    expect((await call("/api/agents/not_a_badge!")).status).toBe(400);
  });

  it("serves the standing page with a fresh nonce in a strict CSP", async () => {
    const a = await call(`/a/${BADGE}`);
    const b = await call(`/a/${BADGE}/`);
    expect(a.status).toBe(200);
    expect(a.headers?.["content-type"]).toMatch(/^text\/html/);
    const csp = a.headers?.["content-security-policy"] ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(a.body).toContain(`<script nonce="${nonce}">`);
    expect(a.body).not.toContain("__NONCE__");
    expect(b.headers?.["content-security-policy"]).not.toBe(csp);
  });

  it("leaves other routes and methods to Probot", async () => {
    expect((await call("/api/github/webhooks")).handled).toBe(false);
    expect((await call(`/api/agents/${BADGE}`, "POST")).handled).toBe(false);
    expect((await call("/ping")).handled).toBe(false);
  });
});
