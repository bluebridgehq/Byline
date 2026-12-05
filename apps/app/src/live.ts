import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { prKey } from "@byline/core";
import { Refused, readJson, sendError, sendJson } from "./cards.ts";
import { explorerTx } from "./report.ts";
import type { Store, StoredEvent } from "./store.ts";

/**
 * The live run on the judges page: Byline's demo agent opens a real PR on the demo repo, Byline
 * judges it, the agent pays its deposit, and the judge plays the maintainer (merge or spam).
 */

export type LiveScenario = "signed" | "unsigned";
export type JudgeAction = "merge" | "spam";

export type LiveLink = { label: string; url: string };
export type LiveStep = {
  id: string;
  label: string;
  state: "pending" | "active" | "done" | "skipped" | "failed";
  detail?: string;
  links: LiveLink[];
  at?: string;
};

export type LiveRun = {
  id: string;
  scenario: LiveScenario;
  state: "running" | "awaiting_judge" | "done" | "failed";
  pr?: { number: number; url: string };
  steps: LiveStep[];
  /** What the judge chose, or "timeout" when nobody did. */
  action?: JudgeAction | "timeout";
  /** When the judge's choice stops being waited for. */
  judgeBy?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
};

export type OpenedPr = { number: number; url: string; sha: string; branch: string };

/** Everything the runner does outside itself, so tests can stand in for GitHub and the chain. */
export type LivePorts = {
  /** owner/name of the repo the agent opens PRs on. */
  repo: string;
  /** The demo agent's badge, for links to its page. */
  badge: string;
  /** Opens a PR as the agent, from a fresh branch on its fork, signed or not. */
  openPr(opts: {
    branch: string;
    file: string;
    content: string;
    title: string;
    body: string;
    sign: boolean;
  }): Promise<OpenedPr>;
  agentComment(pr: number, body: string): Promise<void>;
  deleteBranch(branch: string): Promise<void>;
  /** Pays the deposit from the agent owner's account. */
  payDeposit(prKey: string, microCcd: bigint): Promise<{ txHash: string }>;
  ownerBalanceMicroCcd(): Promise<bigint>;
  /** The deposit the repo's policy asks for. */
  depositMicroCcd(): Promise<bigint>;
  /** Maintainer side, done by the Byline app itself. */
  merge(pr: number): Promise<void>;
  markSpam(pr: number): Promise<void>;
  close(pr: number): Promise<void>;
};

export type LiveOptions = {
  runsPerHour?: number;
  /** The button turns off below this owner balance. */
  minBalanceMicroCcd?: bigint;
  judgeTimeoutMs?: number;
  /** How long to wait for Byline to act on the PR at each step. */
  stepTimeoutMs?: number;
  /** When the agent asks Byline to look again, in case GitHub dropped the opened event. */
  nudgeAfterMs?: number;
  pollMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
};

export type LiveStatus = {
  enabled: boolean;
  /** Why a new run cannot start right now. */
  blocked?: string;
  runsPerHour: number;
  runsLeftThisHour: number;
  current?: LiveRun;
  repo: string;
  badge: string;
};

const STEPS: Record<LiveScenario, [string, string][]> = {
  signed: [
    ["open", "The agent opens a signed PR"],
    ["check", "Byline checks the agent on Concordium"],
    ["deposit", "The agent pays its refundable deposit"],
    ["green", "Byline sees the deposit and the check turns green"],
    ["judge", "You decide, as the maintainer"],
    ["settle", "Byline settles the deposit on chain"],
  ],
  unsigned: [
    ["open", "The agent opens a PR with an unsigned commit"],
    ["check", "Byline checks the commit signature"],
    ["closed", "The repo's policy closes the PR"],
  ],
};

class Abort extends Error {}

export class LiveRunner {
  private runs = new Map<string, LiveRun>();
  private started: number[] = [];
  private current?: LiveRun;
  private decisions = new Map<string, (a: JudgeAction) => void>();
  /** Only the person who started a run can decide it; everyone else can watch. */
  private keys = new Map<string, string>();
  private balance?: { micro: bigint; at: number };
  private readonly o: Required<LiveOptions>;

  constructor(
    private readonly ports: LivePorts,
    private readonly getStore: () => Store,
    opts: LiveOptions = {},
  ) {
    this.o = {
      runsPerHour: opts.runsPerHour ?? 6,
      minBalanceMicroCcd: opts.minBalanceMicroCcd ?? 50_000_000n,
      judgeTimeoutMs: opts.judgeTimeoutMs ?? 10 * 60_000,
      stepTimeoutMs: opts.stepTimeoutMs ?? 120_000,
      nudgeAfterMs: opts.nudgeAfterMs ?? 30_000,
      pollMs: opts.pollMs ?? 1500,
      now: opts.now ?? (() => new Date()),
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      log: opts.log ?? (() => {}),
    };
  }

