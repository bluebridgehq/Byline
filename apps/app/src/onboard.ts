import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  type ConcordiumMcpClient,
  type ContractPayload,
  DEFAULT_CIS8_NAMESPACE,
  TESTNET_CIS8_CONTRACT,
} from "@byline/chain";
import type { Registry } from "@byline/core";
import { AccountAddress } from "@concordium/web-sdk";
import { cardUri, Refused, readJson, sendError, sendJson } from "./cards.ts";
import type { Store } from "./store.ts";
import { themed } from "./theme.js";

/** The MCP calls the page needs: Concordium builds each transaction, the owner's wallet signs it. */
export type OnboardMcp = Pick<
  ConcordiumMcpClient,
  | "buildCis8CanonicalBytes"
  | "buildCis8Register"
  | "buildRegisterAgent"
  | "buildAgentCard"
  | "buildSetAgentUri"
>;

export type OnboardDeps = {
  mcp: OnboardMcp;
  /** Read fresh, never cached: the page polls it to see its own transactions land. */
  registry: Registry;
  store: Store;
  publicUrl: string;
  namespace?: string;
};

/** A contract update for the browser wallet, exactly as the MCP server built it. */
export type WalletTx = {
  contract: { index: number; subindex: number };
  receiveName: string;
  parameterHex: string;
  energy: number;
};

const PUB_KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const GITHUB = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const toTx = (p: ContractPayload): WalletTx => ({
  contract: p.contract_address,
  receiveName: p.receive_name,
  parameterHex: p.parameter_hex,
  energy: p.suggested_energy,
});

function account(v: unknown): string {
  try {
    return AccountAddress.fromBase58(String(v)).address;
  } catch {
    throw new Refused(400, "account must be a Concordium account address");
  }
}

function pubKey(v: unknown): string {
  const k = String(v ?? "").toLowerCase();
  if (!PUB_KEY.test(k)) throw new Refused(400, "pubKeyHex must be 64 hex characters");
  return k;
}

function textField(v: unknown, name: string, max: number): string {
  const s = String(v ?? "").trim();
  if (!s) throw new Refused(400, `${name} is required`);
  if (s.length > max) throw new Refused(400, `${name} is longer than ${max} characters`);
  return s;
}

/** Where this owner and key stand on chain and on Byline, so the page can resume at any step. */
export async function onboardStatus(deps: OnboardDeps, owner: string, key: string) {
  const [binding, agent] = await Promise.all([
    deps.registry.ownerOfKey(key),
    deps.registry.agentByKey(key),
  ]);
  const uri = agent ? cardUri(deps.publicUrl, agent.tokenId) : null;
  const hosted =
    !!agent &&
    agent.agentUri === uri &&
    deps.store.card(agent.tokenId)?.sha256 === agent.metadataHashHex;
  const badge = hosted && agent ? await deps.registry.checkBadge(agent.tokenAddress) : null;
  return {
    account: owner,
    pubKeyHex: key,
    boundTo: binding?.owner ?? null,
    agent: agent && {
      tokenId: agent.tokenId,
      badge: agent.tokenAddress,
      ownerAccount: agent.ownerAccount,
      agentUri: agent.agentUri,
      metadataHashHex: agent.metadataHashHex,
    },
    cardUri: uri,
    cardHosted: hosted,
    badge: badge && { valid: badge.badgeValid, issues: badge.issues },
  };
}

export async function buildBind(deps: OnboardDeps, body: Record<string, unknown>) {
  const sender = account(body.account);
  const key = pubKey(body.pubKeyHex);
  const signatureHex = String(body.signatureHex ?? "").toLowerCase();
  if (!SIGNATURE.test(signatureHex))
    throw new Refused(400, "signatureHex must be 128 hex characters");
  const bound = await deps.registry.ownerOfKey(key);
  if (bound) throw new Refused(409, `this key is already bound to ${bound.owner}`);
  const namespace = deps.namespace ?? DEFAULT_CIS8_NAMESPACE;
  return toTx(
    await deps.mcp.buildCis8Register({ sender, namespace, pubKeyHex: key, signatureHex }),
  );
}

export async function buildRegister(deps: OnboardDeps, body: Record<string, unknown>) {
  const sender = account(body.account);
  const key = pubKey(body.pubKeyHex);
  const bound = await deps.registry.ownerOfKey(key);
  if (bound?.owner !== sender) throw new Refused(409, "bind the key to this account first");
  const agent = await deps.registry.agentByKey(key);
  if (agent) throw new Refused(409, `this key is already registered as token ${agent.tokenId}`);
  return toTx(
    await deps.mcp.buildRegisterAgent({
      sender,
      cis8Contract: TESTNET_CIS8_CONTRACT,
      namespace: deps.namespace ?? DEFAULT_CIS8_NAMESPACE,
      pubKeyHex: key,
    }),
  );
}

