import { describe, expect, it } from "vitest";
import { decide } from "../src/decide.ts";
import {
  type AgentRecord,
  type BadgeCheck,
  type KeyRegistration,
  type Registry,
  RegistryClient,
  RegistryUnreachable,
  TESTNET,
} from "../src/registry.ts";
import type { CommitSignature } from "../src/signatures.ts";
import { fakeFetch, fixture, fixtureJson, mcpResult } from "./helpers.ts";

const KEY = "9125d2b7c75a89806009aae75446829b59e8b22507b5f365a132bbcd7cc0417d";
const OTHER_KEY = "ab".repeat(32);
const OWNER = "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK";
const CARD = fixtureJson<{ metadata_hash_hex: string; agent_uri: string }>("agent-card.meta.json");
const AUTHOR = "byline-good-agent";

const signed = (pubKeyHex = KEY, sha = "a1"): CommitSignature => ({
  sha,
  status: "valid",
  pubKeyHex,
  fingerprint: "SHA256:x",
});

const AGENT: AgentRecord = {
  tokenAddress: "JyP9X5PpNatg3zfjCcn3S",
  tokenId: "1449",
  ownerAccount: OWNER,
  agentUri: CARD.agent_uri,
  metadataHashHex: CARD.metadata_hash_hex,
  status: "Active",
};

// A registry where KEY belongs to a healthy, verified agent. Each test breaks one thing.
function world(
  over: Partial<{
    reg: KeyRegistration | null;
    agent: AgentRecord | null;
    badge: BadgeCheck;
    cardHash: string;
    githubLogin: string | undefined;
    agents: Record<string, AgentRecord>;
    fail: keyof Registry;
  }> = {},
): Registry {
  const agent = AGENT;
  const badge = fixtureJson<{ checks: Record<string, boolean> }>("check-badge-valid.json");
  const down = () => Promise.reject(new RegistryUnreachable("down"));
  const r: Registry = {
    ownerOfKey: async () =>
      "reg" in over
        ? (over.reg ?? null)
        : { owner: OWNER, status: "Active", proofScheme: "solana-ed25519" },
    agentByKey: async (k) => over.agents?.[k] ?? ("agent" in over ? (over.agent ?? null) : agent),
    checkBadge: async () => over.badge ?? { badgeValid: true, checks: badge.checks, issues: [] },
    fetchCard: async () => ({
      sha256Hex: over.cardHash ?? CARD.metadata_hash_hex,
      githubLogin: "githubLogin" in over ? over.githubLogin : AUTHOR,
    }),
  };
  if (over.fail) r[over.fail] = down;
  return r;
}

