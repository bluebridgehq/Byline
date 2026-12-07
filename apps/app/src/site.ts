import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isBusinessAccount } from "@byline/chain";
import {
  type CardDetails,
  cardDetails,
  networkOfBadge,
  type Registry,
  RegistryUnreachable,
} from "@byline/core";
import { cardUri } from "./cards.ts";
import { agentStanding } from "./standing.ts";
import type { OwnerProofRecord, Store } from "./store.ts";
import { themed } from "./theme.js";

const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;
const PROFILE_TTL_MS = 5 * 60_000;
const MAX_LISTED = 100;

export type CardSummary = CardDetails & {
  uri: string;
  sha256: string;
  /** The card's sha256 equals the metadata hash pinned on chain. */
  matchesChain: boolean;
  /** Byline serves this card itself at /cards/<token>.json. */
  hostedHere: boolean;
};

/** What Concordium says about an agent right now, plus its Agent Card in readable form. */
export type AgentProfile = {
  badge: string;
  /** The network whose Agent Registry minted the badge. */
  network: "testnet" | "mainnet";
  tokenId: string;
  ownerAccount: string;
  status: string;
  agentUri: string | null;
  badgeValid: boolean;
  issues: string[];
  card: CardSummary | null;
  /** Why the card is missing, when it is. */
  cardProblem?: string;
  /** The owner's Concordium ID proof, if the current owner made one. */
  ownerProof: OwnerProofRecord | null;
  /** The company behind the agent, if its owner proved a business identity. */
  ownerBusiness: OwnerProofRecord["business"] | null;
  /** The owner account holds a company identity, read from its identity provider on chain. */
  ownerIsBusiness: boolean;
  checkedAt: string;
};

export type ListedAgent = {
  badge: string;
  tokenId?: string;
  name?: string;
  description?: string;
  githubLogin?: string;
  prs: number;
  merged: number;
  /** null when Concordium could not be asked just now. */
  badgeValid: boolean | null;
  since: string;
};

export class NoSuchAgent extends Error {}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export async function agentProfile(
  store: Store,
  registry: Registry,
  publicUrl: string | undefined,
  badge: string,
  now = new Date(),
  providersOf?: (account: string) => Promise<number[]>,
): Promise<AgentProfile> {
  const check = await registry.checkBadge(badge);
  const agent = check.agent;
  if (!agent) throw new NoSuchAgent(`no agent in the registry has badge ${badge}`);

  let card: CardSummary | null = null;
  let cardProblem: string | undefined;
  if (!agent.agentUri) {
    cardProblem = "The owner has not pinned an Agent Card yet.";
  } else {
    // A card Byline hosts is read from its own store, so the page does not fetch itself.
    const hosted =
      publicUrl && agent.agentUri === cardUri(publicUrl, agent.tokenId)
        ? store.card(agent.tokenId)
        : undefined;
    try {
      const { sha256Hex, ...details } = hosted
        ? { sha256Hex: hosted.sha256, ...cardDetails(parse(hosted.body)) }
        : await registry.fetchCard(agent.agentUri);
      card = {
        ...details,
        uri: agent.agentUri,
        sha256: sha256Hex,
        matchesChain: sha256Hex === agent.metadataHashHex,
        hostedHere: Boolean(hosted),
      };
    } catch (err) {
      if (!(err instanceof RegistryUnreachable)) throw err;
      cardProblem = `The card at ${agent.agentUri} could not be read: ${err.message}.`;
    }
  }

  const network = networkOfBadge(badge) ?? "testnet";
  // Only testnet providers are known here; a failed lookup just leaves the default, a person.
  const ownerIsBusiness =
    network === "testnet" && providersOf
      ? await providersOf(agent.ownerAccount).then(isBusinessAccount, () => false)
      : false;

  return {
    badge,
    network,
    tokenId: agent.tokenId,
    ownerAccount: agent.ownerAccount,
    status: agent.status,
    agentUri: agent.agentUri,
    badgeValid: check.badgeValid,
    issues: check.issues,
    card,
    ...(cardProblem ? { cardProblem } : {}),
    ownerProof: store.ownerProof(badge, agent.ownerAccount) ?? null,
    ownerBusiness: store.ownerBusiness(badge, agent.ownerAccount) ?? null,
    ownerIsBusiness,
    checkedAt: now.toISOString(),
  };
}

/** Keeps profiles for a few minutes, so page views do not each ask Concordium again. */
export class ProfileCache {
  private readonly entries = new Map<string, { at: number; value: Promise<AgentProfile> }>();

  constructor(
    private readonly load: (badge: string) => Promise<AgentProfile>,
    private readonly ttlMs = PROFILE_TTL_MS,
    private readonly clock = () => Date.now(),
  ) {}

  get(badge: string, fresh = false): Promise<AgentProfile> {
    const hit = this.entries.get(badge);
    if (!fresh && hit && this.clock() - hit.at < this.ttlMs) return hit.value;
    const value = this.load(badge);
    this.entries.set(badge, { at: this.clock(), value });
    // A failed lookup is not kept: the next view asks again.
    value.catch(() => {
      if (this.entries.get(badge)?.value === value) this.entries.delete(badge);
    });
    return value;
  }
}

