import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentRecord, Registry } from "@byline/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptCard, cardsHandler, cardUri } from "../src/cards.ts";
import { Store } from "../src/store.ts";

const PUBLIC = "https://byline.example";
const KEY = "ab".repeat(32);
const CARD = '{"name":"My agent","github":"my-agent"}';
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function registryWith(agent: Partial<AgentRecord> | null): Registry {
  return {
    agentByKey: async () =>
      agent && {
        tokenAddress: "x",
        tokenId: "1700",
        ownerAccount: "owner",
        agentUri: cardUri(PUBLIC, "1700"),
        metadataHashHex: sha(CARD),
        status: "active",
        ...agent,
      },
    ownerOfKey: async () => null,
    checkBadge: async () => ({ badgeValid: false, checks: {}, issues: [] }),
    fetchCard: async () => ({ sha256Hex: "" }),
  };
}

describe("acceptCard", () => {
  it("hosts a card whose URI and hash are pinned on chain", async () => {
    const store = new Store();
    const res = await acceptCard(registryWith({}), store, PUBLIC, {
      pubKeyHex: KEY,
      cardJson: CARD,
    });
    expect(res).toEqual({ tokenId: "1700", uri: `${PUBLIC}/cards/1700.json`, sha256: sha(CARD) });
    expect(store.card("1700")?.body).toBe(CARD);
  });

  it("refuses a card that is not the one pinned on chain", async () => {
    const store = new Store();
    const edited = CARD.replace("My agent", "Someone else");
    await expect(
      acceptCard(registryWith({}), store, PUBLIC, { pubKeyHex: KEY, cardJson: edited }),
    ).rejects.toMatchObject({ status: 409, message: /sha256 does not match/ });
    expect(store.card("1700")).toBeUndefined();
  });

  it("refuses when the token points somewhere else, or the key has no agent", async () => {
    const store = new Store();
    await expect(
      acceptCard(registryWith({ agentUri: "https://other.example/card.json" }), store, PUBLIC, {
        pubKeyHex: KEY,
        cardJson: CARD,
      }),
    ).rejects.toMatchObject({ status: 409, message: /Pin it first/ });
    await expect(
      acceptCard(registryWith(null), store, PUBLIC, { pubKeyHex: KEY, cardJson: CARD }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      acceptCard(registryWith({}), store, PUBLIC, { pubKeyHex: "nope", cardJson: CARD }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("cardsHandler", () => {
  const store = new Store();
  const handle = cardsHandler(
    () => store,
    () => registryWith({}),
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

  it("serves the exact bytes it accepted", async () => {
    expect((await fetch(`${base}/cards/1700.json`)).status).toBe(404);
    const post = await fetch(`${base}/api/cards`, {
      method: "POST",
      body: JSON.stringify({ pubKeyHex: KEY, cardJson: CARD }),
    });
    expect(post.status).toBe(200);
    const got = await fetch(`${base}/cards/1700.json`);
    expect(got.status).toBe(200);
    expect(sha(await got.text())).toBe(sha(CARD));
  });

  it("answers a bad request with a reason", async () => {
    const res = await fetch(`${base}/api/cards`, { method: "POST", body: "not json" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "request body must be a JSON object" });
  });
});
