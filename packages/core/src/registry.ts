import { createHash } from "node:crypto";

// Read side of the Concordium Agent Registry. owner_of_key and agent_by_external_reference
// only exist as MCP tools, check-badge is REST. The server defaults to mainnet, so every call
// names the network explicitly.

export type Network = "testnet" | "mainnet" | "devnet";

export type RegistryConfig = {
  network: Network;
  /** Host serving both /mcp and /v1/check-badge. */
  baseUrl: string;
  /** CIS-8 key registry the agent's external reference points at. */
  cis8: { index: number; subindex: number };
  /** CIS-8 namespace our git signing keys are bound under. */
  namespace: string;
  timeoutMs: number;
  fetch?: typeof fetch;
};

export const TESTNET: RegistryConfig = {
  network: "testnet",
  baseUrl: "https://agent-registry-mcp.concordium.com",
  cis8: { index: 12801, subindex: 0 },
  namespace: "byline:git-ssh",
  timeoutMs: 8000,
};

/** Concordium mainnet's registry. Byline only reads it: deposits and bounties stay on testnet. */
export const MAINNET: RegistryConfig = {
  ...TESTNET,
  network: "mainnet",
  cis8: { index: 10081, subindex: 0 },
};

/** The CIS-8004 Agent Registry contract on each network. A badge names one of them. */
export const AGENT_REGISTRY = {
  testnet: { index: 12802, subindex: 0 },
  mainnet: { index: 10082, subindex: 0 },
} as const;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Check(text: string): Buffer | null {
  let n = 0n;
  for (const ch of text) {
    const d = BASE58.indexOf(ch);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  const hex = n.toString(16);
  const body = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
  const zeros = text.length - text.replace(/^1+/, "").length;
  const bytes = Buffer.concat([Buffer.alloc(zeros), n === 0n ? Buffer.alloc(0) : body]);
  if (bytes.length < 5) return null;
  const payload = bytes.subarray(0, -4);
  const sum = createHash("sha256").update(createHash("sha256").update(payload).digest()).digest();
  return sum.subarray(0, 4).equals(bytes.subarray(-4)) ? payload : null;
}

function leb128(bytes: Buffer, at: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  for (let i = at; i < bytes.length && shift < 53; i++) {
    const b = bytes[i] as number;
    value += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [value, i + 1];
    shift += 7;
  }
  return null;
}

/** The contract and token id inside a CIS-2 token address, or null when it is not one. */
export function parseBadge(
  badge: string,
): { index: number; subindex: number; tokenIdHex: string } | null {
  const raw = base58Check(badge);
  if (raw?.[0] !== 2) return null;
  const index = leb128(raw, 1);
  const subindex = index && leb128(raw, index[1]);
  if (!index || !subindex) return null;
  return {
    index: index[0],
    subindex: subindex[0],
    tokenIdHex: raw.subarray(subindex[1]).toString("hex"),
  };
}

/** Which network's Agent Registry minted this badge, read from the badge itself. */
export function networkOfBadge(badge: string): "testnet" | "mainnet" | null {
  const p = parseBadge(badge);
  if (p?.subindex !== 0) return null;
  if (p.index === AGENT_REGISTRY.mainnet.index) return "mainnet";
  if (p.index === AGENT_REGISTRY.testnet.index) return "testnet";
  return null;
}

/**
 * Reads each badge from the network that minted it: mainnet badges from mainnet, everything
 * else from Byline's own network. Keys and cards go to Byline's own registry.
 */
export class NetworkRegistry implements Registry {
  constructor(
    readonly home: Registry,
    readonly mainnet: Registry | null,
  ) {}

  ownerOfKey(pubKeyHex: string) {
    return this.home.ownerOfKey(pubKeyHex);
  }

  agentByKey(pubKeyHex: string) {
    return this.home.agentByKey(pubKeyHex);
  }

  checkBadge(badge: string) {
    const onMainnet = this.mainnet && networkOfBadge(badge) === "mainnet";
    return (onMainnet ? (this.mainnet as Registry) : this.home).checkBadge(badge);
  }

  fetchCard(uri: string) {
    return this.home.fetchCard(uri);
  }
}

export function registryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RegistryConfig {
  const [index, subindex] = (env.CIS8_CONTRACT ?? "").split(",").map(Number);
  return {
    ...TESTNET,
    network: (env.CONCORDIUM_NETWORK as Network | undefined) ?? TESTNET.network,
    baseUrl: env.REGISTRY_REST_URL ?? TESTNET.baseUrl,
    namespace: env.CIS8_NAMESPACE ?? TESTNET.namespace,
    cis8:
      Number.isInteger(index) && Number.isInteger(subindex)
        ? { index: index as number, subindex: subindex as number }
        : TESTNET.cis8,
  };
}

/** The registry or the card host could not give a trustworthy answer. Never treat as verified. */
export class RegistryUnreachable extends Error {
  constructor(
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

export type KeyRegistration = {
  owner: string;
  status: string;
  proofScheme: string;
};

export type AgentRecord = {
  tokenAddress: string;
  tokenId: string;
  ownerAccount: string;
  agentUri: string | null;
  metadataHashHex: string | null;
  status: string;
};

export type BadgeCheck = {
  badgeValid: boolean;
  checks: Record<string, boolean | string>;
  issues: string[];
  /** The registry entry the badge resolves to, when the check found one. */
  agent?: Omit<AgentRecord, "tokenAddress">;
};

/** What a person reads on an Agent Card. Every field is optional: cards are written by owners. */
export type CardDetails = {
  name?: string;
  description?: string;
  version?: string;
  githubLogin?: string;
  /** Concordium account the agent is paid at, from the badge extension's agentWallet. */
  agentWallet?: string;
  /** The CIS-8 key the card names as the agent's external reference. */
  pubKeyHex?: string;
  /** The badge (token address) the card claims. */
  badge?: string;
};

export type AgentCard = CardDetails & { sha256Hex: string };

export interface Registry {
  ownerOfKey(pubKeyHex: string): Promise<KeyRegistration | null>;
  agentByKey(pubKeyHex: string): Promise<AgentRecord | null>;
  checkBadge(badge: string): Promise<BadgeCheck>;
  fetchCard(uri: string): Promise<AgentCard>;
}

const MAX_CARD_BYTES = 64 * 1024;
const BADGE_EXTENSION = "/concordium-badge/v1";
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export class RegistryClient implements Registry {
  private readonly fetch: typeof fetch;

  constructor(private readonly cfg: RegistryConfig = TESTNET) {
    this.fetch = cfg.fetch ?? globalThis.fetch;
  }

  private externalKey(pubKeyHex: string) {
    return {
      namespace: this.cfg.namespace,
      key_type: "ed25519",
      public_key_hex: pubKeyHex.toLowerCase(),
    };
  }

  async ownerOfKey(pubKeyHex: string): Promise<KeyRegistration | null> {
    const r = await this.tool<{ owner: string; status: string; proof_scheme: string }>(
      "owner_of_key",
      { external_key: this.externalKey(pubKeyHex) },
    );
    return r && { owner: r.owner, status: r.status, proofScheme: r.proof_scheme };
  }

  async agentByKey(pubKeyHex: string): Promise<AgentRecord | null> {
    const r = await this.tool<{
      token_address: string;
      token_id: string;
      owner_account: string;
      agent_uri?: string | null;
      metadata_hash_hex?: string | null;
      status: string;
    }>("agent_by_external_reference", {
      external_reference: {
        contract_address: this.cfg.cis8,
        kind: "Cis8",
        key: this.externalKey(pubKeyHex),
      },
    });
    return (
      r && {
        tokenAddress: r.token_address,
        tokenId: String(r.token_id),
        ownerAccount: r.owner_account,
        agentUri: r.agent_uri ?? null,
        metadataHashHex: r.metadata_hash_hex?.toLowerCase() ?? null,
        status: r.status,
      }
    );
  }

  async checkBadge(badge: string): Promise<BadgeCheck> {
    const url = `${this.cfg.baseUrl}/v1/check-badge/${encodeURIComponent(badge)}?network=${this.cfg.network}`;
    const res = await this.request(url, { headers: { accept: "application/json" } });
    const body = (await res.json()) as {
      badge_valid?: boolean;
      checks?: Record<string, boolean | string>;
      issues?: { message?: string }[];
      token_id?: number | string;
      on_chain?: {
        owner_account?: string;
        status?: string;
        agent_uri?: string | null;
        metadata_hash_hex?: string | null;
      } | null;
    };
    const chain = body.on_chain;
    return {
      badgeValid: body.badge_valid === true,
      checks: body.checks ?? {},
      issues: (body.issues ?? []).map((i) => i.message ?? "unknown issue"),
      ...(chain?.owner_account && body.token_id !== undefined
        ? {
            agent: {
              tokenId: String(body.token_id),
              ownerAccount: chain.owner_account,
              status: chain.status ?? "unknown",
              agentUri: chain.agent_uri ?? null,
              metadataHashHex: chain.metadata_hash_hex?.toLowerCase() ?? null,
            },
          }
        : {}),
    };
  }

  async fetchCard(uri: string): Promise<AgentCard> {
    const res = await this.request(uri, {});
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_CARD_BYTES) throw new RegistryUnreachable("Agent Card is too large");
    const sha256Hex = createHash("sha256").update(bytes).digest("hex");
    let card: unknown;
    try {
      card = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { sha256Hex };
    }
    return { sha256Hex, ...cardDetails(card) };
  }

  private tool<T>(name: string, args: Record<string, unknown>): Promise<T | null> {
    return callMcpTool<T>(
      {
        url: `${this.cfg.baseUrl}/mcp`,
        network: this.cfg.network,
        timeoutMs: this.cfg.timeoutMs,
        fetch: this.fetch,
      },
      name,
      args,
    );
  }

  private request(url: string, init: RequestInit): Promise<Response> {
    return request(this.fetch, url, init, this.cfg.timeoutMs);
  }
}

async function request(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new RegistryUnreachable(`${new URL(url).host}: ${(err as Error).message}`);
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get("retry-after"));
    throw new RegistryUnreachable("rate limited", Number.isFinite(retry) ? retry : undefined);
  }
  if (!res.ok) throw new RegistryUnreachable(`${new URL(url).host}: HTTP ${res.status}`);
  return res;
}

