import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  type LiveOptions,
  type LivePorts,
  type LiveRun,
  LiveRunner,
  liveHandler,
} from "../src/live.ts";
import { Store } from "../src/store.ts";

const REPO = "bluebridgehq/byline-demo";
const TX = "a".repeat(64);

type Fake = {
  ports: LivePorts;
  calls: string[];
  store: Store;
};

/** Ports that act like GitHub, the chain and Byline itself, writing to the log as Byline would. */
function fake(
  opts: { needsDeposit?: boolean; silent?: boolean; dropOpened?: boolean; balance?: bigint } = {},
): Fake {
  const store = new Store();
  const calls: string[] = [];
  let sha = "";
  const verdict = (conclusion: string, closed = false) =>
    store.appendEvent({
      kind: "verdict",
      repo: REPO,
      pr: 7,
      headSha: sha,
      body: { conclusion, closed },
    });
  const ports: LivePorts = {
    repo: REPO,
    badge: "Badge123",
    async openPr(o) {
      calls.push(`open ${o.sign ? "signed" : "unsigned"}`);
      sha = o.sign ? "signedsha" : "plainsha";
      if (!opts.silent && !opts.dropOpened) {
        if (!o.sign) verdict("failure", true);
        else verdict(opts.needsDeposit === false ? "success" : "action_required");
      }
      return { number: 7, url: "https://github.com/x/7", sha, branch: o.branch };
    },
    async agentComment(_pr, body) {
      calls.push(`comment ${body}`);
      if (opts.silent) return;
      if (sha === "plainsha") verdict("failure", true);
      else verdict("success");
    },
    async deleteBranch(branch) {
      calls.push(`delete ${branch.split("/")[0]}`);
    },
    async payDeposit(key, micro) {
      calls.push(`deposit ${key} ${micro}`);
      return { txHash: TX };
    },
    ownerBalanceMicroCcd: async () => opts.balance ?? 1_000_000_000n,
    depositMicroCcd: async () => 10_000_000n,
    async merge() {
      calls.push("merge");
      store.appendEvent({
        kind: "released",
        repo: REPO,
        pr: 7,
        headSha: sha,
        body: { txHash: TX },
      });
    },
    async markSpam() {
      calls.push("spam");
      store.appendEvent({ kind: "spam", repo: REPO, pr: 7, headSha: sha, body: { txHash: TX } });
    },
    async close() {
      calls.push("close");
      store.appendEvent({
        kind: "released",
        repo: REPO,
        pr: 7,
        headSha: sha,
        body: { txHash: TX },
      });
    },
  };
  return { ports, calls, store };
}

const quick: LiveOptions = {
  pollMs: 1,
  stepTimeoutMs: 300,
  nudgeAfterMs: 50,
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 1))),
};

async function until(run: LiveRun, states: LiveRun["state"][]) {
  for (let i = 0; i < 500 && !states.includes(run.state); i++) {
    await new Promise((r) => setTimeout(r, 2));
  }
  return run;
}