  get(id: string): LiveRun | undefined {
    return this.runs.get(id);
  }

  private runsLeft(): number {
    const hourAgo = this.o.now().getTime() - 3_600_000;
    this.started = this.started.filter((t) => t > hourAgo);
    return Math.max(0, this.o.runsPerHour - this.started.length);
  }

  private async lowBalance(): Promise<boolean> {
    const now = this.o.now().getTime();
    if (!this.balance || now - this.balance.at > 60_000) {
      this.balance = { micro: await this.ports.ownerBalanceMicroCcd(), at: now };
    }
    return this.balance.micro < this.o.minBalanceMicroCcd;
  }

  async status(): Promise<LiveStatus> {
    const runsLeftThisHour = this.runsLeft();
    const base = {
      enabled: true,
      runsPerHour: this.o.runsPerHour,
      runsLeftThisHour,
      current: this.current,
      repo: this.ports.repo,
      badge: this.ports.badge,
    };
    const blocked = await this.blockedReason(runsLeftThisHour);
    return blocked ? { ...base, blocked } : base;
  }

  private async blockedReason(runsLeft: number): Promise<string | undefined> {
    if (this.current) return "A live run is in progress. Watch it, or try again when it ends.";
    if (runsLeft === 0) return "The hourly limit for live runs is used up. Try again later.";
    try {
      if (await this.lowBalance())
        return "The demo agent's testnet balance is low, so live runs are paused.";
    } catch {
      return "Concordium did not answer, so live runs are paused for now.";
    }
    return undefined;
  }

  /** Starts a run, or says why it cannot. The key is what lets its starter decide it. */
  async start(scenario: LiveScenario): Promise<{ run: LiveRun; key: string }> {
    const blocked = await this.blockedReason(this.runsLeft());
    if (blocked) throw new Refused(429, blocked);
    const now = this.o.now();
    const run: LiveRun = {
      id: randomBytes(9).toString("base64url"),
      scenario,
      state: "running",
      steps: STEPS[scenario].map(([id, label]) => ({ id, label, state: "pending", links: [] })),
      startedAt: now.toISOString(),
    };
    this.current = run;
    this.started.push(now.getTime());
    this.runs.set(run.id, run);
    const key = randomBytes(18).toString("base64url");
    this.keys.set(run.id, key);
    for (const old of [...this.runs.keys()].slice(0, -20)) {
      this.runs.delete(old);
      this.keys.delete(old);
    }
    void this.execute(run);
    return { run, key };
  }

  /** The judge's call on a run that is waiting for one. */
  act(id: string, action: JudgeAction, key: string): LiveRun {
    const run = this.runs.get(id);
    const decide = this.decisions.get(id);
    if (!run || !decide) throw new Refused(409, "This run is not waiting for a decision.");
    if (key !== this.keys.get(id)) {
      throw new Refused(403, "Only the person who started this run can decide it.");
    }
    decide(action);
    return run;
  }

  private async execute(run: LiveRun): Promise<void> {
    let branch: string | undefined;
    try {
      const pr = await this.step(run, "open", async (s) => {
        const opened = await this.openPr(run);
        branch = opened.branch;
        run.pr = { number: opened.number, url: opened.url };
        s.links.push({ label: `PR #${opened.number}`, url: opened.url });
        return opened;
      });
      if (run.scenario === "unsigned") await this.unsigned(run, pr);
      else await this.signed(run, pr);
      run.state = "done";
    } catch (err) {
      run.state = "failed";
      run.error =
        err instanceof Abort ? err.message : `Something went wrong: ${(err as Error).message}`;
      this.o.log(`live run ${run.id} failed`, err);
      for (const s of run.steps) if (s.state === "active") s.state = "failed";
      // Never leave a run's PR open: closing it also refunds a deposit that was paid.
      if (run.pr) await this.ports.close(run.pr.number).catch(() => {});
    } finally {
      this.decisions.delete(run.id);
      run.finishedAt = this.o.now().toISOString();
      if (this.current === run) this.current = undefined;
      if (branch) await this.ports.deleteBranch(branch).catch(() => {});
    }
  }

  private openPr(run: LiveRun): Promise<OpenedPr> {
    const signed = run.scenario === "signed";
    return this.ports.openPr({
      branch: `live/${run.id}`,
      file: `notes/live-${run.id}.md`,
      content: signed
        ? `# Live run ${run.id}\n\nA small note from Byline's demo agent, opened from the judges page.\n`
        : `A change from a commit that is not signed (live run ${run.id}).\n`,
      title: signed ? "docs: add a live run note" : "docs: unsigned note",
      body: "Opened by Byline's demo agent from the live run on the judges page.",
      sign: signed,
    });
  }

