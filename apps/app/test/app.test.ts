import nock from "nock";
import { Probot, ProbotOctokit } from "probot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "../../../packages/core/test/fixtures/ssh-signed-commit.json" with {
  type: "json",
};
import app, { CHECK_NAME } from "../src/app.ts";

const repo = { owner: { login: "bluebridgehq" }, name: "byline-demo" };
const prEvent = {
  action: "opened",
  repository: repo,
  pull_request: { number: 1, head: { sha: "head123" }, user: { login: "good-agent" } },
};

describe("Byline app", () => {
  let probot: Probot;

  beforeEach(() => {
    nock.disableNetConnect();
    probot = new Probot({
      githubToken: "test",
      Octokit: ProbotOctokit.defaults({
        retry: { enabled: false },
        throttle: { enabled: false },
      }),
    });
    probot.load(app);
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it("posts a neutral check listing signed and unsigned commits", async () => {
    let body: Record<string, unknown> = {};
    const github = nock("https://api.github.com")
      .get("/repos/bluebridgehq/byline-demo/pulls/1/commits")
      .query(true)
      .reply(200, [
        {
          sha: fixture.sha,
          commit: { verification: { signature: fixture.signature, payload: fixture.payload } },
        },
        { sha: "b".repeat(40), commit: { verification: { signature: null, payload: null } } },
      ])
      .post("/repos/bluebridgehq/byline-demo/check-runs", (b) => {
        body = b;
        return true;
      })
      .reply(201, {});

    // biome-ignore lint/suspicious/noExplicitAny: minimal webhook payload for the test
    await probot.receive({ id: "1", name: "pull_request", payload: prEvent as any });

    expect(github.isDone()).toBe(true);
    expect(body.name).toBe(CHECK_NAME);
    expect(body.head_sha).toBe("head123");
    expect(body.conclusion).toBe("neutral");
    const output = body.output as { title: string; summary: string };
    expect(output.title).toBe("1 of 2 commits carry a valid SSH signature");
    expect(output.summary).toContain("unsigned");
  });
});
