import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type AgentCard, type BadgeCheck, type Registry, RegistryUnreachable } from "@byline/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardUri } from "../src/cards.ts";
import {
  agentProfile,
  hiddenAgents,
  listAgents,
  NoSuchAgent,
  ProfileCache,
  siteHandler,
} from "../src/site.ts";
import { Store } from "../src/store.ts";

const PUBLIC = "https://byline.example";
const OWNER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const NEW_BADGE = "JyP9YSCjpdgazGZyjhnnX";
const OLD_BADGE = "JyP9VxpeoFM1HvSeQCfY9";
const KEY = "8e".repeat(32);

const cardJson = (name: string, badge: string) =>
  JSON.stringify({
    name,
    description: `${name} does things`,
    version: "1.0.0",
    capabilities: {
      extensions: [
        {
          uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
          params: {
            tokenAddress: `ccd:4221/cis-2:${badge}`,
            agentWallet: `ccd:4221:${OWNER}`,
            externalReference: { identifier: KEY },
            services: { github: `https://github.com/${name.toLowerCase().replace(/ /g, "-")}` },
          },
        },
      ],
    },
  });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const hostedCard = cardJson("Wallet test agent", NEW_BADGE);
const remoteCard = cardJson("byline agent", OLD_BADGE);

/** A registry where NEW_BADGE is token 1777 hosted by Byline and OLD_BADGE is 1646 hosted elsewhere. */
function registry(opts: { down?: boolean; cardDown?: boolean } = {}) {
  const calls = { checkBadge: 0, fetchCard: 0 };
  const agents: Record<string, BadgeCheck["agent"]> = {
    [NEW_BADGE]: {
      tokenId: "1777",
      ownerAccount: OWNER,
      status: "Active",
      agentUri: cardUri(PUBLIC, "1777"),
      metadataHashHex: sha(hostedCard),
    },
    [OLD_BADGE]: {
      tokenId: "1646",
      ownerAccount: OWNER,
      status: "Active",
      agentUri: "https://cards.example/byline-agent.json",
      metadataHashHex: "00".repeat(32),
    },
  };
  const reg: Registry = {
    ownerOfKey: async () => null,
    agentByKey: async () => null,
    checkBadge: async (badge) => {
      calls.checkBadge++;
      if (opts.down) throw new RegistryUnreachable("testnet down");
      const agent = agents[badge];
      return { badgeValid: Boolean(agent), checks: {}, issues: [], ...(agent ? { agent } : {}) };
    },
    fetchCard: async (): Promise<AgentCard> => {
      calls.fetchCard++;
      if (opts.cardDown) throw new RegistryUnreachable("cards.example: HTTP 502");
      return { sha256Hex: sha(remoteCard), name: "byline agent", githubLogin: "byline-agent" };
    },
  };
  return { reg, calls };
}

function storeWithBoth() {
  const store = new Store();
  store.saveCard({ tokenId: "1777", pubKeyHex: KEY, sha256: sha(hostedCard), body: hostedCard });
  store.appendEvent(
    {
      kind: "verdict",
      repo: "o/r",
      pr: 1,
      headSha: "a".repeat(40),
      body: { badge: OLD_BADGE, outcome: "verified" },
    },
    new Date("2026-12-01T10:00:00Z"),
  );
  return store;
}

describe("agentProfile", () => {
  it("reads a card Byline hosts from its own store, without fetching it", async () => {
    const { reg, calls } = registry();
    const p = await agentProfile(storeWithBoth(), reg, PUBLIC, NEW_BADGE, new Date(0));
    expect(p).toMatchObject({
      badge: NEW_BADGE,
      network: "testnet",
      tokenId: "1777",
      ownerAccount: OWNER,
      badgeValid: true,
      card: {
        name: "Wallet test agent",
        description: "Wallet test agent does things",
        githubLogin: "wallet-test-agent",
        agentWallet: OWNER,
        pubKeyHex: KEY,
        matchesChain: true,
        hostedHere: true,
        uri: cardUri(PUBLIC, "1777"),
      },
    });
    expect(calls.fetchCard).toBe(0);
  });

  it("fetches a card hosted elsewhere and says when it does not match the chain", async () => {
    const { reg, calls } = registry();
    const p = await agentProfile(storeWithBoth(), reg, PUBLIC, OLD_BADGE);
    expect(p.card).toMatchObject({ name: "byline agent", matchesChain: false, hostedHere: false });
    expect(calls.fetchCard).toBe(1);
  });

  it("explains a card it could not read instead of failing", async () => {
    const { reg } = registry({ cardDown: true });
    const p = await agentProfile(storeWithBoth(), reg, PUBLIC, OLD_BADGE);
    expect(p.card).toBeNull();
    expect(p.cardProblem).toMatch(/could not be read: cards.example: HTTP 502/);
  });

  it("tells a company owner from a person by the owner account's identity provider", async () => {
    const { reg } = registry();
    const run = (lookup?: (a: string) => Promise<number[]>) =>
      agentProfile(storeWithBoth(), reg, PUBLIC, OLD_BADGE, new Date(0), lookup);
    expect((await run(async () => [2])).ownerIsBusiness).toBe(true);
    expect((await run(async () => [0])).ownerIsBusiness).toBe(false);
    expect((await run(async () => [2, 0])).ownerIsBusiness).toBe(false);
    expect((await run(async () => Promise.reject(new Error("node down")))).ownerIsBusiness).toBe(
      false,
    );
    expect((await run()).ownerIsBusiness).toBe(false);
  });

  it("refuses a badge the registry does not know", async () => {
    const { reg } = registry();
    await expect(agentProfile(new Store(), reg, PUBLIC, "JyP9NoSuchAgentXXXXXX")).rejects.toThrow(
      NoSuchAgent,
    );
  });
});

