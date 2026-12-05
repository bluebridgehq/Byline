import type { AgentRecord, KeyRegistration } from "@byline/core";
import { describe, expect, it } from "vitest";
import { runSetup, type SetupDeps } from "../src/setup.ts";

const OWNER = "4STiUSkziZRPMAon9qNE9rnVe26tzdTb9GuUZoFB1M4mLisqZa";
const URL = "https://byline.example";
const KEY = "cd".repeat(32);

/** A fake chain that remembers what was done, so a second run sees the first run's work. */
function fakeChain() {
  const chain = {
    binding: null as KeyRegistration | null,
    agent: null as AgentRecord | null,
    hosted: new Map<string, string>(),
    calls: [] as string[],
  };
  const deps: SetupDeps = {
    log: () => {},
    ask: async (q) => {
      chain.calls.push(`ask ${q}`);
      return q.startsWith("Repo") ? "" : "answer";
    },
    ensureKey: () => ({ pubKeyHex: KEY, created: false }),
    ownerOfKey: async () => chain.binding,
    agentByKey: async () => chain.agent,
    bind: async () => {
      chain.calls.push("bind");
      chain.binding = { owner: OWNER, status: "active", proofScheme: "ed25519" };
      return { txHash: "b" };
    },
    register: async () => {
      chain.calls.push("register");
      chain.agent = {
        tokenAddress: "BADGE",
        tokenId: "1700",
        ownerAccount: OWNER,
        agentUri: null,
        metadataHashHex: null,
        status: "active",
      };
      return { txHash: "r" };
    },
    buildCard: async (d) => {
      chain.calls.push(`card ${d.githubLogin}`);
      return { json: `{"login":"${d.githubLogin}"}`, sha256: `sha-${d.githubLogin}` };
    },
    pin: async (_t, uri, sha) => {
      chain.calls.push("pin");
      if (chain.agent) chain.agent = { ...chain.agent, agentUri: uri, metadataHashHex: sha };
      return { txHash: "p" };
    },
    servedCardSha: async (uri) => chain.hosted.get(uri) ?? null,
    uploadCard: async () => {
      chain.calls.push("upload");
      if (chain.agent?.agentUri)
        chain.hosted.set(chain.agent.agentUri, chain.agent.metadataHashHex ?? "");
    },
    gitSetup: () => {
      chain.calls.push("git");
    },
    checkBadge: async () => ({ badgeValid: true, issues: [] }),
    sleep: async () => {},
  };
  return { chain, deps };
}

const input = {
  account: OWNER,
  bylineUrl: URL,
  details: { name: "My agent", description: "Fixes docs", githubLogin: "my-agent" },
  repo: "/work/repo",
};

describe("byline setup", () => {
  it("does every step for a new agent, in order", async () => {
    const { chain, deps } = fakeChain();
    const res = await runSetup(input, deps);
    expect(chain.calls).toEqual(["bind", "register", "card my-agent", "pin", "upload", "git"]);
    expect(chain.agent?.agentUri).toBe(`${URL}/cards/1700.json`);
    expect(res).toEqual({ tokenId: "1700", badge: "BADGE", badgeValid: true });
  });

  it("skips everything that is already done on a second run", async () => {
    const { chain, deps } = fakeChain();
    await runSetup(input, deps);
    chain.calls = [];
    await runSetup({ ...input, details: {} }, deps);
    expect(chain.calls).toEqual(["git"]);
  });

  it("picks up where a stopped run left off, asking only for what it needs", async () => {
    const { chain, deps } = fakeChain();
    await deps.bind();
    await deps.register();
    chain.calls = [];
    await runSetup({ ...input, details: {}, repo: undefined }, deps);
    expect(chain.calls).toEqual([
      "ask Agent name: ",
      "ask What does the agent do? ",
      "ask GitHub login the agent opens PRs from: ",
      "card answer",
      "pin",
      "upload",
      "ask Repo the agent commits in (blank to skip): ",
    ]);
  });

  it("stops when the key belongs to someone else", async () => {
    const { chain, deps } = fakeChain();
    chain.binding = { owner: "someone-else", status: "active", proofScheme: "ed25519" };
    await expect(runSetup(input, deps)).rejects.toThrow(/already bound to someone-else/);
    expect(chain.calls).toEqual([]);
  });
});
