import { BountyRefused, MockDepositClient } from "@byline/chain";
import { type DepositClient, type Registry, RegistryUnreachable } from "@byline/core";
import nock from "nock";
import { Probot, ProbotOctokit } from "probot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "../../../packages/core/test/fixtures/ssh-signed-commit.json" with {
  type: "json",
};
import { bountyReposFromEnv, CHECK_NAME, createApp, mainnetRegistryFromEnv } from "../src/app.ts";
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

// No testnet agent uses the key.
const emptyRegistry = (): Registry => ({
  ...healthyRegistry(),
  ownerOfKey: async () => null,
  agentByKey: async () => null,
});

// The same healthy agent, registered on mainnet with a mainnet badge.
const mainnetRegistry = (): Registry => ({
  ...healthyRegistry(),
  agentByKey: async () => ({
    tokenAddress: "Mf22oZ563NoeetRU9TVFn",
    tokenId: "3",
    ownerAccount: "4Ayv",
    agentUri: "https://example.com/card.json",
    metadataHashHex: "ab".repeat(32),
    status: "Active",
  }),
});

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
  let deposits: DepositClient | null;
  let mainnet: Registry | null;

  const run = async (
    registry: Registry,
    event: object = prEvent(),
    deliveryId = "1",
    name = "pull_request",
  ) => {
    const probot = new Probot({
      githubToken: "test",
      Octokit: ProbotOctokit.defaults({ retry: { enabled: false }, throttle: { enabled: false } }),
    });
    const queue = new KeyedQueue((_, err) => errors.push(err));
    probot.load(createApp({ registry, mainnet, store, queue, deposits }));
    // biome-ignore lint/suspicious/noExplicitAny: minimal webhook payload for the test
    await probot.receive({ id: deliveryId, name: name as "pull_request", payload: event as any });
    await queue.idle();
  };

  beforeEach(() => {
    sent = {};
    store = new Store();
    errors = [];
    deposits = null;
    mainnet = null;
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

  it("asks for the owner's Concordium ID proof when the repo requires it", async () => {
    process.env.PUBLIC_URL = "https://byline.example";
    const firstRun = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      "require_owner_proof: true\n",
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
    await run(healthyRegistry(), prEvent({ action: "opened" }), "proof-1");
    delete process.env.PUBLIC_URL;

    expect(firstRun.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("failure");
    expect(output().summary).toContain("prove with Concordium ID");
    expect(output().summary).toContain("https://byline.example/verify?prove=JyP9UUMcDCwgk4fy8a9dH");

    store.saveOwnerProof({
      badge: "JyP9UUMcDCwgk4fy8a9dH",
      account: "4Ayv",
      proved: ["18 or older", "ID document not expired"],
      issuer: "did:ccd:testnet:idp:0",
      credId: "c".repeat(96),
      requestTx: "a".repeat(64),
      at: new Date().toISOString(),
    });
    const secondRun = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      "require_owner_proof: true\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, []);
    await run(healthyRegistry(), prEvent({ action: "synchronize" }), "proof-2");

    expect(secondRun.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("success");
  });

  it("asks only for the proofs the owner is missing when the repo wants EU nationality", async () => {
    process.env.PUBLIC_URL = "https://byline.example";
    const proof = (proved: string[]) =>
      store.saveOwnerProof({
        badge: "JyP9UUMcDCwgk4fy8a9dH",
        account: "4Ayv",
        proved,
        issuer: "did:ccd:testnet:idp:0",
        credId: "c".repeat(96),
        requestTx: "a".repeat(64),
        at: new Date().toISOString(),
      });
    proof(["18 or older", "ID document not expired"]);
    const firstRun = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      "require_owner_proof: [eu_nationality]\n",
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
    await run(healthyRegistry(), prEvent({ action: "opened" }), "eu-1");
    delete process.env.PUBLIC_URL;

    expect(firstRun.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("failure");
    expect(output().summary).toContain(
      "Concordium ID: Nationality in the EU. They have not proved this yet",
    );
    expect(output().summary).toContain(
      "https://byline.example/verify?prove=JyP9UUMcDCwgk4fy8a9dH&need=eu_nationality",
    );

    proof(["18 or older", "ID document not expired", "Nationality in the EU"]);
    const secondRun = policy(
      nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]),
      "require_owner_proof: [eu_nationality]\n",
    )
      .post(`${REPO}/check-runs`, capture("check"))
      .reply(201, {})
      .post(`${REPO}/issues/1/labels`)
      .reply(200, [])
      .get(`${REPO}/issues/1/comments`)
      .query(true)
      .reply(200, []);
    await run(healthyRegistry(), prEvent({ action: "synchronize" }), "eu-2");

    expect(secondRun.isDone()).toBe(true);
    expect(sent.check?.conclusion).toBe("success");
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
    expect(event?.body.commits).toEqual([
      expect.objectContaining({ sha: fixture.sha, status: "valid" }),
    ]);
    expect(store.verifyChain()).toBeNull();
  });

  describe("deposits", () => {
    const KEY = "bluebridgehq/byline-demo#1";
    const OWNER = "4Ayv"; // ownerAccount of the agent in healthyRegistry()
    const MAINTAINER = "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t";
    const DEPOSIT_POLICY = `deposit:\n  required_for: new_agents\n  min_ccd: 10\nmaintainer_account: ${MAINTAINER}\n`;
    /** The agent in healthyRegistry(), and what its deposit names. */
    const TOKEN = "1567";
    const TERMS = { depositor: OWNER, forfeitTo: MAINTAINER };
    const statusOf = async (token = TOKEN) => (await mock.info(KEY, token)).status;
    let mock: MockDepositClient;

    beforeEach(() => {
      mock = new MockDepositClient();
      deposits = mock;
    });

    const verifiedWithPolicy = (yaml: string | null = DEPOSIT_POLICY) =>
      policy(nock(API).get(`${REPO}/pulls/1/commits`).query(true).reply(200, [signed]), yaml)
        .post(`${REPO}/check-runs`, capture("check"))
        .reply(201, {})
        .post(`${REPO}/issues/1/labels`)
        .reply(200, [])
        .get(`${REPO}/issues/1/comments`)
        .query(true)
        .reply(200, []);

    it("asks a new agent for a deposit, with the exact command and a re-check button", async () => {
      const github = verifiedWithPolicy();
      await run(healthyRegistry());

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("action_required");
      expect(output().title).toBe("Verified agent, deposit needed");
      expect(output().summary).toContain(
        `byline deposit --pr ${KEY} --amount 10 --agent 1567 --forfeit-to ${MAINTAINER}`,
      );
      expect(output().summary).toContain("fixes that account when you deposit");
      expect(sent.check?.actions).toEqual([
        expect.objectContaining({ identifier: "recheck_deposit", label: "Re-check deposit" }),
      ]);
    });

    it("goes green once a deposit for the agent is held", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = verifiedWithPolicy();
      await run(healthyRegistry());

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
      expect(output().title).toBe("Verified agent, deposit held");
      expect(sent.check?.actions).toBeUndefined();
    });

    it("counts a deposit whoever paid it, since only the owner or agent wallet can", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, { ...TERMS, depositor: "agent-wallet" });
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("success");
    });

    it("still asks when only a deposit for another agent is held", async () => {
      mock.hold(KEY, "7", 10_000_000n, TERMS);
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("action_required");
      expect(output().title).toBe("Verified agent, deposit needed");
      expect(await statusOf("7")).toBe("held");
    });

    it.each([
      ["dust", { amount: 1n, terms: TERMS }, "below this repo's minimum of 10 CCD"],
      [
        "a deposit a forfeit would pay to someone else",
        { amount: 10_000_000n, terms: { ...TERMS, forfeitTo: "4Ayv" } },
        `a forfeit would pay \`4Ayv\`, but this repo's \`maintainer_account\` is \`${MAINTAINER}\``,
      ],
    ])("refunds %s and asks for a new deposit", async (_, { amount, terms }, why) => {
      mock.hold(KEY, TOKEN, amount, terms);
      verifiedWithPolicy();
      await run(healthyRegistry());

      expect(await statusOf()).toBe("released");
      expect(sent.check?.conclusion).toBe("action_required");
      expect(output().title).toBe("Verified agent, deposit needed");
      expect(output().summary).toContain("because it did not count");
      expect(output().summary).toContain(why);
      expect(output().summary).toContain("byline deposit --pr");
      expect(store.events().map((e) => e.kind)).toEqual(["released", "verdict"]);
      expect(store.events()[0]?.body).toMatchObject({
        merged: false,
        reason: expect.stringContaining(why),
      });

      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      verifiedWithPolicy();
      await run(healthyRegistry(), prEvent(), "second");
      expect(await mock.info(KEY, TOKEN)).toMatchObject({ status: "held", round: 2 });
      expect(sent.check?.conclusion).toBe("success");
    });

    it("says so when it cannot refund a deposit that does not count", async () => {
      const stuck = new MockDepositClient();
      stuck.release = async () => {
        throw new Error("node down");
      };
      deposits = stuck;
      stuck.hold(KEY, TOKEN, 1n, TERMS);
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("action_required");
      expect(output().title).toBe("Verified agent, deposit cannot count");
      expect(output().summary).toContain("Byline could not refund it just now");
      expect(output().summary).not.toContain("byline deposit");
    });

    it("asks for a new round once the last deposit for this PR was refunded", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      await mock.release(KEY, TOKEN, 1);
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(output().title).toBe("Verified agent, deposit needed");
      expect(output().summary).toContain("byline deposit --pr");
      expect(output().summary).not.toContain("Byline refunded");
    });

    it("does not ask an agent that already has a merged PR", async () => {
      store.appendEvent({
        kind: "merged",
        repo: "bluebridgehq/other-repo",
        pr: 4,
        headSha: "x",
        body: { badge: "JyP9UUMcDCwgk4fy8a9dH" },
      });
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("success");
      expect(output().title).toBe("Verified agent");
    });

    it("stays neutral when the repo wants deposits but none are configured", async () => {
      deposits = null;
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("neutral");
      expect(output().title).toMatch(/deposits not set up/);
    });

    it("recognises a mainnet agent but stays neutral, since deposits run on testnet", async () => {
      mainnet = mainnetRegistry();
      const github = verifiedWithPolicy();
      await run(emptyRegistry());

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("neutral");
      expect(output().title).toBe("Verified mainnet agent, deposits run on testnet only");
      expect(output().summary).toContain("Signed by Concordium mainnet agent");
      expect(output().summary).toContain("Mf22oZ563NoeetRU9TVFn?network=mainnet");
      expect(sent.check?.actions).toBeUndefined();
      expect(await statusOf("3")).toBe("none");
    });

    it("passes a mainnet agent when the repo asks for no deposit", async () => {
      mainnet = mainnetRegistry();
      const github = verifiedWithPolicy(null);
      await run(emptyRegistry());

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
      expect(output().title).toBe("Verified agent");
      expect(store.events().at(-1)?.body).toMatchObject({
        verdict: { agent: { badge: "Mf22oZ563NoeetRU9TVFn", network: "mainnet" } },
      });
    });

    it("re-checks when the maintainer or agent presses the button", async () => {
      verifiedWithPolicy();
      await run(healthyRegistry(), prEvent(), "first");
      expect(sent.check?.conclusion).toBe("action_required");

      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = verifiedWithPolicy()
        .get(`${REPO}/pulls/1`)
        .reply(200, {
          number: 1,
          state: "open",
          head: { sha: "head123" },
          user: { login: AGENT },
          author_association: "NONE",
          labels: [],
        });
      await run(
        healthyRegistry(),
        {
          action: "requested_action",
          requested_action: { identifier: "recheck_deposit" },
          repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
          check_run: { name: CHECK_NAME, pull_requests: [{ number: 1 }] },
        },
        "recheck",
        "check_run",
      );

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
    });

    it("finds the PR for a re-check from a fork, where GitHub sends no pull_requests", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = verifiedWithPolicy()
        .get(`${REPO}/pulls`)
        .query(true)
        .reply(200, [
          { number: 7, head: { sha: "other" } },
          { number: 1, head: { sha: "head123" } },
        ])
        .get(`${REPO}/pulls/1`)
        .reply(200, {
          number: 1,
          state: "open",
          head: { sha: "head123" },
          user: { login: AGENT },
          author_association: "NONE",
          labels: [],
        });
      await run(
        healthyRegistry(),
        {
          action: "requested_action",
          requested_action: { identifier: "recheck_deposit" },
          repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
          check_run: { name: CHECK_NAME, head_sha: "head123", pull_requests: [] },
        },
        "fork-recheck",
        "check_run",
      );

      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
    });

    const closeEvent = (merged: boolean) => ({
      action: "closed",
      number: 1,
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      pull_request: { number: 1, merged, user: { login: AGENT }, head: { sha: "head123" } },
    });

    const seedVerdict = () =>
      store.appendEvent({
        kind: "verdict",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head123",
        body: {
          verdict: {
            kind: "verified",
            agent: { badge: "JyP9UUMcDCwgk4fy8a9dH", ownerAccount: OWNER, tokenId: TOKEN },
          },
        },
      });

    it("refunds the deposit and records the merge when the PR is merged", async () => {
      seedVerdict();
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = nock(API).post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});

      await run(healthyRegistry(), closeEvent(true), "close", "pull_request");

      expect(github.isDone()).toBe(true);
      expect(await statusOf()).toBe("released");
      expect(sent.comment?.body).toMatch(/refunded the 10 CCD deposit/);
      expect(store.events().map((e) => e.kind)).toEqual(["verdict", "merged", "released"]);
      expect(store.agentHas("merged", "JyP9UUMcDCwgk4fy8a9dH")).toBe(true);
    });

    it("refunds a declined PR too, without counting it as merged", async () => {
      seedVerdict();
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      nock(API).post(`${REPO}/issues/1/comments`).reply(201, {});
      await run(healthyRegistry(), closeEvent(false), "close", "pull_request");
      expect(await statusOf()).toBe("released");
      expect(store.agentHas("merged", "JyP9UUMcDCwgk4fy8a9dH")).toBe(false);
    });

    const commentEvent = (body: string, login = "Omoboi-dev", type = "User") => ({
      action: "created",
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      issue: { number: 1, pull_request: { url: "x" } },
      comment: { body, user: { login, type } },
    });

    it("forfeits the deposit to the maintainer on /byline spam and closes the PR", async () => {
      seedVerdict();
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      // The recipient comes from the deposit on chain, so byline.yml is not read here.
      const github = nock(API)
        .get(`${REPO}/collaborators/Omoboi-dev/permission`)
        .reply(200, { permission: "admin", role_name: "admin" })
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, state: "open" })
        .patch(`${REPO}/pulls/1`, capture("close"))
        .reply(200, {})
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});

      await run(healthyRegistry(), commentEvent("/byline spam"), "spam", "issue_comment");

      expect(github.isDone()).toBe(true);
      expect(await statusOf()).toBe("forfeited");
      expect(sent.close).toEqual({ state: "closed" });
      expect(sent.comment?.body).toContain(`was paid to \`${MAINTAINER}\`, the maintainer account`);
      expect(sent.comment?.body).not.toMatch(/@\w/);
      expect(store.agentHas("spam", "JyP9UUMcDCwgk4fy8a9dH")).toBe(true);
    });

    it("keeps a deposit that names no recipient held on /byline spam", async () => {
      seedVerdict();
      mock.hold(KEY, TOKEN, 10_000_000n, { ...TERMS, forfeitTo: null });
      // The recipient comes from the deposit on chain, so byline.yml is not read here.
      const github = nock(API)
        .get(`${REPO}/collaborators/Omoboi-dev/permission`)
        .reply(200, { permission: "admin", role_name: "admin" })
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, state: "open" })
        .patch(`${REPO}/pulls/1`, capture("close"))
        .reply(200, {})
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});

      await run(healthyRegistry(), commentEvent("/byline spam"), "spam-none", "issue_comment");

      expect(github.isDone()).toBe(true);
      expect(await statusOf()).toBe("held");
      expect(sent.comment?.body).toMatch(/names no maintainer account to pay, so it stays held/);
    });

    const recheckComment = (login: string) => ({
      action: "created",
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      issue: { number: 1, pull_request: { url: "x" }, user: { login: AGENT } },
      comment: { body: "/byline recheck", user: { login, type: "User" } },
    });

    it("re-checks when the PR author comments /byline recheck", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = verifiedWithPolicy()
        .get(`${REPO}/pulls/1`)
        .reply(200, {
          number: 1,
          state: "open",
          head: { sha: "head123" },
          user: { login: AGENT },
          author_association: "NONE",
          labels: [],
        });
      await run(healthyRegistry(), recheckComment(AGENT), "recheck-cmd", "issue_comment");

      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
    });

    it("ignores /byline recheck from someone who is neither the author nor a writer", async () => {
      const github = nock(API)
        .get(`${REPO}/collaborators/drive-by/permission`)
        .reply(200, { permission: "read", role_name: "read" });
      await run(healthyRegistry(), recheckComment("drive-by"), "recheck-cmd2", "issue_comment");

      expect(github.isDone()).toBe(true);
      expect(sent.check).toBeUndefined();
      expect(store.events()).toEqual([]);
    });

    it("never touches another agent's deposit under the same PR key", async () => {
      seedVerdict();
      mock.hold(KEY, "7", 1n);
      await run(healthyRegistry(), closeEvent(false), "close-other", "pull_request");

      expect(errors).toEqual([]);
      expect(await statusOf("7")).toBe("held");
      expect(store.events().map((e) => e.kind)).toEqual(["verdict"]);
    });

    it("ignores /byline spam from someone without write access", async () => {
      mock.hold(KEY, TOKEN, 10_000_000n, TERMS);
      const github = nock(API)
        .get(`${REPO}/collaborators/drive-by/permission`)
        .reply(200, { permission: "read", role_name: "read" });
      await run(
        healthyRegistry(),
        commentEvent("/byline spam", "drive-by"),
        "spam2",
        "issue_comment",
      );

      expect(github.isDone()).toBe(true);
      expect(await statusOf()).toBe("held");
      expect(store.events()).toEqual([]);
    });

    it("ignores bots and other commands without calling GitHub", async () => {
      await run(
        healthyRegistry(),
        commentEvent("/byline spam", "some-bot[bot]", "Bot"),
        "b1",
        "issue_comment",
      );
      await run(healthyRegistry(), commentEvent("/byline dance"), "b2", "issue_comment");
      await run(healthyRegistry(), commentEvent("looks like spam to me"), "b3", "issue_comment");
      expect(errors).toEqual([]);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it("keeps a required deposit after an agent is flagged as spam", async () => {
      store.appendEvent({
        kind: "merged",
        repo: "o/r",
        pr: 1,
        headSha: "x",
        body: { badge: "JyP9UUMcDCwgk4fy8a9dH" },
      });
      store.appendEvent({
        kind: "spam",
        repo: "o/r",
        pr: 2,
        headSha: "y",
        body: { badge: "JyP9UUMcDCwgk4fy8a9dH" },
      });
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("action_required");
    });
  });

  describe("vouch sync", () => {
    const BADGE = "JyP9UUMcDCwgk4fy8a9dH";
    const VOUCH_POLICY = "vouch:\n  enabled: true\n";
    const TD = "# Vouched users\nalice\nzed\n";
    const VOUCH_FILE = /\/contents\/\.github(%2F|\/)VOUCHED\.td/;
    const ROOT_FILE = /\/contents\/VOUCHED\.td/;
    const BRANCH_REF = `${REPO}/git/ref/heads%2Fbyline%2Fvouch-${AGENT}`;

    const merged = {
      action: "closed",
      number: 1,
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      pull_request: { number: 1, merged: true, user: { login: AGENT }, head: { sha: "head123" } },
    };

    const seedVerified = (githubLogin: string = AGENT) =>
      store.appendEvent({
        kind: "verdict",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head123",
        body: { verdict: { kind: "verified", agent: { badge: BADGE, githubLogin } } },
      });

    const file = (text: string) => ({
      type: "file",
      sha: "filesha",
      content: Buffer.from(text).toString("base64"),
    });

    const upToFile = (td: string | null, yaml = VOUCH_POLICY) => {
      const scope = policy(nock(API), yaml)
        .get(REPO)
        .reply(200, { default_branch: "main" })
        .get(VOUCH_FILE)
        .query(true);
      return td === null
        ? scope.reply(404).get(ROOT_FILE).query(true).reply(404)
        : scope.reply(200, file(td));
    };

    it("opens a PR adding the agent to VOUCHED.td once its PR is merged", async () => {
      seedVerified();
      const github = upToFile(TD)
        .get(BRANCH_REF)
        .reply(404)
        .get(`${REPO}/git/ref/heads%2Fmain`)
        .reply(200, { object: { sha: "basesha" } })
        .post(`${REPO}/git/refs`, capture("ref"))
        .reply(201, {})
        .put(VOUCH_FILE, capture("file"))
        .reply(200, {})
        .post(`${REPO}/pulls`, capture("pr"))
        .reply(201, { number: 7, html_url: "https://github.com/x/pull/7" });

      await run(healthyRegistry(), merged, "merge", "pull_request");

      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(sent.ref).toEqual({ ref: `refs/heads/byline/vouch-${AGENT}`, sha: "basesha" });
      expect(sent.file).toMatchObject({ branch: `byline/vouch-${AGENT}`, sha: "filesha" });
      expect(Buffer.from(sent.file?.content as string, "base64").toString()).toBe(
        `# Vouched users\nalice\ngithub:${AGENT} verified via Concordium agent ${BADGE}\nzed\n`,
      );
      expect(sent.pr).toMatchObject({ head: `byline/vouch-${AGENT}`, base: "main" });
      expect(sent.pr?.body).not.toMatch(/@\w/);
      expect(store.events().at(-1)).toMatchObject({
        kind: "vouch_pr",
        body: { badge: BADGE, login: AGENT, vouchPr: 7, file: ".github/VOUCHED.td" },
      });
      expect(store.verifyChain()).toBeNull();
    });

    it("leaves a handle that is already listed, even a denounced one", async () => {
      seedVerified();
      const github = upToFile(`alice\n-github:${AGENT} spam\n`);
      await run(healthyRegistry(), merged, "merge", "pull_request");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it("does not ask again once its branch exists", async () => {
      seedVerified();
      const github = upToFile(TD)
        .get(BRANCH_REF)
        .reply(200, { object: { sha: "x" } });
      await run(healthyRegistry(), merged, "merge", "pull_request");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
    });

    it("never creates a Vouch file the repo does not have", async () => {
      seedVerified();
      const github = upToFile(null);
      await run(healthyRegistry(), merged, "merge", "pull_request");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(store.events().map((e) => e.kind)).toEqual(["verdict", "merged"]);
    });

    it("does nothing unless the policy turns it on", async () => {
      seedVerified();
      const github = policy(nock(API), null);
      await run(healthyRegistry(), merged, "merge", "pull_request");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
    });

    it("skips unverified PRs and logins that are not GitHub logins without calling GitHub", async () => {
      await run(healthyRegistry(), merged, "m1", "pull_request");
      seedVerified("evil\n-alice");
      await run(healthyRegistry(), merged, "m2", "pull_request");
      expect(errors).toEqual([]);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it("does not judge its own Vouch PR", async () => {
      const event = prEvent();
      Object.assign(event.pull_request, {
        user: { login: "byline[bot]", type: "Bot" },
        head: {
          sha: "head123",
          ref: `byline/vouch-${AGENT}`,
          repo: { full_name: "bluebridgehq/byline-demo" },
        },
      });
      Object.assign(event.repository, { full_name: "bluebridgehq/byline-demo" });
      await run(healthyRegistry(), event);
      expect(errors).toEqual([]);
      expect(store.events()).toEqual([]);
    });
  });

  describe("/byline report", () => {
    const reportEvent = (login: string, author = AGENT) => ({
      action: "created",
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      issue: { number: 1, pull_request: { url: "x" }, user: { login: author } },
      comment: { body: "/byline report", user: { login, type: "User" } },
    });

    beforeEach(() => {
      store.appendEvent({
        kind: "verdict",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head123",
        body: {
          verdict: { kind: "verified", agent: { badge: "JyP9UUMcDCwgk4fy8a9dH", tokenId: "1567" } },
          outcome: "verified",
          conclusion: "success",
        },
      });
    });

    it("posts the evidence pack for the PR's author without a permission lookup", async () => {
      const github = nock(API).post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});
      await run(healthyRegistry(), reportEvent(AGENT.toUpperCase()), "r1", "issue_comment");

      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      const body = sent.comment?.body as string;
      expect(body).toContain("## Byline evidence pack for bluebridgehq/byline-demo#1");
      expect(body).toContain("**Verified agent** (check: success)");
      expect(body).toContain("- Chain: intact");
      expect(body).not.toMatch(/(^|\s)@\w/);
    });

    it("posts it for a maintainer with write access", async () => {
      const github = nock(API)
        .get(`${REPO}/collaborators/Omoboi-dev/permission`)
        .reply(200, { permission: "write", role_name: "write" })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await run(healthyRegistry(), reportEvent("Omoboi-dev"), "r2", "issue_comment");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(sent.comment?.body).toContain("Requested by `Omoboi-dev`");
    });

    it("ignores anyone else, and adds nothing to the log", async () => {
      const github = nock(API)
        .get(`${REPO}/collaborators/drive-by/permission`)
        .reply(200, { permission: "read", role_name: "read" });
      await run(healthyRegistry(), reportEvent("drive-by"), "r3", "issue_comment");
      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(sent.comment).toBeUndefined();
      expect(store.events()).toHaveLength(1);
    });
  });

  describe("/byline bounty", () => {
    const BADGE = "JyP9UUMcDCwgk4fy8a9dH";
    const WALLET = "4STiUSkziZRPMAon9qNE9rnVe26tzdTb9GuUZoFB1M4mLisqZa";
    const BOUNTY_POLICY = "bounty:\n  enabled: true\n  max_amount: 20\n";
    let paid: { prKey: string; agentWallet: string; amount: string }[];
    let refuse: string | undefined;

    const bountyEvent = (body: string, login = "Omoboi-dev") => ({
      action: "created",
      repository: { owner: { login: "bluebridgehq" }, name: "byline-demo" },
      issue: { number: 1, pull_request: { url: "x" }, user: { login: AGENT } },
      comment: { body, user: { login, type: "User" } },
    });

    // A registry whose card pays out to WALLET.
    const payingRegistry = (): Registry => ({
      ...healthyRegistry(),
      fetchCard: async () => ({
        sha256Hex: "ab".repeat(32),
        githubLogin: AGENT,
        agentWallet: WALLET,
      }),
    });

    const runBounty = async (
      body: string,
      id: string,
      login?: string,
      bountyRepos: string[] | null = null,
    ) => {
      const probot = new Probot({
        githubToken: "test",
        Octokit: ProbotOctokit.defaults({
          retry: { enabled: false },
          throttle: { enabled: false },
        }),
      });
      const queue = new KeyedQueue((_, err) => errors.push(err));
      probot.load(
        createApp({
          registry: payingRegistry(),
          store,
          queue,
          deposits: null,
          bounties: {
            tokenId: "EUDemo",
            pay: async (prKey, agentWallet, amount) => {
              if (refuse) throw new BountyRefused(refuse);
              paid.push({ prKey, agentWallet, amount });
              return { txHash: "cd".repeat(32) };
            },
          },
          bountyRepos,
        }),
      );
      await probot.receive({
        id,
        name: "issue_comment",
        // biome-ignore lint/suspicious/noExplicitAny: minimal webhook payload for the test
        payload: bountyEvent(body, login) as any,
      });
      await queue.idle();
    };

    const writer = (yaml: string | null = BOUNTY_POLICY) =>
      policy(
        nock(API)
          .get(`${REPO}/collaborators/Omoboi-dev/permission`)
          .reply(200, { permission: "write", role_name: "write" }),
        yaml,
      );

    beforeEach(() => {
      paid = [];
      refuse = undefined;
      store.appendEvent({
        kind: "verdict",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head123",
        body: {
          verdict: {
            kind: "verified",
            agent: {
              badge: BADGE,
              pubKeyHex: "28".repeat(32),
              ownerAccount: "4Ayv",
              tokenId: "1646",
            },
          },
        },
      });
    });

    it("pays the wallet on the agent's card for a merged PR and logs it", async () => {
      const github = writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: true })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b1");

      expect(errors).toEqual([]);
      expect(github.isDone()).toBe(true);
      expect(paid).toEqual([
        { prKey: "bluebridgehq/byline-demo#1", agentWallet: WALLET, amount: "5" },
      ]);
      expect(sent.comment?.body).toMatch(
        /paid a bounty of 5 EUDemo to agent `JyP9UUMcDCwgk4fy8a9dH`/,
      );
      expect(sent.comment?.body).not.toMatch(/(^|\s)@\w/);
      expect(store.events().at(-1)).toMatchObject({
        kind: "bounty",
        body: { badge: BADGE, amount: "5", token: "EUDemo", to: WALLET, by: "Omoboi-dev" },
      });
    });

    it("pays no bounty to a mainnet agent, since bounties run on testnet", async () => {
      store.appendEvent({
        kind: "verdict",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head124",
        body: {
          verdict: {
            kind: "verified",
            agent: {
              badge: "Mf22oZ563NoeetRU9TVFn",
              pubKeyHex: "28".repeat(32),
              ownerAccount: "4Ayv",
              tokenId: "3",
              network: "mainnet",
            },
          },
        },
      });
      writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: true })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b8");
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(/registered on Concordium mainnet/);
    });

    it("refuses a PR that is not merged", async () => {
      writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: false })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b2");
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(/merged pull requests only/);
    });

    it.each([
      ["a bad amount", "/byline bounty lots", /usage/],
      ["more than max_amount", "/byline bounty 21", /largest bounty this repo allows is 20 EUDemo/],
    ])("refuses %s before touching the PR", async (_, body, reply) => {
      writer().post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});
      await runBounty(body, `b-${body}`);
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(reply);
    });

    it("says so when bounties are off for the repo", async () => {
      writer(null).post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});
      await runBounty("/byline bounty 5", "b3");
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(/not turned on/);
    });

    it("pays only once per PR", async () => {
      store.appendEvent({
        kind: "bounty",
        repo: "bluebridgehq/byline-demo",
        pr: 1,
        headSha: "head123",
        body: { badge: BADGE, amount: "5" },
      });
      writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: true })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b4");
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(/already paid/);
    });

    it("explains a payment the token refuses, without logging a bounty", async () => {
      refuse = "The agent's wallet is not on the EUDemo allow list.";
      writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: true })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b5");
      expect(errors).toEqual([]);
      expect(sent.comment?.body).toMatch(/no bounty was paid\. The agent's wallet is not on/);
      expect(store.events().some((e) => e.kind === "bounty")).toBe(false);
    });

    it("refuses a repo outside BOUNTY_REPOS, so other installs cannot spend the account", async () => {
      writer().post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});
      await runBounty("/byline bounty 5", "b7", undefined, ["someone/else"]);
      expect(paid).toEqual([]);
      expect(sent.comment?.body).toMatch(/only pays on the repos its operator chose/);
    });

    it("pays on a repo listed in BOUNTY_REPOS", async () => {
      writer()
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, merged: true })
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});
      await runBounty("/byline bounty 5", "b8", undefined, [
        "someone/else",
        "bluebridgehq/byline-demo",
      ]);
      expect(paid).toHaveLength(1);
    });

    it("reads BOUNTY_REPOS as a comma separated list, any case", () => {
      expect(bountyReposFromEnv({ BOUNTY_REPOS: " BlueBridgeHQ/Byline-Demo, a/b ," })).toEqual([
        "bluebridgehq/byline-demo",
        "a/b",
      ]);
      expect(bountyReposFromEnv({})).toBeNull();
    });

    it("reads mainnet unless MAINNET_READS is off or Byline already runs on mainnet", () => {
      expect(mainnetRegistryFromEnv({})).not.toBeNull();
      expect(mainnetRegistryFromEnv({ MAINNET_READS: "off" })).toBeNull();
      expect(mainnetRegistryFromEnv({ CONCORDIUM_NETWORK: "mainnet" })).toBeNull();
    });

    it("ignores someone without write access", async () => {
      const github = nock(API)
        .get(`${REPO}/collaborators/drive-by/permission`)
        .reply(200, { permission: "read", role_name: "read" });
      await runBounty("/byline bounty 5", "b6", "drive-by");
      expect(github.isDone()).toBe(true);
      expect(paid).toEqual([]);
      expect(sent.comment).toBeUndefined();
    });
  });
});