describe("ProfileCache", () => {
  it("asks once within its lifetime and again after it", async () => {
    let now = 0;
    let loads = 0;
    const cache = new ProfileCache(
      async () => {
        loads++;
        return {} as never;
      },
      1000,
      () => now,
    );
    await cache.get("b");
    await cache.get("b");
    expect(loads).toBe(1);
    await cache.get("b", true);
    expect(loads).toBe(2);
    now = 5000;
    await cache.get("b");
    expect(loads).toBe(3);
  });

  it("does not keep a failure", async () => {
    let fail = true;
    const cache = new ProfileCache(async () => {
      if (fail) throw new RegistryUnreachable("down");
      return { badge: "b" } as never;
    });
    await expect(cache.get("b")).rejects.toThrow("down");
    fail = false;
    await expect(cache.get("b")).resolves.toEqual({ badge: "b" });
  });
});

describe("listAgents", () => {
  it("lists agents from the log and from hosted cards, newest first", async () => {
    const store = storeWithBoth();
    const { reg } = registry();
    const agents = await listAgents(store, (b) => agentProfile(store, reg, PUBLIC, b));
    expect(agents.map((a) => a.badge)).toEqual([NEW_BADGE, OLD_BADGE]);
    expect(agents[0]).toMatchObject({
      tokenId: "1777",
      name: "Wallet test agent",
      githubLogin: "wallet-test-agent",
      prs: 0,
      badgeValid: true,
    });
    expect(agents[1]).toMatchObject({ tokenId: "1646", prs: 1, badgeValid: true });
  });

  it("leaves out agents listed in HIDDEN_AGENTS, by token ID or badge", async () => {
    const store = storeWithBoth();
    const { reg } = registry();
    const profileOf = (b: string) => agentProfile(store, reg, PUBLIC, b);
    const hidden = hiddenAgents({ HIDDEN_AGENTS: " 1777 , " });
    expect((await listAgents(store, profileOf, hidden)).map((a) => a.badge)).toEqual([OLD_BADGE]);
    const byBadge = new Set([OLD_BADGE]);
    expect((await listAgents(store, profileOf, byBadge)).map((a) => a.badge)).toEqual([NEW_BADGE]);
    expect(hiddenAgents({}).size).toBe(0);
  });

  it("keeps the log's view when Concordium is down", async () => {
    const store = storeWithBoth();
    const { reg } = registry({ down: true });
    const agents = await listAgents(store, (b) => agentProfile(store, reg, PUBLIC, b));
    expect(agents).toHaveLength(2);
    expect(agents.every((a) => a.badgeValid === null)).toBe(true);
  });
});

describe("the site's routes", () => {
  const store = storeWithBoth();
  let down = false;
  const handle = siteHandler(
    () => store,
    () => registry({ down }).reg,
    PUBLIC,
  );
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.writeHead(404).end();
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("serves the home page with a nonce CSP and no inline styles", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    const html = await res.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toContain("__NONCE__");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("serves the judges page, its stats, and shows the video only when one is set", async () => {
    const res = await fetch(`${base}/judges`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("__NONCE__");
    expect(html).not.toContain("__DEMO_VIDEO__");
    expect(html).toContain('data-video=""');
    expect(html).not.toMatch(/\sstyle="/);

    process.env.DEMO_VIDEO_URL = "https://youtu.be/abc123";
    expect(await (await fetch(`${base}/judges`)).text()).toContain(
      'data-video="https://youtu.be/abc123"',
    );
    process.env.DEMO_VIDEO_URL = 'https://x.example/"><script>';
    expect(await (await fetch(`${base}/judges`)).text()).toContain('data-video=""');
    delete process.env.DEMO_VIDEO_URL;

    const stats = (await (await fetch(`${base}/api/stats`)).json()) as Record<string, unknown>;
    expect(stats).toEqual({ prsJudged: 1, anchors: 0, lastAnchorTx: null, ownerProofs: 0 });
  });

  it("lists agents and serves a profile", async () => {
    const list = (await (await fetch(`${base}/api/agents`)).json()) as { agents: unknown[] };
    expect(list.agents).toHaveLength(2);
    const p = (await (await fetch(`${base}/api/agents/${NEW_BADGE}/profile`)).json()) as {
      card: { name: string };
    };
    expect(p.card.name).toBe("Wallet test agent");
  });

  it("answers 400, 404 and 503 with a reason", async () => {
    expect((await fetch(`${base}/api/agents/not!a!badge/profile`)).status).toBe(400);
    expect((await fetch(`${base}/api/agents/JyP9NoSuchAgentXXXXXX/profile`)).status).toBe(404);
    down = true;
    const res = await fetch(`${base}/api/agents/${OLD_BADGE}/profile?fresh=1`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/Concordium did not answer/);
  });

  it("leaves other paths to other handlers", async () => {
    expect((await fetch(`${base}/a/${NEW_BADGE}`)).status).toBe(404);
  });
});
