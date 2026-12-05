// End to end rehearsal of the demo against the live app, GitHub and Concordium testnet.
//
//   pnpm demo:e2e            run the story and check every step
//   pnpm demo:e2e --reset    first close leftover demo PRs and start the app on a fresh log
//                            (a hosted app keeps its log: E2E_APP_URL=<url> only closes the PRs)
//   pnpm demo:e2e --reset-only   only the reset, before recording by hand
//   pnpm demo:e2e --ai       the good PR is written and paid for by Claude Code as the agent
//
// Needs: the app running (`pnpm dev:app`), the agent's fork clone with SSH signing set up,
// the agent's GitHub token, the agent owner's wallet export, and `gh` logged in as a
// maintainer of the demo repo. Override any path with the env vars below.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const HOME = homedir();
const env = process.env;

const REPO = env.E2E_REPO ?? "bluebridgehq/byline-demo";
const AGENT = env.E2E_AGENT ?? "byline-agent";
const BADGE = env.E2E_BADGE ?? "JyP9VxpeoFM1HvSeQCfY9";
/** The agent's Agent Registry token id; the deposit contract checks it on chain. */
const AGENT_ID = env.E2E_AGENT_ID ?? "1646";
const AGENT_DIR = env.E2E_AGENT_DIR ?? join(HOME, "Hackatons/byline-demo-agent");
const AGENT_TOKEN = env.E2E_AGENT_TOKEN ?? join(HOME, "byline-wallets/byline-agent.token");
const OWNER_WALLET = env.E2E_OWNER_WALLET ?? join(HOME, "byline-wallets/agent-owner.export");
const MAINTAINER_ACCOUNT =
  env.E2E_MAINTAINER ?? "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const APP_ENV = join(ROOT, "apps/app/.env");
/** One value from the app's .env, so the rehearsal always uses the app's own contract. */
const appEnv = (name: string) =>
  existsSync(APP_ENV)
    ? new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(APP_ENV, "utf8"))?.[1]?.trim()
    : undefined;
const CONTRACT = env.E2E_CONTRACT ?? appEnv("DEPOSIT_CONTRACT") ?? "13264,0";
const APP_URL = env.E2E_APP_URL ?? "http://localhost:3000";
const LOCAL_APP = /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(`${APP_URL}/`);
const CHECK = "Verified by Concordium";
const VOUCH_BRANCH = `byline/vouch-${AGENT}`;
const DEPOSIT_CCD = 10;
const BOUNTY = "5";