describe("LiveRunner", () => {
  it("runs a signed PR through deposit, a merge by the judge and the refund", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run, key } = await runner.start("signed");
    await until(run, ["awaiting_judge"]);
    expect(run.steps.map((s) => s.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "active",
      "pending",
    ]);
    runner.act(run.id, "merge", key);
    await until(run, ["done", "failed"]);
    expect(run.state).toBe("done");
    expect(run.action).toBe("merge");
    expect(f.calls).toEqual([
      "open signed",
      `deposit ${REPO}#7 10000000`,
      "comment /byline recheck",
      "merge",
      "delete live",
    ]);
    const settle = run.steps.at(-1);
    expect(settle?.links[0]?.label).toBe("Refund transaction");
    expect(settle?.links[1]?.url).toBe("/a/Badge123");
  });

  it("forfeits the deposit when the judge marks the PR as spam", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run, key } = await runner.start("signed");
    await until(run, ["awaiting_judge"]);
    runner.act(run.id, "spam", key);
    await until(run, ["done", "failed"]);
    expect(run.state).toBe("done");
    expect(f.calls).toContain("spam");
    expect(run.steps.at(-1)?.links[0]?.label).toBe("Forfeit transaction");
  });

  it("skips the deposit when the check is green at once", async () => {
    const f = fake({ needsDeposit: false });
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run } = await runner.start("signed");
    await until(run, ["awaiting_judge"]);
    expect(run.steps.map((s) => s.state).slice(0, 4)).toEqual([
      "done",
      "done",
      "skipped",
      "skipped",
    ]);
    expect(f.calls.some((c) => c.startsWith("deposit"))).toBe(false);
  });

  it("shows an unsigned PR failing the check and being closed", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run } = await runner.start("unsigned");
    await until(run, ["done", "failed"]);
    expect(run.state).toBe("done");
    expect(run.steps.every((s) => s.state === "done")).toBe(true);
    expect(f.calls).toEqual(["open unsigned", "delete live"]);
  });

  it("asks Byline to look again when GitHub drops the opened event", async () => {
    const f = fake({ dropOpened: true });
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run } = await runner.start("unsigned");
    await until(run, ["done", "failed"]);
    expect(run.state).toBe("done");
    expect(f.calls).toEqual(["open unsigned", "comment /byline recheck", "delete live"]);
  });

  it("closes the PR, which refunds it, when nobody decides in time", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, { ...quick, judgeTimeoutMs: 5 });
    const { run } = await runner.start("signed");
    await until(run, ["done", "failed"]);
    expect(run.action).toBe("timeout");
    expect(f.calls).toContain("close");
    expect(run.state).toBe("done");
  });

  it("fails cleanly and closes the PR when Byline never answers", async () => {
    const f = fake({ silent: true });
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run } = await runner.start("signed");
    await until(run, ["done", "failed"]);
    expect(run.state).toBe("failed");
    expect(run.error).toBe("Byline did not answer in time.");
    expect(f.calls).toEqual(["open signed", "comment /byline recheck", "close", "delete live"]);
    expect((await runner.status()).current).toBeUndefined();
  });

  it("runs one at a time, within the hourly limit, and pauses on a low balance", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, { ...quick, runsPerHour: 1 });
    const { run, key } = await runner.start("signed");
    await expect(runner.start("signed")).rejects.toThrow(/in progress/);
    await until(run, ["awaiting_judge"]);
    runner.act(run.id, "merge", key);
    await until(run, ["done"]);
    await expect(runner.start("signed")).rejects.toThrow(/hourly limit/);
    expect(await runner.status()).toMatchObject({ runsPerHour: 1, runsLeftThisHour: 0 });

    const poor = fake({ balance: 1n });
    const paused = new LiveRunner(poor.ports, () => poor.store, quick);
    expect((await paused.status()).blocked).toMatch(/balance is low/);
    await expect(paused.start("signed")).rejects.toThrow(/balance is low/);
  });

  it("refuses a decision for a run that is not waiting for one", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run, key } = await runner.start("unsigned");
    expect(() => runner.act(run.id, "merge", key)).toThrow(/not waiting/);
    expect(() => runner.act("nope", "merge", key)).toThrow(/not waiting/);
  });

  it("lets only the person who started a run decide it", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const { run, key } = await runner.start("signed");
    await until(run, ["awaiting_judge"]);
    expect(() => runner.act(run.id, "spam", "someone else")).toThrow(/started this run/);
    expect(run.state).toBe("awaiting_judge");
    runner.act(run.id, "merge", key);
    await until(run, ["done"]);
  });
});

function call(method: string, url: string, body?: unknown) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as IncomingMessage;
  req.method = method;
  req.url = url;
  const out: { status?: number; body?: unknown } = {};
  const res = {
    writeHead(status: number) {
      out.status = status;
      return this;
    },
    end(text: string) {
      out.body = JSON.parse(text);
    },
  } as unknown as ServerResponse;
  return { req, res, out };
}

describe("liveHandler", () => {
  it("says live runs are off when the server has none", async () => {
    const { req, res, out } = call("GET", "/api/live");
    expect(await liveHandler(() => null)(req, res)).toBe(true);
    expect(out.body).toMatchObject({ enabled: false });
  });

  it("starts a run, serves it and takes the judge's decision", async () => {
    const f = fake();
    const runner = new LiveRunner(f.ports, () => f.store, quick);
    const handle = liveHandler(() => runner);

    const bad = call("POST", "/api/live/start", { scenario: "other" });
    await handle(bad.req, bad.res);
    expect(bad.out.status).toBe(400);

    const start = call("POST", "/api/live/start", { scenario: "signed" });
    await handle(start.req, start.res);
    expect(start.out.status).toBe(202);
    const { id, key } = start.out.body as LiveRun & { key: string };
    await until(runner.get(id) as LiveRun, ["awaiting_judge"]);

    const get = call("GET", `/api/live/${id}`);
    await handle(get.req, get.res);
    expect(get.out.body).toMatchObject({ id, state: "awaiting_judge" });

    const stranger = call("POST", `/api/live/${id}/act`, { action: "merge" });
    await handle(stranger.req, stranger.res);
    expect(stranger.out.status).toBe(403);
    const status = call("GET", "/api/live");
    await handle(status.req, status.res);
    expect(JSON.stringify(status.out.body)).not.toContain(key);

    const act = call("POST", `/api/live/${id}/act`, { action: "merge", key });
    await handle(act.req, act.res);
    expect(act.out.status).toBe(200);
    await until(runner.get(id) as LiveRun, ["done"]);

    const other = call("GET", "/somewhere");
    expect(await handle(other.req, other.res)).toBe(false);
  });
});
