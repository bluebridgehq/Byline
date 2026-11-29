import { type Registry, RegistryUnreachable } from "@byline/core";
import nock from "nock";
import { Probot, ProbotOctokit } from "probot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "../../../packages/core/test/fixtures/ssh-signed-commit.json" with {
  type: "json",
};
import { CHECK_NAME, createApp } from "../src/app.ts";
import { KeyedQueue } from "../src/queue.ts";
import { COMMENT_MARKER } from "../src/report.ts";
import { Store } from "../src/store.ts";

const API = "https://api.github.com";
const REPO = "/repos/bluebridgehq/byline-demo";
const AGENT = "byline-good-agent";
const signed = {
  sha: fixture.sha,
  commit: { verification: { signature: fixture.signature, payload: fixture.payload } },
};
const unsigned = {
  sha: "b".repeat(40),
  commit: { verification: { signature: null, payload: null } },
};

// A registry where every key belongs to a healthy agent whose card names AGENT.
function healthyRegistry(): Registry {
  return {
    ownerOfKey: async () => ({ owner: "4Ayv", status: "Active", proofScheme: "solana-ed25519" }),
    agentByKey: async () => ({
      tokenAddress: "JyP9UUMcDCwgk4fy8a9dH",
      tokenId: "1567",
      ownerAccount: "4Ayv",
      agentUri: "https://example.com/card.json",
      metadataHashHex: "ab".repeat(32),
      status: "Active",
    }),
    checkBadge: async () => ({ badgeValid: true, checks: { owner_matches: true }, issues: [] }),
    fetchCard: async () => ({ sha256Hex: "ab".repeat(32), githubLogin: AGENT }),
  };
}

const downRegistry = (): Registry => {
  const down = () => Promise.reject(new RegistryUnreachable("down"));
  return { ownerOfKey: down, agentByKey: down, checkBadge: down, fetchCard: down };
};

function prEvent(
  over: {
    author?: string;
    association?: string;
    labels?: string[];
    action?: string;
    sha?: string;
  } = {},
) {
  return {
    action: over.action ?? "opened",
    number: 1,
    repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
    pull_request: {
      number: 1,
      state: "open",
      head: { sha: over.sha ?? "head123" },
      user: { login: over.author ?? AGENT },
      author_association: over.association ?? "NONE",
      labels: (over.labels ?? []).map((name) => ({ name })),
    },
  };
}

/** Stubs the policy file lookup (repo first, then the org's .github repo). */
function policy(scope: nock.Scope, yaml: string | null): nock.Scope {
  if (yaml) return scope.get(`${REPO}/contents/.github%2Fbyline.yml`).reply(200, yaml);
  return scope
    .get(`${REPO}/contents/.github%2Fbyline.yml`)
    .reply(404)
    .get("/repos/bluebridgehq/.github/contents/.github%2Fbyline.yml")
    .reply(404);
}

type Sent = Record<string, Record<string, unknown>>;
type CheckOutput = { title: string; summary: string };