const explorer = (tx: string) => `https://ccdexplorer.io/testnet/transaction/${tx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const agentToken = () => readFileSync(AGENT_TOKEN, "utf8").trim();
/** gh as the agent's machine account. */
const ghAgent = (args: string[]) => sh("gh", args, { env: { ...env, GH_TOKEN: agentToken() } });
/** gh as whoever is logged in, a maintainer of the demo repo. */
const ghMaint = (args: string[]) => {
  const own = { ...env };
  delete own.GH_TOKEN;
  delete own.GITHUB_TOKEN;
  return sh("gh", args, { env: own });
};
const api = <T>(gh: (a: string[]) => string, path: string, extra: string[] = []): T =>
  JSON.parse(gh(["api", path, ...extra]) || "null") as T;

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutSec = 120,
) {
  const until = Date.now() + timeoutSec * 1000;
  for (;;) {
    try {
      const v = await probe();
      if (v !== undefined && v !== null && v !== false) return v as T;
    } catch {
      // Keep polling: GitHub and the chain both lag a little.
    }
    if (Date.now() > until) throw new Error(`timed out after ${timeoutSec}s waiting for ${what}`);
    await sleep(3000);
  }
}

// ---- GitHub reads ----

type CheckRun = { id: number; conclusion: string | null; output: { title: string } };
type Pr = {
  number: number;
  state: string;
  merged: boolean;
  head: { sha: string };
  labels: { name: string }[];
};
type Comment = { id: number; body: string; user: { login: string; type: string } };

const pr = (n: number) => api<Pr>(ghMaint, `repos/${REPO}/pulls/${n}`);
const comments = (n: number) =>
  api<Comment[]>(ghMaint, `repos/${REPO}/issues/${n}/comments?per_page=100`);
const botComments = (n: number) => comments(n).filter((c) => c.user.type === "Bot");

function checks(sha: string): CheckRun[] {
  const res = api<{ check_runs: CheckRun[] }>(
    ghMaint,
    `repos/${REPO}/commits/${sha}/check-runs?check_name=${encodeURIComponent(CHECK)}`,
  );
  return res.check_runs.sort((a, b) => b.id - a.id);
}

/** Waits for a Byline check newer than `after` on this commit and returns it. */
const nextCheck = (sha: string, after = 0, timeoutSec = 90) =>
  waitFor(
    `a "${CHECK}" check on ${sha.slice(0, 7)}`,
    () => {
      const run = checks(sha)[0];
      return run && run.id > after && run.conclusion ? run : undefined;
    },
    timeoutSec,
  );

// ---- App and chain reads ----

type Timeline = {
  kind: string;
  pr: number;
  repo: string;
  txHash?: string;
  outcome?: string;
  vouchPr?: number;
};
type Standing = { timeline: Timeline[]; log: { intact: boolean } };

async function standing(): Promise<Standing | undefined> {
  const res = await fetch(`${APP_URL}/api/agents/${BADGE}`);
  return res.ok ? ((await res.json()) as Standing) : undefined;
}

async function eventFor(n: number, kind: string, timeoutSec = 90) {
  return waitFor(
    `a ${kind} event for PR ${n}`,
    async () =>
      (await standing())?.timeline.find((e) => e.repo === REPO && e.pr === n && e.kind === kind),
    timeoutSec,
  );
}

async function ccdBalance(addr: string): Promise<bigint> {
  const res = await fetch(`https://wallet-proxy.testnet.concordium.com/v0/accBalance/${addr}`);
  const body = (await res.json()) as { finalizedBalance?: { accountAmount: string } };
  return BigInt(body.finalizedBalance?.accountAmount ?? "0");
}

// ---- Agent actions ----

const RUN = new Date().toISOString().replace(/\D/g, "").slice(0, 12);

/** Commits one file on a fresh branch off upstream main, pushes it to the fork and opens a PR. */
function openAgentPr(opts: {
  slug: string;
  file: string;
  content: string;
  title: string;
  sign: boolean;
}) {
  const branch = `e2e/${RUN}-${opts.slug}`;
  const git = (...args: string[]) => sh("git", args, { cwd: AGENT_DIR });
  git("fetch", "-q", "upstream", "main");
  git("checkout", "-q", "-B", branch, "upstream/main");
  mkdirSync(dirname(join(AGENT_DIR, opts.file)), { recursive: true });
  writeFileSync(join(AGENT_DIR, opts.file), opts.content);
  git("add", opts.file);
  git(...(opts.sign ? [] : ["-c", "commit.gpgsign=false"]), "commit", "-q", "-m", opts.title);
  git("push", "-q", "origin", branch);
  const url = ghAgent([
    "pr",
    "create",
    "-R",
    REPO,
    "--head",
    `${AGENT}:${branch}`,
    "--base",
    "main",
    "--title",
    opts.title,
    "--body",
    `Opened by the Byline end to end rehearsal (run ${RUN}).`,
  ]);
  const n = Number(url.split("/").pop());
  if (!Number.isInteger(n)) throw new Error(`could not read the PR number from ${url}`);
  return { number: n, sha: git("rev-parse", "HEAD"), url };
}

/** Runs Claude Code as the agent (demo/agent/run.sh) and returns the PR it opened. */
function aiAgentPr(notes: string[]) {
  const branch = `agent/${RUN}`;
  const out = sh(join(ROOT, "demo/agent/run.sh"), [], { env: { ...env, AGENT_BRANCH: branch } });
  for (const l of out.split("\n").slice(-3)) notes.push(`agent: ${l}`);
  const [found] = JSON.parse(
    ghMaint(["pr", "list", "-R", REPO, "--head", branch, "--json", "number,url,headRefOid"]),
  ) as { number: number; url: string; headRefOid: string }[];
  if (!found) throw new Error(`the agent opened no PR from ${branch}`);
  return { number: found.number, sha: found.headRefOid, url: found.url };
}

