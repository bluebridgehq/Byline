import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ContractPayload } from "@byline/chain";
import type { AgentRecord, KeyRegistration, Registry } from "@byline/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardUri } from "../src/cards.ts";
import { type OnboardDeps, type OnboardMcp, onboardHandler } from "../src/onboard.ts";
import { Store } from "../src/store.ts";

const PUBLIC = "https://byline.example";
const OWNER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const KEY = "ef".repeat(32);
const SIG = "ab".repeat(64);

const payload = (receive: string): ContractPayload => ({
  network: "testnet",
  contract_address: { index: 12801, subindex: 0 },
  receive_name: receive,
  parameter_hex: "0102",
  suggested_energy: 5000,
});

function setup() {
  const chain = {
    binding: null as KeyRegistration | null,
    agent: null as AgentRecord | null,
    calls: [] as string[],
  };
  const registry: Registry = {
    ownerOfKey: async () => chain.binding,
    agentByKey: async () => chain.agent,
    checkBadge: async () => ({ badgeValid: true, checks: {}, issues: [] }),
    fetchCard: async () => ({ sha256Hex: "" }),
  };
  const mcp: OnboardMcp = {
    buildCis8CanonicalBytes: async () => ({
      network: "testnet",
      byte_length: 2,
      bytes_hex: "beef",
      contract_address: { index: 12801, subindex: 0 },
      genesis_hash: "g",
    }),
    buildCis8Register: async (p) => {
      chain.calls.push(`bind ${p.signatureHex}`);
      return payload("cis8.register");
    },
    buildRegisterAgent: async () => {
      chain.calls.push("register");
      return payload("cis8004.register");
    },
    buildAgentCard: async (c) => {
      chain.calls.push(`card ${c.agentUri} ${c.githubLogin}`);
      return { card_json: `{"github":"${c.githubLogin}"}`, sha256_hex: "c0ffee" };
    },
    buildSetAgentUri: async (p) => {
      chain.calls.push(`pin ${p.agentUri} ${p.metadataHashHex}`);
      return payload("cis8004.setAgentUri");
    },
  };
  const store = new Store();
  const deps: OnboardDeps = { mcp, registry, store, publicUrl: PUBLIC };
  return { chain, deps, store };
}

const { chain, deps, store } = setup();
const handle = onboardHandler(() => deps);
const server = createServer(async (req, res) => {
  if (!(await handle(req, res))) res.writeHead(404).end();
});
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
const me = { account: OWNER, pubKeyHex: KEY };

describe("the Verify your agent page", () => {
  it("is served with a strict content security policy", async () => {
    const res = await fetch(`${base}/verify`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval';`);
    const html = await res.text();
    expect(html).toContain('src="/verify/app.js"');
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toContain("__NONCE__");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("bundles its script for the browser", async () => {
    const res = await fetch(`${base}/verify/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    const js = await res.text();
    expect(js.length).toBeGreaterThan(10_000);
    expect(js).not.toContain("require(");
  }, 30_000);
});

describe("onboarding, step by step", () => {
  it("reports a new key as not bound, not registered", async () => {
    const res = await fetch(`${base}/api/onboard/status?account=${OWNER}&pubKeyHex=${KEY}`);
    expect(await res.json()).toMatchObject({ boundTo: null, agent: null, cardHosted: false });
  });

  it("gives the bytes to sign, then the bind transaction", async () => {
    expect(await (await post("/api/onboard/canonical", me)).json()).toEqual({ bytesHex: "beef" });
    const tx = await (await post("/api/onboard/bind", { ...me, signatureHex: SIG })).json();
    expect(tx).toEqual({
      contract: { index: 12801, subindex: 0 },
      receiveName: "cis8.register",
      parameterHex: "0102",
      energy: 5000,
    });
    expect(chain.calls).toEqual([`bind ${SIG}`]);
  });

  it("only registers a key bound to this account", async () => {
    expect((await post("/api/onboard/register", me)).status).toBe(409);
    chain.binding = { owner: OWNER, status: "active", proofScheme: "solana-ed25519" };
    expect((await post("/api/onboard/bind", { ...me, signatureHex: SIG })).status).toBe(409);
    expect((await post("/api/onboard/register", me)).status).toBe(200);
  });

  it("builds the card at Byline's URI and the pin for its hash", async () => {
    const details = { name: "Docs helper", description: "Fixes docs", githubLogin: "docs-bot" };
    expect((await post("/api/onboard/card", { ...me, ...details })).status).toBe(409);
    chain.agent = {
      tokenAddress: "BADGE",
      tokenId: "1800",
      ownerAccount: OWNER,
      agentUri: null,
      metadataHashHex: null,
      status: "active",
    };
    const res = await (await post("/api/onboard/card", { ...me, ...details })).json();
    const uri = cardUri(PUBLIC, "1800");
    expect(res).toMatchObject({ cardJson: '{"github":"docs-bot"}', sha256: "c0ffee" });
    expect(chain.calls.slice(-2)).toEqual([`card ${uri} docs-bot`, `pin ${uri} c0ffee`]);
  });

  it("reports the card hosted once the pin and the stored card agree", async () => {
    chain.agent = chain.agent && {
      ...chain.agent,
      agentUri: cardUri(PUBLIC, "1800"),
      metadataHashHex: "c0ffee",
    };
    store.saveCard({ tokenId: "1800", pubKeyHex: KEY, sha256: "c0ffee", body: "{}" });
    const res = await fetch(`${base}/api/onboard/status?account=${OWNER}&pubKeyHex=${KEY}`);
    expect(await res.json()).toMatchObject({
      boundTo: OWNER,
      agent: { tokenId: "1800", badge: "BADGE" },
      cardHosted: true,
      badge: { valid: true },
    });
  });

  it("turns down bad input with a reason", async () => {
    const bad = await post("/api/onboard/card", {
      ...me,
      name: "x",
      description: "y",
      githubLogin: "not a login",
    });
    expect(bad.status).toBe(400);
    expect((await post("/api/onboard/canonical", { account: "nope", pubKeyHex: KEY })).status).toBe(
      400,
    );
    expect((await post("/api/onboard/bind", { ...me, signatureHex: "12" })).status).toBe(400);
  });
});