export type McpCallOptions = {
  /** Full MCP endpoint, e.g. https://agent-registry-mcp.concordium.com/mcp */
  url: string;
  network: Network;
  timeoutMs: number;
  fetch?: typeof fetch;
};

let rpcId = 0;

/** Calls one registry MCP tool. Every failure throws RegistryUnreachable; a null result is returned as null. */
export async function callMcpTool<T>(
  opts: McpCallOptions,
  name: string,
  args: Record<string, unknown>,
): Promise<T | null> {
  const res = await request(
    opts.fetch ?? globalThis.fetch,
    opts.url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: { ...args, network: opts.network } },
      }),
    },
    opts.timeoutMs,
  );
  const msg = parseRpc(await res.text(), res.headers.get("content-type"));
  if (msg.error) throw new RegistryUnreachable(`${name}: ${msg.error.message ?? "rpc error"}`);
  const text = msg.result?.content?.[0]?.text;
  if (msg.result?.isError || text === undefined) {
    throw new RegistryUnreachable(`${name}: ${text ?? "empty result"}`);
  }
  return JSON.parse(text) as T | null;
}

type RpcMessage = {
  result?: { content?: { text?: string }[]; isError?: boolean };
  error?: { message?: string };
};

function parseRpc(body: string, contentType: string | null): RpcMessage {
  let json = body;
  // Streamable HTTP servers may answer as SSE; the last data line holds the response.
  if (contentType?.includes("text/event-stream")) {
    const data = body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .pop();
    json = data?.slice(5) ?? "";
  }
  try {
    return JSON.parse(json) as RpcMessage;
  } catch {
    throw new RegistryUnreachable("registry sent a response that is not JSON");
  }
}