function deposit(n: number): string {
  const out = sh("pnpm", [
    "--silent",
    "cli",
    "deposit",
    "--wallet",
    OWNER_WALLET,
    "--pr",
    `${REPO}#${n}`,
    "--amount",
    String(DEPOSIT_CCD),
    "--agent",
    AGENT_ID,
    "--forfeit-to",
    MAINTAINER_ACCOUNT,
    "--contract",
    CONTRACT,
  ]);
  const tx = /txHash:\s+([0-9a-f]{64})/.exec(out)?.[1];
  if (!tx) throw new Error(`deposit printed no txHash:\n${out}`);
  return tx;
}

const agentComment = (n: number, body: string) =>
  ghAgent(["pr", "comment", String(n), "-R", REPO, "--body", body]);
const maintComment = (n: number, body: string) =>
  ghMaint(["pr", "comment", String(n), "-R", REPO, "--body", body]);

/** Pays the deposit, asks Byline to look again, and waits for the check to go green. */
async function payAndRecheck(n: number, sha: string, before: number, notes: string[]) {
  const tx = deposit(n);
  notes.push(`deposit ${explorer(tx)}`);
  // The deposit only shows once the transaction is finalized.
  await sleep(5000);
  let run = before;
  for (let attempt = 0; attempt < 4; attempt++) {
    agentComment(n, "/byline recheck");
    const check = await nextCheck(sha, run);
    if (check.conclusion === "success") return check;
    run = check.id;
    await sleep(10_000);
  }
  throw new Error("the check never went green after the deposit");
}

// ---- Steps ----

type Result = { step: string; ok: boolean; notes: string[] };
const results: Result[] = [];

async function step(name: string, fn: (notes: string[]) => Promise<void>) {
  const notes: string[] = [];
  process.stdout.write(`\n> ${name}\n`);
  try {
    await fn(notes);
    results.push({ step: name, ok: true, notes });
    for (const n of notes) console.log(`  ${n}`);
    console.log("  ok");
  } catch (err) {
    results.push({ step: name, ok: false, notes: [...notes, (err as Error).message] });
    for (const n of notes) console.log(`  ${n}`);
    console.log(`  FAILED: ${(err as Error).message}`);
    throw err;
  }
}

function expect(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Error(what);
}

async function preflight() {
  await step("Preflight", async (notes) => {
    for (const p of [AGENT_DIR, AGENT_TOKEN, OWNER_WALLET]) expect(existsSync(p), `missing ${p}`);
    const agentLogin = api<{ login: string }>(ghAgent, "user").login;
    expect(agentLogin === AGENT, `the agent token logs in as ${agentLogin}, not ${AGENT}`);
    const me = api<{ login: string }>(ghMaint, "user").login;
    const perm = api<{ permission: string }>(
      ghMaint,
      `repos/${REPO}/collaborators/${me}/permission`,
    );
    expect(
      ["admin", "maintain", "write"].includes(perm.permission),
      `${me} cannot write to ${REPO}`,
    );
    const app = await fetch(`${APP_URL}/api/agents/${BADGE}`).catch(() => undefined);
    expect(app, `the app is not answering on ${APP_URL}; start it with pnpm dev:app`);
    notes.push(`agent ${agentLogin}, maintainer ${me}, app ${APP_URL} (${app.status})`);
  });
}

