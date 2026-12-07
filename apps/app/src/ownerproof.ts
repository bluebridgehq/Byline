import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  BASE_OWNER_PROOF,
  isOwnerProofStatement,
  OWNER_PROOF_LABELS,
  type OwnerProofStatement,
} from "@byline/chain";
import type { Registry } from "@byline/core";
import { Refused, readJson, sendError, sendJson } from "./cards.ts";
import type { OwnerProofRecord, Store } from "./store.ts";

// An agent's owner proves with Concordium ID, in zero knowledge, that they are 18 or older and
// their ID document has not expired, plus any statements a repo asks for. Byline anchors the request, checks the answer against the
// chain and that it came from the account that owns the agent, then records it.

const BADGE = /^[1-9A-HJ-NP-Za-km-z]{10,40}$/;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 50;
const MAX_PENDING_PER_AGENT = 3;
const MAX_PRESENTATION = 256 * 1024;

/** The Concordium side, implemented by IdProofService in @byline/chain or faked in tests. */
export type IdProofs<Req = unknown, Pres = unknown> = {
  createRequest(opts: {
    nonce: Uint8Array;
    connectionId: string;
    resourceId: string;
    contextString: string;
    statements: readonly OwnerProofStatement[];
  }): Promise<{ json: unknown; txHash: string; request: Req }>;
  parsePresentation(text: string): Pres;
  check(
    id: string,
    request: Req,
    presentation: Pres,
    expect: { resourceId: string; connectionId: string },
  ): Promise<{
    account: string;
    credId: string;
    issuer: string;
    revealed: Record<string, string>;
    record: unknown;
  }>;
  anchorRecord(record: unknown): Promise<string>;
};

type Pending<Req> = {
  badge: string;
  owner: string;
  request: Req;
  requestTx: string;
  resourceId: string;
  statements: OwnerProofStatement[];
  expires: number;
};

/**
 * The base statements plus the extra ones asked for, in catalogue order. A business proof stands
 * alone: it comes from a company identity, which has no age or ID document to prove.
 */
export function statementsFor(asked: unknown): OwnerProofStatement[] {
  const extra = Array.isArray(asked) ? asked : [];
  const bad = extra.find((s) => !isOwnerProofStatement(s));
  if (bad !== undefined) throw new Refused(400, `cannot prove ${JSON.stringify(bad)}`);
  if (extra.includes("business")) return ["business"];
  const wanted = new Set<OwnerProofStatement>([...BASE_OWNER_PROOF, ...extra]);
  return (Object.keys(OWNER_PROOF_LABELS) as OwnerProofStatement[]).filter((s) => wanted.has(s));
}