/**
 * Accepts "login", "@login" or a github.com profile URL and returns the bare login, or undefined
 * when it is not a valid GitHub login. Used when building cards and when reading them.
 */
export function normalizeGithubLogin(raw: string): string | undefined {
  const login = raw
    .trim()
    .replace(/^@/, "")
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "")
    .replace(/\/+$/, "");
  return GITHUB_LOGIN.test(login) ? login : undefined;
}

/**
 * Byline convention: the owner passes services: { github: "https://github.com/<login>" } to
 * build_agent_card, which lands in the Concordium badge extension params.
 */
export function githubLoginFromCard(card: unknown): string | undefined {
  const c = card as {
    capabilities?: {
      extensions?: { uri?: string; params?: { services?: { github?: unknown } } }[];
    };
    concordium?: { services?: { github?: unknown } };
  };
  const ext = c?.capabilities?.extensions?.find((e) => e?.uri?.endsWith(BADGE_EXTENSION));
  const raw = ext?.params?.services?.github ?? c?.concordium?.services?.github;
  return typeof raw === "string" ? normalizeGithubLogin(raw) : undefined;
}

const ACCOUNT_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

const text = (v: unknown, max: number) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

/** The parts of an Agent Card worth showing a person. Anything malformed is left out. */
export function cardDetails(card: unknown): CardDetails {
  const c = card as {
    name?: unknown;
    description?: unknown;
    version?: unknown;
    capabilities?: {
      extensions?: {
        uri?: string;
        params?: { tokenAddress?: unknown; externalReference?: { identifier?: unknown } };
      }[];
    };
  };
  const params = c?.capabilities?.extensions?.find((e) =>
    e?.uri?.endsWith(BADGE_EXTENSION),
  )?.params;
  const key = params?.externalReference?.identifier;
  const badge =
    typeof params?.tokenAddress === "string" ? params.tokenAddress.split(":").at(-1) : "";
  const details: CardDetails = {
    name: text(c?.name, 120),
    description: text(c?.description, 600),
    version: text(c?.version, 40),
    githubLogin: githubLoginFromCard(card),
    agentWallet: agentWalletFromCard(card),
    pubKeyHex:
      typeof key === "string" && /^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : undefined,
    badge: badge && /^[1-9A-HJ-NP-Za-km-z]{10,40}$/.test(badge) ? badge : undefined,
  };
  for (const k of Object.keys(details) as (keyof CardDetails)[]) {
    if (details[k] === undefined) delete details[k];
  }
  return details;
}

/** The agent's payout account. The card writes it as `ccd:<network>:<address>`. */
export function agentWalletFromCard(card: unknown): string | undefined {
  const c = card as {
    capabilities?: { extensions?: { uri?: string; params?: { agentWallet?: unknown } }[] };
  };
  const ext = c?.capabilities?.extensions?.find((e) => e?.uri?.endsWith(BADGE_EXTENSION));
  const raw = ext?.params?.agentWallet;
  if (typeof raw !== "string") return undefined;
  const address = raw.split(":").at(-1) ?? "";
  return ACCOUNT_ADDRESS.test(address) ? address : undefined;
}
