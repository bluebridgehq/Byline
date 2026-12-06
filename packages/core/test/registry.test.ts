import { describe, expect, it } from "vitest";
import {
  agentWalletFromCard,
  cardDetails,
  githubLoginFromCard,
  NetworkRegistry,
  networkOfBadge,
  normalizeGithubLogin,
  parseBadge,
  type Registry,
  RegistryClient,
  RegistryUnreachable,
  registryConfigFromEnv,
  TESTNET,
} from "../src/registry.ts";
import { fakeFetch, fixture, fixtureJson, mcpResult } from "./helpers.ts";

const KEY = "9125d2b7c75a89806009aae75446829b59e8b22507b5f365a132bbcd7cc0417d";
const client = (fn: typeof fetch) => new RegistryClient({ ...TESTNET, fetch: fn });

describe("RegistryClient.ownerOfKey", () => {
  it("parses a real CIS-8 registration and always asks testnet", async () => {
    const f = fakeFetch(() => mcpResult(fixtureJson("owner-of-key.json")));
    const reg = await client(f.fn).ownerOfKey(KEY.toUpperCase());

    expect(reg).toEqual({
      owner: "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK",
      status: "Active",
      proofScheme: "solana-ed25519",
    });
    expect(f.calls[0]?.tool).toBe("owner_of_key");
    expect(f.calls[0]?.args).toEqual({
      network: "testnet",
      external_key: { namespace: "byline:git-ssh", key_type: "ed25519", public_key_hex: KEY },
    });
  });

  it("returns null for a key nobody bound", async () => {
    const f = fakeFetch(() => mcpResult(null));
    expect(await client(f.fn).ownerOfKey(KEY)).toBeNull();
  });
});

describe("RegistryClient.agentByKey", () => {
  it("looks the agent up by its Cis8 external reference", async () => {
    const f = fakeFetch(() => mcpResult(fixtureJson("agent-by-external-reference.json")));
    const agent = await client(f.fn).agentByKey(KEY);

    expect(agent).toMatchObject({
      tokenAddress: "JyP9X5PpNatg3zfjCcn3S",
      tokenId: "1449",
      ownerAccount: "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK",
      status: "Active",
    });
    expect(f.calls[0]?.args?.external_reference).toEqual({
      contract_address: { index: 12801, subindex: 0 },
      kind: "Cis8",
      key: { namespace: "byline:git-ssh", key_type: "ed25519", public_key_hex: KEY },
    });
  });

  it("handles a response sent as server sent events", async () => {
    const body = `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "null" }] },
    })}\n\n`;
    const f = fakeFetch(
      () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await client(f.fn).agentByKey(KEY)).toBeNull();
  });
});

describe("RegistryClient.checkBadge", () => {
  it("reads a valid badge", async () => {
    const f = fakeFetch(() => Response.json(fixtureJson("check-badge-valid.json")));
    const res = await client(f.fn).checkBadge("JyP9Vd7jebVDAPNaAPM7W");

    expect(res.badgeValid).toBe(true);
    expect(res.issues).toEqual([]);
    expect(res.checks.owner_matches).toBe(true);
    expect(res.agent).toEqual({
      tokenId: "1372",
      ownerAccount: "3h1jzjv3RZTfyhhMGCtNdPpFV4nV9kHg9MPGmYDKcNgAs5SeST",
      status: "Active",
      agentUri:
        "https://www.bothire.io/agents/571bb4a9-e32a-423a-961e-2b61e209e111/agent-card.json",
      metadataHashHex: "6ff7200c4b7f9299ef426830533bde714da03086141327744424c066c5e7155d",
    });
    expect(f.calls[0]?.url).toBe(
      "https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9Vd7jebVDAPNaAPM7W?network=testnet",
    );
  });

  it("passes on the registry's reasons when a card host is down", async () => {
    const f = fakeFetch(() => Response.json(fixtureJson("check-badge-card-down.json")));
    const res = await client(f.fn).checkBadge("JyP9X5PpNatg3zfjCcn3S");
    expect(res.badgeValid).toBe(false);
    expect(res.checks.card_fetched).toBe(false);
    expect(res.issues[0]).toMatch(/could not fetch card/);
  });
});