  private async unsigned(run: LiveRun, pr: OpenedPr): Promise<void> {
    const verdict = await this.step(run, "check", async (s) => {
      const v = await this.firstVerdict(pr);
      s.detail = checkTitle(v);
      if (v.body.conclusion !== "failure")
        throw new Abort(`The check came back ${v.body.conclusion}.`);
      return v;
    });
    await this.step(run, "closed", async (s) => {
      if (!verdict.body.closed) throw new Abort("The PR was not closed.");
      s.detail = "Closed with a comment that says why, and labelled unverified-agent.";
      s.links.push({ label: `PR #${pr.number}`, url: pr.url });
    });
  }

  private async signed(run: LiveRun, pr: OpenedPr): Promise<void> {
    const first = await this.step(run, "check", async (s) => {
      const v = await this.firstVerdict(pr);
      s.detail = checkTitle(v);
      if (v.body.conclusion === "failure") throw new Abort(`The check failed: ${checkTitle(v)}`);
      return v;
    });

    if (first.body.conclusion === "success") {
      this.skip(run, "deposit", "This agent needs no deposit right now.");
      this.skip(run, "green", "The check was green straight away.");
    } else {
      await this.step(run, "deposit", async (s) => {
        const amount = await this.ports.depositMicroCcd();
        const { txHash } = await this.ports.payDeposit(
          prKey(...repoParts(this.ports.repo), pr.number),
          amount,
        );
        s.detail = `${Number(amount) / 1_000_000} CCD locked in Byline's deposit contract, for this PR only.`;
        s.links.push({ label: "Deposit transaction", url: explorerTx(txHash) });
      });
      await this.step(run, "green", async (s) => {
        let after = first.seq;
        for (let attempt = 0; attempt < 4; attempt++) {
          await this.ports.agentComment(pr.number, "/byline recheck");
          const v = await this.waitVerdict(pr, after);
          if (v.body.conclusion === "success") {
            s.detail = checkTitle(v);
            return;
          }
          after = v.seq;
          await this.o.sleep(5000);
        }
        throw new Abort("The check did not turn green after the deposit.");
      });
    }

    const action = await this.step(run, "judge", async (s) => {
      run.state = "awaiting_judge";
      run.judgeBy = new Date(this.o.now().getTime() + this.o.judgeTimeoutMs).toISOString();
      const chosen = await this.waitForJudge(run);
      run.state = "running";
      run.action = chosen;
      s.detail =
        chosen === "merge"
          ? "You merged the PR."
          : chosen === "spam"
            ? "You marked the PR as spam."
            : "Nobody decided in time, so the PR was closed.";
      return chosen;
    });

    await this.step(run, "settle", async (s) => {
      const from = this.lastSeq(pr.number);
      if (action === "merge") await this.ports.merge(pr.number);
      else if (action === "spam") await this.ports.markSpam(pr.number);
      else await this.ports.close(pr.number);
      const kinds = action === "spam" ? ["spam"] : ["released"];
      const settled = await this.waitEvent(pr.number, from, (e) => kinds.includes(e.kind));
      const tx = typeof settled?.body.txHash === "string" ? settled.body.txHash : undefined;
      if (action === "spam") {
        s.detail = tx
          ? "The deposit was paid to the maintainer account."
          : "The PR was closed as spam.";
      } else {
        s.detail = tx ? "The deposit went straight back to the agent owner." : "The PR was closed.";
      }
      if (tx)
        s.links.push({
          label: action === "spam" ? "Forfeit transaction" : "Refund transaction",
          url: explorerTx(tx),
        });
      if (action === "merge")
        s.links.push({ label: "The agent's record", url: `/a/${this.ports.badge}` });
    });
  }