describe("Byline app", () => {
  let sent: Sent;
  const output = () => (sent.check?.output ?? {}) as CheckOutput;
  const capture = (key: string) => (body: Record<string, unknown>) => {
    sent[key] = body;
    return true;
  };

  let store: Store;
  let errors: unknown[];

  const run = async (registry: Registry, event = prEvent(), deliveryId = "1") => {
    const probot = new Probot({
      githubToken: "test",
      Octokit: ProbotOctokit.defaults({ retry: { enabled: false }, throttle: { enabled: false } }),
    });
    const queue = new KeyedQueue((_, err) => errors.push(err));
    probot.load(createApp({ registry, store, queue }));
    // biome-ignore lint/suspicious/noExplicitAny: minimal webhook payload for the test
    await probot.receive({ id: deliveryId, name: "pull_request", payload: event as any });
    await queue.idle();
  };

  beforeEach(() => {
    sent = {};
    store = new Store();
    errors = [];
    nock.disableNetConnect();
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it("passes a signed PR from a verified agent and labels it", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      null,
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`, capture("labels"))
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, []);

    await run(healthyRegistry());

    expect(github.isDone()).toBe(true);
    expect(sent.check).toMatchObject({
      name: CHECK_NAME,
      head_sha: "head123",
      conclusion: "success",
    });
    expect(output().title).toBe("Verified agent");
    expect(output().summary).toContain("JyP9UUMcDCwgk4fy8a9dH");
    expect(sent.labels).toEqual({ labels: ["verified-agent"] });
  });

  it("closes an unsigned PR when the policy says close, with one comment", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed, unsigned]),
      "on_unverified: close\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`, capture("labels"))
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, [])
      .post(`${REPO}/issues/1/comments`, capture("comment"))
      .reply(201, {})
      .patch(`${REPO}/pulls/1`, capture("close"))
      .reply(200, {});

    await run(healthyRegistry(), prEvent({ author: "anon-bot" }));

    expect(github.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("failure");
    expect(sent.labels).toEqual({ labels: ["unverified-agent"] });
    expect(sent.comment?.body).toMatch(/^<!-- byline:verdict -->/);
    expect(sent.comment?.body).toContain("so it was closed");
    expect(sent.comment?.body).toContain("not signed");
    expect(sent.close).toEqual({ state: "closed" });
  });

  it("edits its earlier comment instead of adding another, and only labels by default", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [unsigned]),
      null,
    )
      .post(`${REPO}/check-runs`)
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .delete(`${REPO}/issues/1/labels/verified-agent`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, [
        { id: 7, user: { type: "User" }, body: `${COMMENT_MARKER} copied by a human` },
        { id: 9, user: { type: "Bot" }, body: `${COMMENT_MARKER}\nold` },
      ])
      .patch(`${REPO}/issues/comments/9`, capture("edit"))
      .reply(200, {});

    await run(healthyRegistry(), prEvent({ author: "anon-bot", labels: ["verified-agent"] }));

    expect(github.isDone()).toBe(true);
    expect(sent.edit?.body).not.toContain("closed");
  });

  it("names both logins without pinging anyone when the author does not match", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      null,
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, [])
      .post(`${REPO}/issues/1/comments`, capture("comment"))
      .reply(201, {});

    await run(healthyRegistry(), prEvent({ author: "impostor" }));

    expect(github.isDone()).toBe(true);
    expect(sent.comment?.body).toContain("`impostor`");
    expect(sent.comment?.body).toContain(`\`${AGENT}\``);
    expect(sent.comment?.body).not.toMatch(/@\w/);
  });

  it("does not enforce on a collaborator's unsigned PR", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [unsigned]),
      "on_unverified: close\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {});

    await run(healthyRegistry(), prEvent({ author: "Omoboi-dev", association: "OWNER" }));

    expect(github.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("neutral");
    expect(output().title).toMatch(/collaborator/);
  });

  it("enforces on collaborators when the policy turns the exemption off", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [unsigned]),
      "exempt_collaborators: false\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, [])
      .post(`${REPO}/issues/1/comments`)
      .reply(201, {});

    await run(healthyRegistry(), prEvent({ author: "Omoboi-dev", association: "OWNER" }));

    expect(github.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("failure");
  });

  it("stays neutral and touches nothing when Concordium cannot be reached", async () => {
    const github = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      "on_unverified: close\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {});

    await run(downRegistry(), prEvent({ author: "anon-bot" }));

    expect(github.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("neutral");
    expect(output().summary).toContain("could not reach");
  });

  const verifiedRoutes = (scope: nock.Scope, sha = "head123") =>
    policy(scope.get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]), null)
      .post(`${REPO}/check-runs`, (b) => {
        sent[`check-${b.head_sha}`] = b;
        return b.head_sha === sha;
      })
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, []);

  it("processes a repeated delivery only once", async () => {
    const github = verifiedRoutes(nock(API));
    await run(healthyRegistry(), prEvent(), "dup-1");
    await run(healthyRegistry(), prEvent(), "dup-1");

    expect(github.isDone()).toBe(true);
    expect(store.events()).toHaveLength(1);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("lets GitHub redeliver after processing failed", async () => {
    nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(500, "boom");
    await run(healthyRegistry(), prEvent(), "retry-1");
    expect(errors).toHaveLength(1);
    expect(store.events()).toHaveLength(0);

    const github = verifiedRoutes(nock(API));
    await run(healthyRegistry(), prEvent(), "retry-1");
    expect(github.isDone()).toBe(true);
    expect(store.events()).toHaveLength(1);
  });

  it("posts a fresh check on the new head when commits are pushed", async () => {
    verifiedRoutes(nock(API));
    await run(healthyRegistry(), prEvent(), "d-open");
    const github = verifiedRoutes(nock(API), "head456");
    await run(healthyRegistry(), prEvent({ action: "synchronize", sha: "head456" }), "d-sync");

    expect(github.isDone()).toBe(true);
    expect(sent["check-head456"]?.conclusion).toBe("success");
    expect(store.events().map((e) => e.headSha)).toEqual(["head123", "head456"]);
  });

  it("records every decision in the hash-chained log", async () => {
    verifiedRoutes(nock(API));
    await run(healthyRegistry());

    const [event] = store.events();
    expect(event).toMatchObject({
      seq: 1,
      kind: "verdict",
      repo: "bluebridgehq/byline-demo",
      pr: 1,
      headSha: "head123",
    });
    expect(event?.body).toMatchObject({ outcome: "verified", author: AGENT, closed: false });
    expect(store.verifyChain()).toBeNull();
  });
});