describe("RegistryClient.fetchCard", () => {
  it("hashes the exact bytes served and reads what a person needs from the card", async () => {
    const meta = fixtureJson<{ metadata_hash_hex: string }>("agent-card.meta.json");
    const f = fakeFetch(() => new Response(fixture("agent-card.json")));
    const card = await client(f.fn).fetchCard("https://example.com/card.json");
    expect(card).toEqual({
      sha256Hex: meta.metadata_hash_hex,
      name: "byline-good-agent",
      description: "Byline demo agent",
      version: "1.0.0",
      githubLogin: "byline-good-agent",
      agentWallet: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{50}$/),
      badge: "JyP9X5PpNatg3zfjCcn3S",
    });
  });

  it("still hashes a card that is not JSON", async () => {
    const f = fakeFetch(() => new Response("not json"));
    const card = await client(f.fn).fetchCard("https://example.com/card.json");
    expect(card.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
    expect(card.githubLogin).toBeUndefined();
  });
});

describe("cardDetails", () => {
  it("keeps well formed fields and drops the rest", () => {
    const key = "ab".repeat(32);
    expect(
      cardDetails({
        name: "  Docs helper ",
        description: 42,
        capabilities: {
          extensions: [
            {
              uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
              params: {
                tokenAddress: "ccd:x/cis-2:JyP9YSCjpdgazGZyjhnnX",
                externalReference: { identifier: key.toUpperCase() },
                services: { github: "https://github.com/docs-bot" },
              },
            },
          ],
        },
      }),
    ).toEqual({
      name: "Docs helper",
      githubLogin: "docs-bot",
      pubKeyHex: key,
      badge: "JyP9YSCjpdgazGZyjhnnX",
    });
    expect(cardDetails("not a card")).toEqual({});
  });
});