describe("decide", () => {
  it("verifies a signed PR from a registered agent", async () => {
    const v = await decide({ commits: [signed(), signed(KEY, "b2")], prAuthor: AUTHOR }, world());
    expect(v.kind).toBe("verified");
    if (v.kind !== "verified") return;
    expect(v.agent).toMatchObject({
      pubKeyHex: KEY,
      ownerAccount: OWNER,
      badge: "JyP9X5PpNatg3zfjCcn3S",
      tokenId: "1449",
      githubLogin: AUTHOR,
    });
    expect(v.agent.checks.badge_well_formed).toBe(true);
  });

  it("compares the PR author without caring about case", async () => {
    const v = await decide({ commits: [signed()], prAuthor: "Byline-Good-Agent" }, world());
    expect(v.kind).toBe("verified");
  });

  it("does not count a merge GitHub made with Update branch", async () => {
    const merge = { sha: "m1", status: "github_merge" } as const;
    const v = await decide({ commits: [signed(), merge], prAuthor: AUTHOR }, world());
    expect(v.kind).toBe("verified");
    expect(await decide({ commits: [merge], prAuthor: AUTHOR }, world())).toEqual({
      kind: "unsigned",
    });
  });

  it("calls a PR with no commits unsigned", async () => {
    expect(await decide({ commits: [], prAuthor: AUTHOR }, world())).toEqual({ kind: "unsigned" });
  });

  it.each([
    ["unsigned", { sha: "c3", status: "unsigned" }],
    ["not SSH", { sha: "c3", status: "not_ssh" }],
    ["badly signed", { sha: "c3", status: "invalid", reason: "x" }],
  ] as const)("calls a PR with one %s commit unsigned", async (_, bad) => {
    const v = await decide({ commits: [signed(), bad], prAuthor: AUTHOR }, world());
    expect(v).toEqual({ kind: "unsigned" });
  });

  it("reports a key that no agent references", async () => {
    const v = await decide(
      { commits: [signed()], prAuthor: AUTHOR },
      world({ reg: null, agent: null }),
    );
    expect(v).toEqual({ kind: "unknown_key", pubKeyHex: KEY });
  });

  it("reports a revoked agent", async () => {
    const agent = { ...AGENT, status: "Revoked" };
    const v = await decide({ commits: [signed()], prAuthor: AUTHOR }, world({ agent }));
    expect(v.kind).toBe("revoked");
  });

  it("reports an agent whose key binding was revoked after it registered", async () => {
    const v = await decide({ commits: [signed()], prAuthor: AUTHOR }, world({ reg: null }));
    expect(v.kind).toBe("revoked");
    const v2 = await decide(
      { commits: [signed()], prAuthor: AUTHOR },
      world({ reg: { owner: OWNER, status: "Revoked", proofScheme: "solana-ed25519" } }),
    );
    expect(v2.kind).toBe("revoked");
  });

  it("rejects a key that now belongs to someone else", async () => {
    const reg = {
      owner: "3h1jzjv3RZTfyhhMGCtNdPpFV4nV9kHg9MPGmYDKcNgAs5SeST",
      status: "Active",
      proofScheme: "x",
    };
    const v = await decide({ commits: [signed()], prAuthor: AUTHOR }, world({ reg }));
    expect(v).toMatchObject({
      kind: "badge_invalid",
      issues: [expect.stringMatching(/different account/)],
    });
  });

  it("passes on the registry's reasons for an invalid badge", async () => {
    const body = fixtureJson<{ checks: Record<string, boolean>; issues: { message: string }[] }>(
      "check-badge-no-badge.json",
    );
    const badge = {
      badgeValid: false,
      checks: body.checks,
      issues: body.issues.map((i) => i.message),
    };
    const v = await decide({ commits: [signed()], prAuthor: AUTHOR }, world({ badge }));
    expect(v.kind).toBe("badge_invalid");
    if (v.kind !== "badge_invalid") return;
    expect(v.issues[0]).toMatch(/no Concordium badge/);
    expect(v.agent.checks.badge_present).toBe(false);
  });

  it("rejects a card that changed after its hash was pinned", async () => {
    const v = await decide(
      { commits: [signed()], prAuthor: AUTHOR },
      world({ cardHash: "00".repeat(32) }),
    );
    expect(v).toMatchObject({ kind: "badge_invalid", issues: [expect.stringMatching(/changed/)] });
  });

  it("rejects a card with no GitHub login", async () => {
    const v = await decide(
      { commits: [signed()], prAuthor: AUTHOR },
      world({ githubLogin: undefined }),
    );
    expect(v).toMatchObject({
      kind: "badge_invalid",
      issues: [expect.stringMatching(/GitHub login/)],
    });
  });

  it("catches a PR opened by a different account than the card names", async () => {
    const v = await decide({ commits: [signed()], prAuthor: "someone-else" }, world());
    expect(v).toMatchObject({ kind: "author_mismatch", prAuthor: "someone-else" });
    if (v.kind === "author_mismatch") expect(v.agent.githubLogin).toBe(AUTHOR);
  });

  it("rejects commits signed by two different agents", async () => {
    const agents = {
      [OTHER_KEY]: { ...AGENT, tokenAddress: "JyP9Vd7jebVDAPNaAPM7W", tokenId: "1372" },
    };
    const v = await decide(
      { commits: [signed(), signed(OTHER_KEY)], prAuthor: AUTHOR },
      world({ agents }),
    );
    expect(v).toMatchObject({
      kind: "badge_invalid",
      issues: ["commits are signed by more than one agent"],
    });
  });

  it("reports the worst key when only one of two keys is registered", async () => {
    const r = world();
    const agentByKey = r.agentByKey;
    r.agentByKey = async (k) => (k === OTHER_KEY ? null : agentByKey(k));
    const v = await decide({ commits: [signed(), signed(OTHER_KEY)], prAuthor: AUTHOR }, r);
    expect(v).toEqual({ kind: "unknown_key", pubKeyHex: OTHER_KEY });
  });

  it.each(["ownerOfKey", "agentByKey", "checkBadge", "fetchCard"] as const)(
    "fails closed when %s cannot be reached",
    async (fail) => {
      const v = await decide({ commits: [signed()], prAuthor: AUTHOR }, world({ fail }));
      expect(v).toEqual({ kind: "registry_unreachable" });
    },
  );

  it("does not hide programming errors", async () => {
    const r = world();
    r.checkBadge = () => Promise.reject(new TypeError("bug"));
    await expect(decide({ commits: [signed()], prAuthor: AUTHOR }, r)).rejects.toThrow("bug");
  });
});

describe("decide with the real client and recorded testnet responses", () => {
  it("resolves a commit key all the way to a verified badge", async () => {
    const agent = {
      ...fixtureJson("agent-by-external-reference.json"),
      agent_uri: CARD.agent_uri,
      metadata_hash_hex: CARD.metadata_hash_hex,
    };
    const f = fakeFetch((call) => {
      if (call.tool === "owner_of_key") return mcpResult(fixtureJson("owner-of-key.json"));
      if (call.tool === "agent_by_external_reference") return mcpResult(agent);
      if (call.url.includes("/v1/check-badge/"))
        return Response.json(fixtureJson("check-badge-valid.json"));
      if (call.url === CARD.agent_uri) return new Response(fixture("agent-card.json"));
      return new Response("unexpected", { status: 404 });
    });

    const v = await decide(
      { commits: [signed()], prAuthor: AUTHOR },
      new RegistryClient({ ...TESTNET, fetch: f.fn }),
    );

    expect(v.kind).toBe("verified");
    expect(f.calls.map((c) => c.tool ?? new URL(c.url).pathname)).toEqual([
      "owner_of_key",
      "agent_by_external_reference",
      "/v1/check-badge/JyP9X5PpNatg3zfjCcn3S",
      "/bluebridgehq/byline-agents/main/good-agent.json",
    ]);
  });

  it("looks a key up on mainnet when no testnet agent uses it, and marks the agent", async () => {
    const commits = [signed()];
    const testnet = world({ agent: null, reg: null });
    const v = await decide({ commits, prAuthor: AUTHOR }, testnet, { mainnet: world() });
    expect(v).toMatchObject({ kind: "verified", agent: { network: "mainnet", tokenId: "1449" } });

    const nowhere = await decide({ commits, prAuthor: AUTHOR }, testnet, {
      mainnet: world({ agent: null, reg: null }),
    });
    expect(nowhere).toEqual({ kind: "unknown_key", pubKeyHex: KEY });

    const home = await decide({ commits, prAuthor: AUTHOR }, world(), { mainnet: world() });
    expect(home.kind === "verified" && home.agent.network).toBeUndefined();

    const down = await decide({ commits, prAuthor: AUTHOR }, testnet, {
      mainnet: world({ fail: "agentByKey" }),
    });
    expect(down.kind).toBe("registry_unreachable");
  });
});
