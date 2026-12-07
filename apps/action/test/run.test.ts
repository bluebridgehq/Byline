import { type Registry, RegistryUnreachable } from "@byline/core";
import { describe, expect, it } from "vitest";
import fixture from "../../../packages/core/test/fixtures/ssh-signed-commit.json" with {
  type: "json",
};
import { type ActionInputs, runCheck } from "../src/run.ts";

const AGENT = "byline-good-agent";
const signed = {
  sha: fixture.sha,
  commit: { verification: { signature: fixture.signature, payload: fixture.payload } },
};
const unsigned = {
  sha: "b".repeat(40),
  commit: { verification: { signature: null, payload: null } },
};

function registry(overrides: Partial<Registry> = {}): Registry {
  return {
    ownerOfKey: async () => ({ owner: "4Ayv", status: "Active", proofScheme: "solana-ed25519" }),
    agentByKey: async () => ({
      tokenAddress: "JyP9UUMcDCwgk4fy8a9dH",
      tokenId: "1567",
      ownerAccount: "4Ayv",
      agentUri: "https://example.com/card.json",
      metadataHashHex: "ab".repeat(32),
      status: "Active",
    }),
    checkBadge: async () => ({ badgeValid: true, checks: { owner_matches: true }, issues: [] }),
    fetchCard: async () => ({ sha256Hex: "ab".repeat(32), githubLogin: AGENT }),
    ...overrides,
  };
}

function event(author = AGENT, association = "NONE") {
  return {
    pull_request: { number: 7, user: { login: author }, author_association: association },
    repository: { full_name: "acme/widgets" },
  };
}

function inputs(
  commits: unknown[],
  more: Partial<ActionInputs> = {},
): ActionInputs & { urls: string[] } {
  const urls: string[] = [];
  return {
    event: event(),
    token: "t0k3n",
    onUnverified: "fail",
    exemptCollaborators: true,
    registry: registry(),
    mainnet: null,
    fetch: (async (url: string, init?: RequestInit) => {
      urls.push(`${url} ${(init?.headers as Record<string, string>)?.authorization ?? ""}`);
      return new Response(JSON.stringify(commits), { status: 200 });
    }) as typeof fetch,
    urls,
    ...more,
  };
}

describe("Byline GitHub Action", () => {
  it("passes a PR signed by a verified agent and names the agent", async () => {
    const i = inputs([signed]);
    const r = await runCheck(i);
    expect(r.failed).toBe(false);
    expect(r.outcome).toBe("verified");
    expect(r.outputs).toEqual({
      verdict: "verified",
      outcome: "verified",
      badge: "JyP9UUMcDCwgk4fy8a9dH",
      token: "1567",
      network: "testnet",
    });
    expect(r.summary).toContain("## Byline: Verified agent");
    expect(r.summary).toContain(`| \`${fixture.sha.slice(0, 7)}\` | signed |`);
    expect(i.urls[0]).toBe(
      "https://api.github.com/repos/acme/widgets/pulls/7/commits?per_page=100&page=1 Bearer t0k3n",
    );
  });

  it("fails a PR with an unsigned commit, or only warns when asked to", async () => {
    const r = await runCheck(inputs([signed, unsigned]));
    expect(r.failed).toBe(true);
    expect(r.outputs.verdict).toBe("unsigned");
    expect(r.summary).toContain("## Byline: Not a verified agent");
    const warned = await runCheck(inputs([unsigned], { onUnverified: "warn" }));
    expect(warned.failed).toBe(false);
    expect(warned.outcome).toBe("enforced");
  });

  it("fails when the agent belongs to another GitHub account", async () => {
    const r = await runCheck(inputs([signed], { event: event("impostor") }));
    expect(r.failed).toBe(true);
    expect(r.outputs.verdict).toBe("author_mismatch");
  });

  it("lets collaborators through unless the exemption is off", async () => {
    const owner = event("maintainer", "OWNER");
    const r = await runCheck(inputs([unsigned], { event: owner }));
    expect(r.outcome).toBe("exempt");
    expect(r.failed).toBe(false);
    const strict = await runCheck(inputs([unsigned], { event: owner, exemptCollaborators: false }));
    expect(strict.failed).toBe(true);
  });

  it("finds an agent registered on mainnet when testnet does not know the key", async () => {
    const none = registry({ ownerOfKey: async () => null, agentByKey: async () => null });
    const main = registry({
      agentByKey: async () => ({
        tokenAddress: "Mf22oZ563NoeetRU9TVFn",
        tokenId: "3",
        ownerAccount: "4Ayv",
        agentUri: "https://example.com/card.json",
        metadataHashHex: "ab".repeat(32),
        status: "Active",
      }),
    });
    const r = await runCheck(inputs([signed], { registry: none, mainnet: main }));
    expect(r.outputs).toMatchObject({ verdict: "verified", network: "mainnet", token: "3" });
  });

  it("does not fail the job when the registry cannot be reached", async () => {
    const down = registry({
      ownerOfKey: async () => {
        throw new RegistryUnreachable("down");
      },
    });
    const r = await runCheck(inputs([signed], { registry: down }));
    expect(r.outcome).toBe("unreachable");
    expect(r.failed).toBe(false);
  });

  it("reads every page of a long PR and refuses events that are not pull requests", async () => {
    const many = Array.from({ length: 100 }, () => unsigned);
    let calls = 0;
    const r = await runCheck(
      inputs([], {
        fetch: (async () => {
          calls++;
          return new Response(JSON.stringify(calls === 1 ? many : [signed]), { status: 200 });
        }) as typeof fetch,
      }),
    );
    expect(calls).toBe(2);
    expect(r.outputs.verdict).toBe("unsigned");
    await expect(runCheck(inputs([], { event: { ref: "main" } }))).rejects.toThrow(/pull_request/);
    await expect(
      runCheck(
        inputs([], { fetch: (async () => new Response("no", { status: 404 })) as typeof fetch }),
      ),
    ).rejects.toThrow(/404/);
  });
});
