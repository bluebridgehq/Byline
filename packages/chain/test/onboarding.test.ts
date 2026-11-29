import type { AgentRecord, Registry } from "@byline/core";
import { describe, expect, it } from "vitest";
import type { ConcordiumMcpClient } from "../src/mcp.ts";
import { registerAgentOnChain } from "../src/onboarding.ts";
import type { LoadedWallet } from "../src/submit.ts";

const wallet = { address: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v" } as LoadedWallet;

const registryWith = (agent: AgentRecord | null): Registry => ({
  ownerOfKey: async () => null,
  agentByKey: async () => agent,
  checkBadge: async () => ({ badgeValid: false, checks: {}, issues: [] }),
  fetchCard: async () => ({ sha256Hex: "" }),
});

describe("registerAgentOnChain", () => {
  it("refuses to mint a second agent for a key that already has one", async () => {
    let built = false;
    const mcp = {
      buildRegisterAgent: async () => {
        built = true;
        throw new Error("should not be called");
      },
    } as unknown as ConcordiumMcpClient;
    const existing: AgentRecord = {
      tokenAddress: "JyP9UUMcDCwgk4fy8a9dH",
      tokenId: "1567",
      ownerAccount: wallet.address,
      agentUri: null,
      metadataHashHex: null,
      status: "Active",
    };

    await expect(
      registerAgentOnChain({
        wallet,
        pubKeyHex: "18".repeat(32),
        mcp,
        registry: registryWith(existing),
      }),
    ).rejects.toThrow(/already registered as agent token_id=1567.*--repin/);
    expect(built).toBe(false);
  });
});