  private waitForJudge(run: LiveRun): Promise<JudgeAction | "timeout"> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.decisions.delete(run.id);
        resolve("timeout");
      }, this.o.judgeTimeoutMs);
      this.decisions.set(run.id, (a) => {
        clearTimeout(timer);
        this.decisions.delete(run.id);
        resolve(a);
      });
    });
  }

  private async step<T>(run: LiveRun, id: string, fn: (s: LiveStep) => Promise<T>): Promise<T> {
    const s = run.steps.find((x) => x.id === id);
    if (!s) throw new Error(`no step ${id}`);
    s.state = "active";
    s.at = this.o.now().toISOString();
    const out = await fn(s);
    s.state = "done";
    return out;
  }

  private skip(run: LiveRun, id: string, detail: string): void {
    const s = run.steps.find((x) => x.id === id);
    if (s) Object.assign(s, { state: "skipped", detail, at: this.o.now().toISOString() });
  }

  private lastSeq(pr: number): number {
    return this.getStore().eventsForPr(this.ports.repo, pr).at(-1)?.seq ?? 0;
  }

  /** Byline's first verdict. GitHub now and then drops a webhook, so the agent asks once more. */
  private async firstVerdict(pr: OpenedPr): Promise<StoredEvent> {
    try {
      return await this.waitVerdict(pr, 0, this.o.nudgeAfterMs);
    } catch (err) {
      if (!(err instanceof Abort)) throw err;
      await this.ports.agentComment(pr.number, "/byline recheck");
      return this.waitVerdict(pr, 0);
    }
  }

  private waitVerdict(pr: OpenedPr, afterSeq: number, timeoutMs?: number): Promise<StoredEvent> {
    return this.waitEvent(
      pr.number,
      afterSeq,
      (e) => e.kind === "verdict" && e.headSha === pr.sha,
      timeoutMs,
    ) as Promise<StoredEvent>;
  }

  private async waitEvent(
    pr: number,
    afterSeq: number,
    match: (e: StoredEvent) => boolean,
    timeoutMs = this.o.stepTimeoutMs,
  ): Promise<StoredEvent | undefined> {
    const deadline = this.o.now().getTime() + timeoutMs;
    while (this.o.now().getTime() < deadline) {
      const hit = this.getStore()
        .eventsForPr(this.ports.repo, pr)
        .find((e) => e.seq > afterSeq && match(e));
      if (hit) return hit;
      await this.o.sleep(this.o.pollMs);
    }
    throw new Abort("Byline did not answer in time.");
  }
}

function repoParts(repo: string): [string, string] {
  const [owner = "", name = ""] = repo.split("/");
  return [owner, name];
}

function checkTitle(v: StoredEvent): string {
  const verdict = v.body.verdict as { kind?: string } | undefined;
  switch (v.body.conclusion) {
    case "success":
      return "Verified agent: a verified human stands behind it, and the check is green.";
    case "action_required":
      return "Verified agent, but this repo asks it for a refundable deposit first.";
    case "failure":
      return verdict?.kind === "unsigned"
        ? "Not verified: the commit is not signed, so nobody can be traced behind it."
        : "Not verified, so the check failed.";
    default:
      return `The check came back ${String(v.body.conclusion)}.`;
  }
}

const SCENARIOS = new Set<LiveScenario>(["signed", "unsigned"]);
const ACTIONS = new Set<JudgeAction>(["merge", "spam"]);

/**
 * GET  /api/live              whether a run can start, and the one in progress
 * POST /api/live/start        { scenario: "signed" | "unsigned" }, answers the run and its key
 * GET  /api/live/<id>         one run, step by step
 * POST /api/live/<id>/act     { action: "merge" | "spam", key }
 */
export function liveHandler(getRunner: () => LiveRunner | null) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = new URL(req.url ?? "/", "http://byline").pathname.replace(/\/$/, "");
    if (!path.startsWith("/api/live")) return false;
    try {
      const runner = getRunner();
      if (path === "/api/live" && req.method === "GET") {
        if (!runner)
          return sendJson(res, 200, {
            enabled: false,
            blocked: "Live runs are not set up on this server.",
          });
        return sendJson(res, 200, await runner.status());
      }
      if (!runner) throw new Refused(404, "Live runs are not set up on this server.");
      if (path === "/api/live/start" && req.method === "POST") {
        const { scenario } = await readJson(req);
        if (!SCENARIOS.has(scenario as LiveScenario))
          throw new Refused(400, "scenario must be signed or unsigned");
        const { run, key } = await runner.start(scenario as LiveScenario);
        return sendJson(res, 202, { ...run, key });
      }
      const m = /^\/api\/live\/([\w-]{12})(\/act)?$/.exec(path);
      if (!m) return false;
      const id = m[1] as string;
      if (m[2] && req.method === "POST") {
        const { action, key } = await readJson(req);
        if (!ACTIONS.has(action as JudgeAction))
          throw new Refused(400, "action must be merge or spam");
        return sendJson(res, 200, runner.act(id, action as JudgeAction, String(key ?? "")));
      }
      if (!m[2] && req.method === "GET") {
        const run = runner.get(id);
        return run ? sendJson(res, 200, run) : sendJson(res, 404, { error: "no such run" });
      }
      return false;
    } catch (err) {
      return sendError(res, err);
    }
  };
}