export function ownerProofHandler<Req, Pres>(
  getStore: () => Store,
  getRegistry: () => Registry,
  getProofs: () => IdProofs<Req, Pres> | null,
  publicUrl: string,
  clock = () => Date.now(),
) {
  const pending = new Map<string, Pending<Req>>();
  const sweep = () => {
    for (const [id, p] of pending) if (p.expires < clock()) pending.delete(id);
  };

  /** The agent's owner now, from the registry, refusing a badge that does not check out. */
  async function ownerOf(badge: string) {
    const check = await getRegistry().checkBadge(badge);
    if (!check.agent) throw new Refused(404, `no agent in the registry has badge ${badge}`);
    return check.agent;
  }

  async function createRequest(badge: string, body: Record<string, unknown>) {
    const statements = statementsFor(body.statements);
    const proofs = getProofs();
    if (!proofs) throw new Refused(503, "this Byline has no operator wallet to anchor requests");
    sweep();
    if (pending.size >= MAX_PENDING) throw new Refused(429, "too many open requests, try shortly");
    if ([...pending.values()].filter((p) => p.badge === badge).length >= MAX_PENDING_PER_AGENT) {
      throw new Refused(429, "this agent already has open requests; finish one or wait 10 minutes");
    }
    const agent = await ownerOf(badge);
    const connectionId = randomUUID();
    const resourceId = `${publicUrl}/a/${badge}`;
    const contextString = statements.includes("business")
      ? `Byline: the business that owns agent #${agent.tokenId} proves it stands behind it`
      : `Byline: the owner of agent #${agent.tokenId} proves they stand behind it`;
    const { json, txHash, request } = await proofs.createRequest({
      nonce: new Uint8Array(randomBytes(32)),
      connectionId,
      resourceId,
      contextString,
      statements,
    });
    pending.set(connectionId, {
      badge,
      owner: agent.ownerAccount,
      request,
      requestTx: txHash,
      resourceId,
      statements,
      expires: clock() + PENDING_TTL_MS,
    });
    return {
      id: connectionId,
      owner: agent.ownerAccount,
      proving: statements.map((s) => OWNER_PROOF_LABELS[s]),
      request: json,
      requestTx: txHash,
    };
  }

  async function submit(badge: string, body: Record<string, unknown>) {
    const proofs = getProofs();
    if (!proofs) throw new Refused(503, "this Byline has no operator wallet");
    const id = typeof body.id === "string" ? body.id : "";
    const p = pending.get(id);
    if (!p || p.badge !== badge || p.expires < clock()) {
      throw new Refused(404, "no open request with this id for this agent; start again");
    }
    if (typeof body.presentation !== "string") {
      throw new Refused(400, "presentation must be the wallet's answer as JSON text");
    }
    let presentation: Pres;
    try {
      presentation = proofs.parsePresentation(body.presentation);
    } catch {
      throw new Refused(400, "presentation is not a Concordium verifiable presentation");
    }
    // One answer per request, right or wrong: a failed proof starts over with a new request.
    pending.delete(id);
    let checked: Awaited<ReturnType<typeof proofs.check>>;
    try {
      checked = await proofs.check(id, p.request, presentation, {
        resourceId: p.resourceId,
        connectionId: id,
      });
    } catch (err) {
      throw new Refused(422, `the proof did not check out: ${(err as Error).message}`);
    }
    // The agent may have changed hands while the owner was proving.
    const owner = (await ownerOf(badge)).ownerAccount;
    if (checked.account !== owner || checked.account !== p.owner) {
      throw new Refused(
        403,
        `the proof came from account ${checked.account}, but agent ${badge} is owned by ${owner}`,
      );
    }
    let business: OwnerProofRecord["business"];
    if (p.statements.includes("business")) {
      const legalName = checked.revealed.legalName?.trim().slice(0, 120);
      if (!legalName) throw new Refused(422, "the proof did not reveal the business's legal name");
      business = { legalName, country: checked.revealed.legalCountry?.trim().slice(0, 8) ?? "" };
    }
    let auditTx: string | undefined;
    try {
      auditTx = await proofs.anchorRecord(checked.record);
    } catch {
      // The proof stands without the audit anchor; the record says it is missing.
    }
    const record: OwnerProofRecord = {
      badge,
      account: checked.account,
      proved: p.statements.map((s) => OWNER_PROOF_LABELS[s]),
      issuer: checked.issuer,
      credId: checked.credId,
      requestTx: p.requestTx,
      ...(business ? { business } : {}),
      ...(auditTx ? { auditTx } : {}),
      at: new Date(clock()).toISOString(),
    };
    getStore().saveOwnerProof(record);
    return record;
  }

  /**
   * POST /api/agents/<badge>/owner-proof/request   { statements? }: anchors a request for the wallet
   * POST /api/agents/<badge>/owner-proof           { id, presentation }: checks and records it
   */
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.method !== "POST") return false;
    const m = /^\/api\/agents\/([^/]+)\/owner-proof(\/request)?\/?$/.exec(
      (req.url ?? "").split("?")[0] ?? "",
    );
    if (!m) return false;
    try {
      const badge = decodeURIComponent(m[1] ?? "");
      if (!BADGE.test(badge)) throw new Refused(400, "not a badge address");
      if (m[2]) {
        // An empty body asks for the base statements.
        const body = await readJson(req, 4096).catch((err) => {
          if (err instanceof Refused && err.status === 400) return {};
          throw err;
        });
        return sendJson(res, 200, await createRequest(badge, body));
      }
      return sendJson(res, 200, await submit(badge, await readJson(req, MAX_PRESENTATION)));
    } catch (err) {
      return sendError(res, err);
    }
  };
}