/** Builds the Agent Card for Byline to host, and the transaction that pins its hash on chain. */
export async function buildCard(deps: OnboardDeps, body: Record<string, unknown>) {
  const owner = account(body.account);
  const key = pubKey(body.pubKeyHex);
  const name = textField(body.name, "name", 80);
  const description = textField(body.description, "description", 500);
  const githubLogin = textField(body.githubLogin, "githubLogin", 39);
  if (!GITHUB.test(githubLogin)) throw new Refused(400, `"${githubLogin}" is not a GitHub login`);
  const agent = await deps.registry.agentByKey(key);
  if (!agent) throw new Refused(409, "register the agent first");
  if (agent.ownerAccount !== owner) throw new Refused(409, "this agent belongs to another account");

  const agentUri = cardUri(deps.publicUrl, agent.tokenId);
  const card = await deps.mcp.buildAgentCard({
    name,
    description,
    agentUri,
    ownerAccount: owner,
    agentWallet: owner,
    tokenId: agent.tokenId,
    githubLogin,
    namespace: deps.namespace ?? DEFAULT_CIS8_NAMESPACE,
    pubKeyHex: key,
  });
  const pin = await deps.mcp.buildSetAgentUri({
    sender: owner,
    tokenId: agent.tokenId,
    agentUri,
    metadataHashHex: card.sha256_hex,
  });
  return { cardJson: card.card_json, sha256: card.sha256_hex, tx: toTx(pin) };
}

const PAGE = themed(readFileSync(new URL("./web/verify.html", import.meta.url), "utf8"));
let script: Promise<string> | undefined;

/** The page's script, bundled on first use with the Concordium SDK types and Ed25519. */
function verifyScript(): Promise<string> {
  script ??= import("esbuild").then(async ({ build }) => {
    const out = await build({
      entryPoints: [fileURLToPath(new URL("./web/verify.ts", import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      write: false,
      logLevel: "silent",
    });
    return out.outputFiles[0]?.text ?? "";
  });
  script.catch(() => {
    script = undefined;
  });
  return script;
}

function sendPage(res: ServerResponse): true {
  const nonce = randomBytes(16).toString("base64");
  const csp = [
    "default-src 'none'",
    // The Concordium wallet compiles WebAssembly inside the page; this allows only that, not eval.
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    "font-src https://fonts.gstatic.com",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  res
    .writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    })
    .end(PAGE.replaceAll("__NONCE__", nonce));
  return true;
}

/**
 * GET  /verify                        the Verify your agent page
 * GET  /verify/app.js                 its script
 * GET  /api/onboard/status            ?account=&pubKeyHex=  where this agent stands
 * POST /api/onboard/bind              { account, pubKeyHex, signatureHex }   CIS-8 bind tx
 * POST /api/onboard/register          { account, pubKeyHex }                 CIS-8004 register tx
 * POST /api/onboard/card              { account, pubKeyHex, name, description, githubLogin }
 * POST /api/onboard/canonical         { account, pubKeyHex }  the bytes the agent key signs to bind
 */
export function onboardHandler(getDeps: () => OnboardDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://byline.local");
    const path = url.pathname.replace(/\/$/, "") || "/";
    if (req.method === "GET" && path === "/verify") return sendPage(res);
    if (req.method === "GET" && path === "/verify/app.js") {
      try {
        const js = await verifyScript();
        res
          .writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
          })
          .end(js);
      } catch (err) {
        sendJson(res, 500, { error: `could not build the page script: ${(err as Error).message}` });
      }
      return true;
    }
    if (!path.startsWith("/api/onboard/")) return false;
    try {
      const deps = getDeps();
      if (req.method === "GET" && path === "/api/onboard/status") {
        const owner = account(url.searchParams.get("account"));
        const key = pubKey(url.searchParams.get("pubKeyHex"));
        return sendJson(res, 200, await onboardStatus(deps, owner, key));
      }
      if (req.method !== "POST") return false;
      const body = await readJson(req);
      switch (path) {
        case "/api/onboard/canonical": {
          const canonical = await deps.mcp.buildCis8CanonicalBytes({
            concordiumAccount: account(body.account),
            namespace: deps.namespace ?? DEFAULT_CIS8_NAMESPACE,
            pubKeyHex: pubKey(body.pubKeyHex),
          });
          return sendJson(res, 200, { bytesHex: canonical.bytes_hex });
        }
        case "/api/onboard/bind":
          return sendJson(res, 200, await buildBind(deps, body));
        case "/api/onboard/register":
          return sendJson(res, 200, await buildRegister(deps, body));
        case "/api/onboard/card":
          return sendJson(res, 200, await buildCard(deps, body));
        default:
          return false;
      }
    } catch (err) {
      return sendError(res, err);
    }
  };
}
