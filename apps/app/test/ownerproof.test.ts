import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Registry } from "@byline/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type IdProofs, ownerProofHandler } from "../src/ownerproof.ts";
import { agentProfile } from "../src/site.ts";
import { Store } from "../src/store.ts";

const PUBLIC = "https://byline.example";
const BADGE = "JyP9YSCjpdgazGZyjhnnX";
const OWNER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const OTHER = "3cSto8r2rmJgxujaZvaxXiksezDk3ekk9uT4nK27y97t2oDtfb";

const registry: Registry = {
  ownerOfKey: async () => null,
  agentByKey: async () => null,
  checkBadge: async (badge) =>
    badge === BADGE
      ? {
          badgeValid: true,
          checks: {},
          issues: [],
          agent: {
            tokenId: "1777",
            ownerAccount: OWNER,
            status: "Active",
            agentUri: null,
            metadataHashHex: null,
          },
        }
      : { badgeValid: false, checks: {}, issues: ["unknown"] },
  fetchCard: async () => {
    throw new Error("not used");
  },
};

/** A fake Concordium side: the presentation text names the account and whether the proof holds. */
function fakeProofs(opts: { anchorFails?: boolean } = {}) {
  const calls = {
    requests: [] as { resourceId: string; contextString: string; statements: readonly string[] }[],
    anchors: 0,
  };
  const proofs: IdProofs<
    { connectionId: string },
    { account: string; ok: boolean; revealed?: Record<string, string> }
  > = {
    createRequest: async (o) => {
      calls.requests.push({
        resourceId: o.resourceId,
        contextString: o.contextString,
        statements: o.statements,
      });
      return {
        json: { type: "ConcordiumVerificationRequestV1" },
        txHash: "a".repeat(64),
        request: { connectionId: o.connectionId },
      };
    },
    parsePresentation: (text) => JSON.parse(text),
    check: async (id, request, presentation, expect) => {
      if (request.connectionId !== id || expect.connectionId !== id) throw new Error("mixed up");
      if (!presentation.ok) throw new Error("the zero knowledge proof does not verify");
      return {
        account: presentation.account,
        credId: "c".repeat(96),
        issuer: "did:ccd:testnet:idp:0",
        revealed: presentation.revealed ?? {},
        record: {},
      };
    },
    anchorRecord: async () => {
      calls.anchors++;
      if (opts.anchorFails) throw new Error("node down");
      return "b".repeat(64);
    },
  };
  return { proofs, calls };
}

function serve(store: Store, proofs: IdProofs<never, never> | null) {
  const handle = ownerProofHandler(
    () => store,
    () => registry,
    () => proofs,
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
  const post = async (path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { post };
}

const requestPath = `/api/agents/${BADGE}/owner-proof/request`;
const proofPath = `/api/agents/${BADGE}/owner-proof`;

describe("owner proofs", () => {
  const store = new Store();
  const { proofs, calls } = fakeProofs();
  const { post } = serve(store, proofs as never);

  it("anchors a request bound to the agent's page and names its owner", async () => {
    const r = await post(requestPath);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ owner: OWNER, requestTx: "a".repeat(64) });
    expect(calls.requests.at(-1)).toEqual({
      resourceId: `${PUBLIC}/a/${BADGE}`,
      contextString: "Byline: the owner of agent #1777 proves they stand behind it",
      statements: ["adult", "id_valid"],
    });
    expect(r.body.proving).toEqual(["18 or older", "ID document not expired"]);
  });

  it("asks for extra statements on top of the base ones, and records them", async () => {
    const { body } = await post(requestPath, { statements: ["eu_nationality"] });
    expect(calls.requests.at(-1)?.statements).toEqual(["adult", "id_valid", "eu_nationality"]);
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true }),
    });
    expect(r.body.proved).toEqual([
      "18 or older",
      "ID document not expired",
      "Nationality in the EU",
    ]);
    expect([...store.ownerProved(BADGE, OWNER)]).toContain("Nationality in the EU");
  });

  it("asks a business for its company identity alone, and records its legal name", async () => {
    const { body } = await post(requestPath, { statements: ["eu_nationality", "business"] });
    expect(calls.requests.at(-1)).toMatchObject({
      statements: ["business"],
      contextString: "Byline: the business that owns agent #1777 proves it stands behind it",
    });
    expect(body.proving).toEqual(["A verified business"]);
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({
        account: OWNER,
        ok: true,
        revealed: { legalName: " Bluebridge Ltd ", legalCountry: "DK" },
      }),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      proved: ["A verified business"],
      business: { legalName: "Bluebridge Ltd", country: "DK" },
    });
    // A later personal proof does not hide the business.
    const next = await post(requestPath);
    await post(proofPath, {
      id: next.body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true }),
    });
    const profile = await agentProfile(store, registry, PUBLIC, BADGE);
    expect(profile.ownerBusiness).toEqual({ legalName: "Bluebridge Ltd", country: "DK" });
  });

  it("refuses a business proof that does not reveal a legal name", async () => {
    const { body } = await post(requestPath, { statements: ["business"] });
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true, revealed: { legalName: " " } }),
    });
    expect(r.status).toBe(422);
    expect(String(r.body.error)).toContain("legal name");
  });

  it("refuses a statement it cannot ask for", async () => {
    const r = await post(requestPath, { statements: ["citizen_of_mars"] });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("citizen_of_mars");
  });

  it("records a proof from the owner's account and shows it on the profile", async () => {
    const { body } = await post(requestPath);
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true }),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      account: OWNER,
      proved: ["18 or older", "ID document not expired"],
      auditTx: "b".repeat(64),
    });
    const profile = await agentProfile(store, registry, PUBLIC, BADGE);
    expect(profile.ownerProof).toMatchObject({ account: OWNER, requestTx: "a".repeat(64) });
  });

  it("refuses a proof from another account", async () => {
    const { body } = await post(requestPath);
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OTHER, ok: true }),
    });
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toContain(`is owned by ${OWNER}`);
  });

  it("refuses a proof that does not verify, and the request cannot be reused", async () => {
    const { body } = await post(requestPath);
    const bad = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: false }),
    });
    expect(bad.status).toBe(422);
    expect(String(bad.body.error)).toContain("does not verify");
    const again = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true }),
    });
    expect(again.status).toBe(404);
  });

  it("refuses unknown badges and junk input", async () => {
    expect((await post("/api/agents/JyP9NoSuchAgentXXXXXX/owner-proof/request")).status).toBe(404);
    expect((await post("/api/agents/not!a!badge/owner-proof/request")).status).toBe(400);
    expect((await post(proofPath, { id: "nope", presentation: "{}" })).status).toBe(404);
  });
});

describe("owner proofs, limits and failures", () => {
  const store = new Store();
  const { proofs } = fakeProofs({ anchorFails: true });
  const { post } = serve(store, proofs as never);

  it("keeps the proof when the audit anchor fails", async () => {
    const { body } = await post(requestPath);
    const r = await post(proofPath, {
      id: body.id,
      presentation: JSON.stringify({ account: OWNER, ok: true }),
    });
    expect(r.status).toBe(200);
    expect(r.body.auditTx).toBeUndefined();
  });

  it("limits open requests per agent", async () => {
    await post(requestPath);
    await post(requestPath);
    await post(requestPath);
    expect((await post(requestPath)).status).toBe(429);
  });
});

describe("owner proofs without an operator wallet", () => {
  const { post } = serve(new Store(), null);
  it("says it cannot anchor", async () => {
    expect((await post(requestPath)).status).toBe(503);
  });
});