describe("failures are reported as unreachable", () => {
  it("rate limiting carries Retry-After", async () => {
    const f = fakeFetch(
      () => new Response("{}", { status: 429, headers: { "retry-after": "12" } }),
    );
    const err = await client(f.fn)
      .checkBadge("x")
      .catch((e) => e);
    expect(err).toBeInstanceOf(RegistryUnreachable);
    expect(err.retryAfterSec).toBe(12);
  });

  it.each([
    ["server error", () => new Response("oops", { status: 502 })],
    ["tool error", () => mcpResult("boom", true)],
    ["rpc error", () => Response.json({ jsonrpc: "2.0", id: 1, error: { message: "nope" } })],
    ["garbage body", () => new Response("<html>")],
    [
      "network failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("%s", async (_, handler) => {
    const f = fakeFetch(handler);
    await expect(client(f.fn).ownerOfKey(KEY)).rejects.toBeInstanceOf(RegistryUnreachable);
  });

  it("a slow registry times out", async () => {
    const slow = ((_: unknown, init?: RequestInit) =>
      new Promise((_r, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const c = new RegistryClient({ ...TESTNET, timeoutMs: 20, fetch: slow });
    await expect(c.ownerOfKey(KEY)).rejects.toBeInstanceOf(RegistryUnreachable);
  });
});

describe("githubLoginFromCard", () => {
  const card = (github: unknown) => ({
    capabilities: {
      extensions: [
        {
          uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
          params: { services: { github } },
        },
      ],
    },
  });

  it("accepts a profile URL or a bare login", () => {
    expect(githubLoginFromCard(card("https://github.com/some-agent"))).toBe("some-agent");
    expect(githubLoginFromCard(card("some-agent"))).toBe("some-agent");
  });

  it("reads the legacy top level concordium block", () => {
    expect(githubLoginFromCard({ concordium: { services: { github: "legacy" } } })).toBe("legacy");
  });

  it("rejects anything that is not a GitHub login", () => {
    expect(githubLoginFromCard(card("https://evil.example/x"))).toBeUndefined();
    expect(githubLoginFromCard(card(42))).toBeUndefined();
    expect(githubLoginFromCard({})).toBeUndefined();
    expect(githubLoginFromCard(null)).toBeUndefined();
  });
});

describe("normalizeGithubLogin", () => {
  it.each([
    ["byline-good-agent", "byline-good-agent"],
    ["@byline-good-agent", "byline-good-agent"],
    ["https://github.com/byline-good-agent", "byline-good-agent"],
    ["http://www.github.com/byline-good-agent/", "byline-good-agent"],
    ["github.com/byline-good-agent", "byline-good-agent"],
  ])("reads %s", (raw, login) => {
    expect(normalizeGithubLogin(raw)).toBe(login);
  });

  it.each(["https://gitlab.com/x", "has space", "-leading-dash", "a".repeat(40), ""])(
    "rejects %s",
    (raw) => {
      expect(normalizeGithubLogin(raw)).toBeUndefined();
    },
  );
});

describe("registryConfigFromEnv", () => {
  it("reads the values from .env.example", () => {
    const cfg = registryConfigFromEnv({
      CONCORDIUM_NETWORK: "testnet",
      REGISTRY_REST_URL: "https://registry.test",
      CIS8_CONTRACT: "12801,0",
      CIS8_NAMESPACE: "byline:git-ssh",
    });
    expect(cfg).toMatchObject({
      network: "testnet",
      baseUrl: "https://registry.test",
      cis8: { index: 12801, subindex: 0 },
      namespace: "byline:git-ssh",
    });
  });

  it("falls back to testnet defaults", () => {
    expect(registryConfigFromEnv({})).toMatchObject({ network: "testnet", cis8: TESTNET.cis8 });
  });
});

describe("agentWalletFromCard", () => {
  const ADDR = "4STiUSkziZRPMAon9qNE9rnVe26tzdTb9GuUZoFB1M4mLisqZa";
  const card = (agentWallet: unknown) => ({
    capabilities: {
      extensions: [
        {
          uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
          params: { agentWallet },
        },
      ],
    },
  });

  it("reads the account from the ccd:<network>:<address> form", () => {
    expect(agentWalletFromCard(card(`ccd:4221332d34e1694168c2a0c0b3fd0f27:${ADDR}`))).toBe(ADDR);
    expect(agentWalletFromCard(card(ADDR))).toBe(ADDR);
  });

  it("ignores anything that is not an account address", () => {
    expect(agentWalletFromCard(card("ccd:x:not-an-address"))).toBeUndefined();
    expect(agentWalletFromCard(card(42))).toBeUndefined();
    expect(agentWalletFromCard({})).toBeUndefined();
  });
});

describe("badges across networks", () => {
  const TESTNET_BADGE = "JyP9VxpeoFM1HvSeQCfY9";
  const MAINNET_BADGE = "Mf22oZ563NoeetRU9TVFn";

  it("reads the registry contract and token out of the badge", () => {
    expect(parseBadge(TESTNET_BADGE)).toEqual({
      index: 12802,
      subindex: 0,
      tokenIdHex: "6e06000000000000",
    });
    expect(parseBadge(MAINNET_BADGE)).toMatchObject({ index: 10082, subindex: 0 });
    expect(networkOfBadge(TESTNET_BADGE)).toBe("testnet");
    expect(networkOfBadge(MAINNET_BADGE)).toBe("mainnet");
  });

  it("rejects a badge with a broken checksum or from another contract", () => {
    expect(parseBadge("Mf22oZ563NoeetRU9TVFm")).toBeNull();
    expect(parseBadge("0OIl")).toBeNull();
    expect(networkOfBadge("")).toBeNull();
  });

  it("sends mainnet badges to the mainnet registry and the rest home", async () => {
    const asked: string[] = [];
    const fake = (name: string): Registry => {
      const ask = <T>(what: string, answer: T) => {
        asked.push(`${name} ${what}`);
        return Promise.resolve(answer);
      };
      return {
        ownerOfKey: () => ask("key", null),
        agentByKey: () => ask("agent", null),
        checkBadge: () => ask("badge", { badgeValid: true, checks: {}, issues: [] }),
        fetchCard: () => ask("card", { sha256Hex: "" }),
      };
    };
    const r = new NetworkRegistry(fake("testnet"), fake("mainnet"));
    await r.checkBadge(MAINNET_BADGE);
    await r.checkBadge(TESTNET_BADGE);
    await r.agentByKey("ab");
    await new NetworkRegistry(fake("testnet"), null).checkBadge(MAINNET_BADGE);
    expect(asked).toEqual(["mainnet badge", "testnet badge", "testnet agent", "testnet badge"]);
  });
});
