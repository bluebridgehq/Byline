import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Registry } from "@byline/core";
import type { Store } from "./store.ts";

const MAX_BODY = 32 * 1024;
const PUB_KEY = /^[0-9a-f]{64}$/;

export const cardUri = (publicUrl: string, tokenId: string) =>
  `${publicUrl.replace(/\/$/, "")}/cards/${tokenId}.json`;

/** A request Byline turns down, with the HTTP status to answer it with. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Stores an Agent Card to serve at its token's URI, but only the exact bytes the owner pinned on
 * chain: the token's agent URI must point here and its metadata hash must be this card's sha256.
 * So Byline can host the card without being trusted with it.
 */
export async function acceptCard(
  registry: Registry,
  store: Store,
  publicUrl: string,
  input: { pubKeyHex?: unknown; cardJson?: unknown },
): Promise<{ tokenId: string; uri: string; sha256: string }> {
  const pubKeyHex = String(input.pubKeyHex ?? "").toLowerCase();
  if (!PUB_KEY.test(pubKeyHex)) throw new Refused(400, "pubKeyHex must be 64 hex characters");
  if (typeof input.cardJson !== "string" || !input.cardJson) {
    throw new Refused(400, "cardJson must be the card's JSON text");
  }
  try {
    JSON.parse(input.cardJson);
  } catch {
    throw new Refused(400, "cardJson is not valid JSON");
  }

  const agent = await registry.agentByKey(pubKeyHex);
  if (!agent) throw new Refused(404, "no agent is registered for this key yet");
  const uri = cardUri(publicUrl, agent.tokenId);
  if (agent.agentUri !== uri) {
    throw new Refused(
      409,
      `the agent's card URI on chain is ${agent.agentUri ?? "not set"}, not ${uri}. Pin it first`,
    );
  }
  const sha256 = createHash("sha256").update(input.cardJson, "utf8").digest("hex");
  if (agent.metadataHashHex !== sha256) {
    throw new Refused(409, "this card's sha256 does not match the hash pinned on chain");
  }
  store.saveCard({ tokenId: agent.tokenId, pubKeyHex, sha256, body: input.cardJson });
  return { tokenId: agent.tokenId, uri, sha256 };
}

export async function readJson(
  req: IncomingMessage,
  maxBytes = MAX_BODY,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Refused(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new Refused(400, "request body must be a JSON object");
}

export function sendJson(res: ServerResponse, status: number, body: unknown): true {
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
  return true;
}

/** Answers a failed request: a Refused with its own status, anything else as a 502 from upstream. */
export function sendError(res: ServerResponse, err: unknown): true {
  if (err instanceof Refused) return sendJson(res, err.status, { error: err.message });
  return sendJson(res, 502, { error: `upstream failed: ${(err as Error).message}` });
}

/**
 * GET  /cards/<token>.json   an Agent Card, byte for byte as pinned on chain
 * POST /api/cards            { pubKeyHex, cardJson }: host a card that matches the chain
 */
export function cardsHandler(
  getStore: () => Store,
  getRegistry: () => Registry,
  publicUrl: string,
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const m = /^\/cards\/(\d+)\.json$/.exec(path);
    if (m && req.method === "GET") {
      const card = getStore().card(m[1] ?? "");
      if (!card) return sendJson(res, 404, { error: "Byline hosts no card for this token" });
      res
        .writeHead(200, {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "cache-control": "no-cache",
          etag: `"${card.sha256}"`,
        })
        .end(card.body);
      return true;
    }
    if (path === "/api/cards" && req.method === "POST") {
      try {
        const body = await readJson(req);
        return sendJson(res, 200, await acceptCard(getRegistry(), getStore(), publicUrl, body));
      } catch (err) {
        return sendError(res, err);
      }
    }
    return false;
  };
}