/** Token IDs or badges in HIDDEN_AGENTS (comma separated) stay off the public list; their pages still work. */
export function hiddenAgents(env = process.env): Set<string> {
  return new Set(
    (env.HIDDEN_AGENTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Agents Byline knows: those in its log and those whose card it hosts. Newest first. */
export async function listAgents(
  store: Store,
  profileOf: (badge: string) => Promise<AgentProfile>,
  hidden: ReadonlySet<string> = hiddenAgents(),
): Promise<ListedAgent[]> {
  const since = new Map<string, string>();
  const keep = (badge: string, at: string) => {
    const seen = since.get(badge);
    if (!seen || at < seen) since.set(badge, at);
  };
  for (const a of store.agentBadges()) keep(a.badge, a.firstAt);
  for (const c of store.cards()) {
    const badge = cardDetails(parse(c.body)).badge;
    if (badge) keep(badge, c.at);
  }

  const badges = [...since.keys()].filter((b) => BADGE.test(b)).slice(0, MAX_LISTED);
  const listed = await Promise.all(
    badges.map(async (badge): Promise<ListedAgent | null> => {
      const standing = agentStanding(store, badge);
      let profile: AgentProfile | undefined;
      try {
        profile = await profileOf(badge);
      } catch (err) {
        // A badge the registry no longer knows drops off the list; an outage keeps the log's view.
        if (err instanceof NoSuchAgent) return null;
      }
      const card = profile?.card;
      return {
        badge,
        tokenId: profile?.tokenId ?? standing?.tokenId,
        ...(card?.name ? { name: card.name } : {}),
        ...(card?.description ? { description: card.description } : {}),
        githubLogin: card?.githubLogin ?? standing?.githubLogin,
        prs: standing?.totals.prs ?? 0,
        merged: standing?.totals.merged ?? 0,
        badgeValid: profile ? profile.badgeValid : null,
        since: since.get(badge) ?? "",
      };
    }),
  );
  return listed
    .filter((a): a is ListedAgent => a !== null)
    .filter((a) => !hidden.has(a.badge) && !(a.tokenId && hidden.has(a.tokenId)))
    .sort((a, b) => b.since.localeCompare(a.since));
}

const HOME = themed(readFileSync(new URL("./web/home.html", import.meta.url), "utf8"));
const JUDGES = themed(readFileSync(new URL("./web/judges.html", import.meta.url), "utf8"));

/** The demo video link for the judges page, only when it is a plain https URL. */
function demoVideo(env = process.env): string {
  const url = env.DEMO_VIDEO_URL ?? "";
  return /^https:\/\/[\w.-]+\/[\w./?=&%#-]*$/.test(url) ? url : "";
}

/** CSP for Byline's own pages: one nonce for the inline style and script, data from 'self' only. */
export function pageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    "font-src https://fonts.gstatic.com",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function sendHtml(res: ServerResponse, template: string): true {
  const nonce = randomBytes(16).toString("base64");
  res
    .writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": pageCsp(nonce),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    })
    .end(template.replaceAll("__NONCE__", nonce));
  return true;
}

function send(res: ServerResponse, status: number, body: unknown): true {
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
  return true;
}

/**
 * GET /                            the home page
 * GET /judges                      the tour for judges
 * GET /api/agents                  agents Byline knows, newest first
 * GET /api/stats                   headline numbers for the judges page
 * GET /api/agents/<badge>/profile  the agent on chain now and its card, readable (?fresh=1 skips the cache)
 */
export function siteHandler(
  getStore: () => Store,
  getRegistry: () => Registry,
  publicUrl: string | undefined,
  providersOf?: (account: string) => Promise<number[]>,
) {
  const profiles = new ProfileCache((badge) =>
    agentProfile(getStore(), getRegistry(), publicUrl, badge, new Date(), providersOf),
  );
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.method !== "GET") return false;
    const url = new URL(req.url ?? "/", "http://byline");
    const path = url.pathname;
    if (path === "/") return sendHtml(res, HOME);
    if (path === "/judges" || path === "/judges/") {
      return sendHtml(res, JUDGES.replaceAll("__DEMO_VIDEO__", demoVideo()));
    }
    if (path === "/api/stats") return send(res, 200, getStore().stats());
    if (path === "/api/agents" || path === "/api/agents/") {
      return send(res, 200, { agents: await listAgents(getStore(), (b) => profiles.get(b)) });
    }
    const m = /^\/api\/agents\/([^/]+)\/profile\/?$/.exec(path);
    if (!m) return false;
    const badge = decodeURIComponent(m[1] ?? "");
    if (!BADGE.test(badge)) return send(res, 400, { error: "not a badge address" });
    try {
      const profile = await profiles.get(badge, url.searchParams.has("fresh"));
      // A new owner proof shows at once, without waiting for the cached profile to expire.
      const ownerProof = getStore().ownerProof(badge, profile.ownerAccount) ?? null;
      const ownerBusiness = getStore().ownerBusiness(badge, profile.ownerAccount) ?? null;
      return send(res, 200, { ...profile, ownerProof, ownerBusiness });
    } catch (err) {
      if (err instanceof NoSuchAgent) return send(res, 404, { error: err.message });
      if (err instanceof RegistryUnreachable) {
        return send(res, 503, { error: `Concordium did not answer: ${err.message}` });
      }
      throw err;
    }
  };
}