/** Closes leftover demo PRs, drops the old Vouch branch and points a local app at a fresh log. */
async function reset() {
  await step("Reset", async (notes) => {
    const open = JSON.parse(
      ghMaint(["pr", "list", "-R", REPO, "--state", "open", "--json", "number,author,headRefName"]),
    ) as { number: number; author: { login: string }; headRefName: string }[];
    for (const p of open) {
      if (p.author.login === AGENT || p.headRefName === VOUCH_BRANCH) {
        ghMaint(["pr", "close", String(p.number), "-R", REPO]);
        notes.push(`closed PR ${p.number}`);
      }
    }
    try {
      ghMaint(["api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${VOUCH_BRANCH}`]);
      notes.push(`deleted branch ${VOUCH_BRANCH}`);
    } catch {
      // Already gone.
    }
    const vouched = ghMaint([
      "api",
      `repos/${REPO}/contents/.github/VOUCHED.td`,
      "--jq",
      ".content",
    ]);
    if (
      Buffer.from(vouched, "base64")
        .toString()
        .split("\n")
        .some((l) => l.trim() === AGENT)
    ) {
      notes.push(`warning: ${AGENT} is already in VOUCHED.td, so no Vouch PR will open`);
    }
    // Let the app settle the closes against the old log before switching.
    if (open.length) await sleep(10_000);
    // A hosted app keeps its log; the agent's spam flag still makes it pay a deposit.
    if (!LOCAL_APP) return;

    const db = `./data/rehearsal-${RUN}.sqlite`;
    const text = readFileSync(APP_ENV, "utf8");
    const line = `DATABASE_PATH=${db}`;
    writeFileSync(
      APP_ENV,
      /^DATABASE_PATH=.*$/m.test(text)
        ? text.replace(/^DATABASE_PATH=.*$/m, line)
        : `${text.replace(/\n?$/, "\n")}${line}\n`,
    );
    const now = new Date();
    utimesSync(join(ROOT, "apps/app/src/main.ts"), now, now);
    await sleep(3000);
    // A fresh log has never seen the agent.
    await waitFor(
      "the app to restart on the fresh log",
      async () => {
        const res = await fetch(`${APP_URL}/api/agents/${BADGE}`);
        return res.status === 404;
      },
      60,
    );
    notes.push(`app restarted on apps/app/${db.slice(2)}`);
  });
}

async function story() {
  await step("Unsigned PR is closed", async (notes) => {
    const p = openAgentPr({
      slug: "unsigned",
      file: `notes/unsigned-${RUN}.md`,
      sign: false,
      content: "A change from a commit that is not signed.\n",
      title: "docs: unsigned note",
    });
    notes.push(p.url);
    const check = await nextCheck(p.sha);
    expect(check.conclusion === "failure", `check is ${check.conclusion}, expected failure`);
    await waitFor("the PR to be closed", () => pr(p.number).state === "closed");
    expect(botComments(p.number).length > 0, "Byline left no comment");
    expect(
      pr(p.number).labels.some((l) => l.name === "unverified-agent"),
      "no unverified-agent label",
    );
    notes.push(`check: ${check.output.title}`);
  });

  const maintainerBefore = await ccdBalance(MAINTAINER_ACCOUNT);
  await step("Junk PR: deposit, then /byline spam forfeits it", async (notes) => {
    const p = openAgentPr({
      slug: "junk",
      file: `notes/promo-${RUN}.md`,
      sign: true,
      content: "Best deals here: example.com/deals example.com/deals example.com/deals\n",
      title: "docs: add useful links",
    });
    notes.push(p.url);
    const first = await nextCheck(p.sha);
    expect(
      first.conclusion === "action_required",
      `check is ${first.conclusion}, expected action_required`,
    );
    notes.push(`check: ${first.output.title}`);
    const green = await payAndRecheck(p.number, p.sha, first.id, notes);
    notes.push(`check: ${green.output.title}`);
    maintComment(p.number, "/byline spam");
    const spam = await eventFor(p.number, "spam");
    expect(spam.txHash, "the spam event has no forfeit transaction");
    notes.push(`forfeit ${explorer(spam.txHash)}`);
    await waitFor("the PR to be closed", () => pr(p.number).state === "closed");
    const gained = await waitFor(
      "the forfeit to reach the maintainer",
      async () => {
        const d = (await ccdBalance(MAINTAINER_ACCOUNT)) - maintainerBefore;
        return d >= BigInt(DEPOSIT_CCD * 1_000_000) ? d : undefined;
      },
      60,
    );
    notes.push(`maintainer account +${Number(gained) / 1_000_000} CCD`);
  });

  let good = 0;
  const ai = process.argv.includes("--ai");
  await step(
    `Good PR${ai ? " by Claude Code as the agent" : ""}: deposit again (spam flag), merge, refund, Vouch PR`,
    async (notes) => {
      const p = ai
        ? aiAgentPr(notes)
        : openAgentPr({
            slug: "good",
            file: `notes/run-${RUN}.md`,
            sign: true,
            content: `# Rehearsal ${RUN}\n\nA small, useful change from a verified agent.\n`,
            title: "docs: add rehearsal note",
          });
      good = p.number;
      notes.push(p.url);
      if (ai) {
        // The agent read the check, paid its own deposit and asked for a recheck.
        const green = await nextCheck(p.sha, 0, 180);
        expect(
          green.conclusion === "success",
          `check is ${green.conclusion}, expected success after the agent paid`,
        );
        notes.push(`check: ${green.output.title}`);
      } else {
        const first = await nextCheck(p.sha);
        expect(
          first.conclusion === "action_required",
          `check is ${first.conclusion}, expected action_required (agent was flagged as spam)`,
        );
        const green = await payAndRecheck(p.number, p.sha, first.id, notes);
        notes.push(`check: ${green.output.title}`);
      }
      expect(
        pr(p.number).labels.some((l) => l.name === "verified-agent"),
        "no verified-agent label",
      );
      ghMaint(["pr", "merge", String(p.number), "-R", REPO, "--squash"]);
      const released = await eventFor(p.number, "released");
      expect(released.txHash, "the refund has no transaction");
      notes.push(`refund ${explorer(released.txHash)}`);
      const vouch = await eventFor(p.number, "vouch_pr");
      notes.push(`Vouch PR https://github.com/${REPO}/pull/${vouch.vouchPr}`);
    },
  );

  await step(`Bounty: /byline bounty ${BOUNTY} pays EUDemo`, async (notes) => {
    maintComment(good, `/byline bounty ${BOUNTY}`);
    const bounty = await eventFor(good, "bounty");
    expect(bounty.txHash, "the bounty has no transaction");
    notes.push(`bounty ${explorer(bounty.txHash)}`);
  });

  await step("Evidence pack: /byline report", async (notes) => {
    const before = botComments(good).length;
    maintComment(good, "/byline report");
    const report = await waitFor("the evidence pack", () =>
      botComments(good)
        .slice(before)
        .find((c) => /evidence/i.test(c.body)),
    );
    notes.push(`comment ${report.id} (${report.body.length} chars)`);
  });

  await step("Anchors: every batch checks out on chain", async (notes) => {
    const verdict = await waitFor(
      "every event to be anchored",
      async () => {
        const res = await fetch(`${APP_URL}/api/agents/${BADGE}/verify`);
        const body = (await res.json()) as { anchors?: { status: string; unanchored: number } };
        return body.anchors?.status === "verified" && body.anchors.unanchored === 0
          ? body
          : undefined;
      },
      // The hosted app anchors every 5 minutes.
      LOCAL_APP ? 240 : 400,
    );
    notes.push(`standing API: anchors ${verdict.anchors?.status}`);
    const s = await standing();
    expect(s?.log.intact, "the log chain is broken");
    // The command line check reads the local database, so it only fits a local app.
    if (!LOCAL_APP) return;
    const db = /^DATABASE_PATH=(.*)$/m.exec(readFileSync(APP_ENV, "utf8"))?.[1];
    const out = sh("pnpm", ["--silent", "verify:anchors"], {
      env: { ...env, ...(db ? { DATABASE_PATH: db } : {}) },
    });
    for (const l of out.split("\n")) notes.push(l);
  });
}

async function main() {
  const started = Date.now();
  try {
    await preflight();
    const resetOnly = process.argv.includes("--reset-only");
    if (resetOnly || process.argv.includes("--reset")) await reset();
    if (!resetOnly) await story();
  } catch {
    // Reported in the table below.
  }
  console.log(`\nRun ${RUN} in ${Math.round((Date.now() - started) / 1000)}s`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.step}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

await main();
