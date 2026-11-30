import { MockDepositClient } from "@byline/chain";
import { type DepositClient, type Registry, RegistryUnreachable } from "@byline/core";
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
  let deposits: DepositClient | null;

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
    probot.load(createApp({ registry, store, queue, deposits }));
    // biome-ignore lint/suspicious/noExplicitAny: minimal webhook payload for the test
    await probot.receive({ id: deliveryId, name: name as "pull_request", payload: event as any });
    await queue.idle();
  };

  beforeEach(() => {
    sent = {};
    store = new Store();
    errors = [];
    deposits = null;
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

  describe("deposits", () => {
    const KEY = "bluebridgehq/byline-demo#1";
    const OWNER = "4Ayv"; // ownerAccount of the agent in healthyRegistry()
    const MAINTAINER = "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t";
    const DEPOSIT_POLICY = `deposit:\n  required_for: new_agents\n  min_ccd: 10\nmaintainer_account: ${MAINTAINER}\n`;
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
      expect(output().summary).toContain(`byline deposit --pr ${KEY} --amount 10`);
      expect(sent.check?.actions).toEqual([
        expect.objectContaining({ identifier: "recheck_deposit", label: "Re-check deposit" }),
      ]);
    });

    it("goes green once the agent's owner has deposited enough", async () => {
      mock.hold(KEY, OWNER, 10_000_000n);
      const github = verifiedWithPolicy();
      await run(healthyRegistry());

      expect(github.isDone()).toBe(true);
      expect(sent.check?.conclusion).toBe("success");
      expect(output().title).toBe("Verified agent, deposit held");
      expect(sent.check?.actions).toBeUndefined();
    });

    it.each([
      ["dust", OWNER, 1n],
      ["someone else's deposit", "3h1jzjv3RZTfyhhMGCtNdPpFV4nV9kHg9MPGmYDKcNgAs5SeST", 10_000_000n],
    ])("does not accept %s", async (_, depositor, amount) => {
      mock.hold(KEY, depositor, amount);
      verifiedWithPolicy();
      await run(healthyRegistry());
      expect(sent.check?.conclusion).toBe("action_required");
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

    it("re-checks when the maintainer or agent presses the button", async () => {
      verifiedWithPolicy();
      await run(healthyRegistry(), prEvent(), "first");
      expect(sent.check?.conclusion).toBe("action_required");

      mock.hold(KEY, OWNER, 10_000_000n);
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
        body: { verdict: { kind: "verified", agent: { badge: "JyP9UUMcDCwgk4fy8a9dH" } } },
      });

    it("refunds the deposit and records the merge when the PR is merged", async () => {
      seedVerdict();
      mock.hold(KEY, OWNER, 10_000_000n);
      const github = nock(API).post(`${REPO}/issues/1/comments`, capture("comment")).reply(201, {});

      await run(healthyRegistry(), closeEvent(true), "close", "pull_request");

      expect(github.isDone()).toBe(true);
      expect(await mock.status(KEY)).toBe("released");
      expect(sent.comment?.body).toMatch(/refunded the 10 CCD deposit/);
      expect(store.events().map((e) => e.kind)).toEqual(["verdict", "merged", "released"]);
      expect(store.agentHas("merged", "JyP9UUMcDCwgk4fy8a9dH")).toBe(true);
    });

    it("refunds a declined PR too, without counting it as merged", async () => {
      seedVerdict();
      mock.hold(KEY, OWNER, 10_000_000n);
      nock(API).post(`${REPO}/issues/1/comments`).reply(201, {});
      await run(healthyRegistry(), closeEvent(false), "close", "pull_request");
      expect(await mock.status(KEY)).toBe("released");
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
      mock.hold(KEY, OWNER, 10_000_000n);
      const github = policy(
        nock(API)
          .get(`${REPO}/collaborators/Omoboi-dev/permission`)
          .reply(200, { permission: "admin", role_name: "admin" }),
        DEPOSIT_POLICY,
      )
        .get(`${REPO}/pulls/1`)
        .reply(200, { number: 1, state: "open" })
        .patch(`${REPO}/pulls/1`, capture("close"))
        .reply(200, {})
        .post(`${REPO}/issues/1/comments`, capture("comment"))
        .reply(201, {});

      await run(healthyRegistry(), commentEvent("/byline spam"), "spam", "issue_comment");

      expect(github.isDone()).toBe(true);
      expect(await mock.status(KEY)).toBe("forfeited");
      expect(sent.close).toEqual({ state: "closed" });
      expect(sent.comment?.body).toMatch(/paid to the maintainer account/);
      expect(sent.comment?.body).not.toMatch(/@\w/);
      expect(store.agentHas("spam", "JyP9UUMcDCwgk4fy8a9dH")).toBe(true);
    });

    it("ignores /byline spam from someone without write access", async () => {
      mock.hold(KEY, OWNER, 10_000_000n);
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
      expect(await mock.status(KEY)).toBe("held");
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
});
