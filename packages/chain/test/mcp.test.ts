import { describe, expect, it } from "vitest";
import { ConcordiumMcpClient } from "../src/mcp.ts";

function mockFetch(handler: (body: Record<string, unknown>) => { json?: unknown; sse?: boolean }) {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const res = handler(body);
    const rpc = JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(res.json) }], isError: false },
    });
    if (res.sse) {
      return new Response(`event: message\ndata: ${rpc}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(rpc, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("ConcordiumMcpClient", () => {
  it("always passes network: testnet and parses SSE responses", async () => {
    let seenArgs: Record<string, unknown> = {};
    const client = new ConcordiumMcpClient({
      fetch: mockFetch((body) => {
        const params = body.params as { name: string; arguments: Record<string, unknown> };
        seenArgs = params.arguments;
        return {
          sse: true,
          json: {
            network: "testnet",
            byte_length: 10,
            bytes_hex: "00112233445566778899",
            contract_address: { index: 12801, subindex: 0 },
            genesis_hash: "4221332d",
          },
        };
      }),
    });

    const out = await client.buildCis8CanonicalBytes({
      concordiumAccount: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
      namespace: "byline:git-ssh",
      pubKeyHex: "AA".repeat(32),
    });

    expect(out.bytes_hex).toBe("00112233445566778899");
    expect(seenArgs.network).toBe("testnet");
    expect(seenArgs.external_namespace).toBe("byline:git-ssh");
    expect(seenArgs.external_public_key_hex).toBe("aa".repeat(32));
  });

  it("normalizes github handle into services.github in buildAgentCard", async () => {
    let seenArgs: Record<string, unknown> = {};
    const client = new ConcordiumMcpClient({
      fetch: mockFetch((body) => {
        const params = body.params as { arguments: Record<string, unknown> };
        seenArgs = params.arguments;
        return {
          json: {
            card_json: '{"name":"byline-good-agent"}',
            sha256_hex: "ab".repeat(32),
          },
        };
      }),
    });

    const card = await client.buildAgentCard({
      name: "byline-good-agent",
      description: "Demo agent",
      agentUri: "https://raw.githubusercontent.com/bluebridgehq/byline-agents/main/good-agent.json",
      ownerAccount: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
      githubLogin: "@therealjhay",
    });

    expect(card.sha256_hex).toBe("ab".repeat(32));
    expect(seenArgs.services).toEqual({ github: "https://github.com/therealjhay" });
    expect(seenArgs.network).toBe("testnet");
  });

  it("builds CIS-8004 register payload with Cis8 external_reference", async () => {
    let seenArgs: Record<string, unknown> = {};
    const client = new ConcordiumMcpClient({
      fetch: mockFetch((body) => {
        const params = body.params as { arguments: Record<string, unknown> };
        seenArgs = params.arguments;
        return {
          json: {
            network: "testnet",
            contract_address: { index: 12802, subindex: 0 },
            receive_name: "CIS-8004.register",
            parameter_hex: "00",
            suggested_energy: 30000,
          },
        };
      }),
    });

    const payload = await client.buildRegisterAgent({
      sender: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
      namespace: "byline:git-ssh",
      pubKeyHex: "11".repeat(32),
      agentUri: "https://example.com/card.json",
      metadataHashHex: "22".repeat(32),
    });

    expect(payload.contract_address).toEqual({ index: 12802, subindex: 0 });
    expect(seenArgs.network).toBe("testnet");
    expect(seenArgs.external_reference).toEqual({
      contract_address: { index: 12801, subindex: 0 },
      kind: "Cis8",
      key: {
        namespace: "byline:git-ssh",
        key_type: "ed25519",
        public_key_hex: "11".repeat(32),
      },
    });
  });

  it("rejects a GitHub value that Byline could not read back, before calling MCP", async () => {
    let called = false;
    const client = new ConcordiumMcpClient({
      fetch: mockFetch(() => {
        called = true;
        return { json: {} };
      }),
    });
    await expect(
      client.buildAgentCard({
        name: "a",
        description: "d",
        agentUri: "https://example.com/card.json",
        ownerAccount: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
        githubLogin: "https://gitlab.com/agent",
      }),
    ).rejects.toThrow(/not a GitHub login/);
    expect(called).toBe(false);
  });

  it("accepts the usual ways of writing a GitHub profile", async () => {
    let seenArgs: Record<string, unknown> = {};
    const client = new ConcordiumMcpClient({
      fetch: mockFetch((body) => {
        seenArgs = (body.params as { arguments: Record<string, unknown> }).arguments;
        return { json: { card_json: "{}", sha256_hex: "ab".repeat(32) } };
      }),
    });
    await client.buildAgentCard({
      name: "a",
      description: "d",
      agentUri: "https://example.com/card.json",
      ownerAccount: "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v",
      githubLogin: "http://www.github.com/byline-good-agent/",
    });
    expect(seenArgs.services).toEqual({ github: "https://github.com/byline-good-agent" });
  });
});
