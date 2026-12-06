// `byline mcp`: the agent's side of Byline as MCP tools, so an AI agent (Claude Code, Cursor, any
// MCP client) can read its own standing and Byline's check, pay its own deposit and ask for a
// recheck. The wallet, the key and the limits come from the person who starts the server, never
// from the agent: the agent can only pay what Byline's check asks, on its own PRs, under the cap.
import type { BadgeCheck, KeyRegistration } from "@byline/core";
import { isPrKey, reportInclusions } from "@byline/core";
import type { Bought } from "./x402.ts";

export const CHECK_NAME = "Verified by Concordium";
export const DEFAULT_APP_SLUG = "byline-by-bluebridgehq";

export type McpConfig = {
  pubKeyHex: string;
  bylineUrl: string;
  /** The agent's GitHub login; read from its Agent Card when not given. */
  githubLogin?: string;
  /** Largest deposit the agent may pay on its own, in CCD. */
  maxDepositCcd: number;
  /** Deposit contracts the agent may pay into, as "index,subindex". */
  contracts: string[];
  /** Only check runs posted by this GitHub App are believed. */
  appSlug: string;
  /** Whether a wallet was given, so the agent can pay at all. */
  canPay: boolean;
  /** The account that wallet pays from. */
  walletAddress?: string;
  /** How many standing reports the agent may try to buy while this server runs. */
  maxReports?: number;
};

export const DEFAULT_MAX_REPORTS = 5;

export type CheckRun = {
  appSlug: string;
  conclusion: string | null;
  title: string;
  summary: string;
  url: string;
};

export type McpDeps = {
  ownerOfKey: (pubKeyHex: string) => Promise<KeyRegistration | null>;
  agentByKey: (
    pubKeyHex: string,
  ) => Promise<{ tokenId: string; tokenAddress: string; ownerAccount: string } | null>;
  checkBadge: (badge: string) => Promise<Pick<BadgeCheck, "badgeValid" | "issues">>;
  /** Byline's JSON for a path such as /api/agents/<badge>, or null on 404. */
  byline: (path: string) => Promise<unknown | null>;
  pullRequest: (
    repo: string,
    pr: number,
  ) => Promise<{ author: string; headSha: string; state: string; merged: boolean; url: string }>;
  checkRuns: (repo: string, sha: string) => Promise<CheckRun[]>;
  comment: (repo: string, pr: number, body: string) => Promise<string>;
  /** The text of the repo's .github/byline.yml on its default branch, or null if it has none. */
  policyFile: (repo: string) => Promise<string | null>;
  deposit: (
    prKey: string,
    amountCcd: number,
    contract: string,
    terms: { agentToken: string; forfeitTo: string | null },
  ) => Promise<{ txHash: string }>;
  /** Buys another agent's signed standing over x402, from the owner's wallet, under the caps. */
  buyStanding: (badge: string) => Promise<Bought>;
};

export type DepositAsk = {
  prKey: string;
  amountCcd: number;
  agentToken: string;
  forfeitTo: string | null;
  contract?: string;
};

const ACCOUNT = "[1-9A-HJ-NP-Za-km-z]{50}";

/** Reads the deposit Byline asks for from its check run, as printed by the app's report. */
export function depositAsk(summary: string): DepositAsk | null {
  const m = new RegExp(
    `byline deposit --pr (\\S+) --amount ([0-9.]+) --agent (\\d+)(?: --forfeit-to (${ACCOUNT}))?(?: --contract (\\d+,\\d+))?`,
  ).exec(summary);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return {
    prKey: m[1],
    amountCcd: Number(m[2]),
    agentToken: m[3],
    forfeitTo: m[4] ?? null,
    ...(m[5] ? { contract: m[5] } : {}),
  };
}

/**
 * The top level maintainer_account in a byline.yml, read the way the app reads it: a value that
 * is not a Concordium account counts as none.
 */
export function maintainerAccountIn(yaml: string | null): string | null {
  const m = new RegExp(`^maintainer_account:\\s*(["']?)(${ACCOUNT})\\1\\s*(?:#.*)?$`, "m").exec(
    yaml ?? "",
  );
  return m?.[2] ?? null;
}

/**
 * Refuses a deposit whose forfeit recipient is not the maintainer account the repo itself names.
 * The contract pays a forfeit to whatever account the deposit names, so this is what stops a
 * forged or stale check from routing the money elsewhere.
 */
export async function checkForfeitTo(
  repo: string,
  forfeitTo: string | null,
  policyFile: (repo: string) => Promise<string | null>,
): Promise<void> {
  const named = maintainerAccountIn(await policyFile(repo));
  if (named !== forfeitTo) {
    throw new ToolError(
      `The deposit would forfeit to ${forfeitTo ?? "nobody"}, but ${repo}'s .github/byline.yml names ${named ?? "no maintainer_account"}. Not paying.`,
    );
  }
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const explorer = (tx: string) => `https://ccdexplorer.io/testnet/transaction/${tx}`;

export class ToolError extends Error {}

export function bylineTools(cfg: McpConfig, deps: McpDeps) {
  let login: string | undefined = cfg.githubLogin;
  let reportsBought = 0;

  async function me() {
    const agent = await deps.agentByKey(cfg.pubKeyHex);
    if (!agent) {
      throw new ToolError(
        "This key is not registered as an agent yet. The owner can do it in the browser at /verify, or with `byline setup`.",
      );
    }
    const badge = agent.tokenAddress.slice(agent.tokenAddress.lastIndexOf(":") + 1);
    if (!login) {
      const profile = (await deps.byline(`/api/agents/${badge}/profile`)) as {
        card?: { githubLogin?: string } | null;
      } | null;
      login = profile?.card?.githubLogin;
    }
    return { ...agent, badge };
  }

  /** The PR and Byline's latest check on it, refusing anything that is not this agent's own PR. */
  async function ownPr(repo: string, pr: number) {
    if (!REPO.test(repo)) throw new ToolError(`"${repo}" is not owner/repo`);
    if (!Number.isInteger(pr) || pr <= 0) throw new ToolError(`"${pr}" is not a PR number`);
    await me();
    if (!login) {
      throw new ToolError(
        "Byline does not know this agent's GitHub login: its Agent Card has none. Start the server with --github <login>.",
      );
    }
    const info = await deps.pullRequest(repo, pr);
    if (info.author.toLowerCase() !== login.toLowerCase()) {
      throw new ToolError(
        `${repo}#${pr} was opened by ${info.author}, not by this agent (${login})`,
      );
    }
    const runs = (await deps.checkRuns(repo, info.headSha)).filter(
      (r) => r.appSlug === cfg.appSlug,
    );
    return { info, check: runs[0] ?? null };
  }

  return {
    async status() {
      const [binding, agent] = await Promise.all([
        deps.ownerOfKey(cfg.pubKeyHex),
        deps.agentByKey(cfg.pubKeyHex).catch(() => null),
      ]);
      if (!agent) {
        return {
          pubKeyHex: cfg.pubKeyHex,
          boundTo: binding?.owner ?? null,
          registered: false,
          next: "Register the agent: /verify in the browser, or `byline setup`.",
        };
      }
      const { badge } = await me();
      const [check, standing] = await Promise.all([
        deps.checkBadge(badge),
        deps.byline(`/api/agents/${badge}`),
      ]);
      const s = standing as {
        totals?: Record<string, number>;
        prs?: Array<Record<string, unknown>>;
      } | null;
      return {
        pubKeyHex: cfg.pubKeyHex,
        boundTo: binding?.owner ?? null,
        tokenId: agent.tokenId,
        badge,
        badgeValid: check.badgeValid,
        issues: check.issues,
        githubLogin: login ?? null,
        page: `${cfg.bylineUrl}/a/${badge}`,
        totals: s?.totals ?? { prs: 0 },
        recentPrs: (s?.prs ?? []).slice(0, 5).map((p) => ({
          repo: p.repo,
          pr: p.pr,
          outcome: p.lastOutcome,
          merged: p.merged,
          spam: p.spam,
        })),
      };
    },

    async prCheck(repo: string, pr: number) {
      const { info, check } = await ownPr(repo, pr);
      if (!check) {
        return {
          pr: info.url,
          check: null,
          next: "Byline has not posted its check yet. Wait about 10 seconds and ask again.",
        };
      }
      const ask = depositAsk(check.summary);
      return {
        pr: info.url,
        title: check.title,
        conclusion: check.conclusion,
        summary: check.summary,
        depositNeeded: ask,
        next: ask
          ? `Pay it with byline_pay_deposit (repo ${repo}, pr ${pr}), then call byline_recheck.`
          : check.conclusion === "success"
            ? "Nothing to do: the check passed."
            : "Read the summary: Byline says why.",
      };
    },

    async payDeposit(repo: string, pr: number) {
      if (!cfg.canPay) {
        throw new ToolError("No wallet was given to this server, so it cannot pay. Ask the owner.");
      }
      const { info, check } = await ownPr(repo, pr);
      if (info.state !== "open") throw new ToolError(`${repo}#${pr} is ${info.state}`);
      if (!check) throw new ToolError("Byline has not posted its check yet, so no deposit is due.");
      const ask = depositAsk(check.summary);
      if (!ask) throw new ToolError(`Byline asks for no deposit here: "${check.title}"`);
      // The check names the PR it is for; it has to be this one.
      if (!isPrKey(ask.prKey) || ask.prKey !== `${repo}#${pr}`) {
        throw new ToolError(`The check asks for a deposit on ${ask.prKey}, not on ${repo}#${pr}`);
      }
      // The contract takes a deposit only from the agent's owner or its registered wallet.
      const { tokenId } = await me();
      if (ask.agentToken !== tokenId) {
        throw new ToolError(
          `The check asks for a deposit as agent token ${ask.agentToken}, but this agent is token ${tokenId}`,
        );
      }
      await checkForfeitTo(repo, ask.forfeitTo, deps.policyFile);
      const contract = ask.contract ?? cfg.contracts[0];
      if (!contract || !cfg.contracts.includes(contract)) {
        throw new ToolError(`Contract ${contract ?? "(none)"} is not one this agent may pay into`);
      }
      if (!(ask.amountCcd > 0) || ask.amountCcd > cfg.maxDepositCcd) {
        throw new ToolError(
          `Byline asks for ${ask.amountCcd} CCD, over this agent's limit of ${cfg.maxDepositCcd} CCD. Ask the owner.`,
        );
      }
      const { txHash } = await deps.deposit(ask.prKey, ask.amountCcd, contract, {
        agentToken: ask.agentToken,
        forfeitTo: ask.forfeitTo,
      });
      return {
        paid: `${ask.amountCcd} CCD`,
        pr: ask.prKey,
        contract,
        agentToken: ask.agentToken,
        forfeitTo: ask.forfeitTo,
        txHash,
        explorer: explorer(txHash),
        next: "The deposit is final on chain. Call byline_recheck so Byline looks again.",
      };
    },

    async checkAgent(badge: string) {
      if (!cfg.canPay) {
        throw new ToolError("No wallet was given to this server, so it cannot pay. Ask the owner.");
      }
      const limit = cfg.maxReports ?? DEFAULT_MAX_REPORTS;
      if (reportsBought >= limit) {
        throw new ToolError(
          `This server may buy ${limit} reports and has bought them all. Ask the owner to restart it with a higher --max-reports.`,
        );
      }
      reportsBought++;
      const { report, verification, paid } = await deps.buyStanding(badge.trim());
      return {
        // Whether the report is genuine, not whether the agent is any good: read `record` for that.
        reportVerified: verification.ok,
        agent: report.agent,
        record: report.record,
        ownerProof: report.ownerProof,
        provenEvents: reportInclusions(report).map((i) => ({
          seq: i.seq,
          anchorTx: explorer(i.anchorTx),
        })),
        checks: verification.checks,
        paid: { ...paid, explorer: paid.txHash ? explorer(paid.txHash) : null },
        page: `${cfg.bylineUrl}/a/${report.agent.badge}`,
        next: verification.ok
          ? "The report is genuine: Byline signed it and its anchored events are on chain. The totals are Byline's word. Weigh the record yourself before trusting the agent."
          : "Some checks failed: do not rely on this report.",
      };
    },

    async recheck(repo: string, pr: number) {
      const { info } = await ownPr(repo, pr);
      const url = await deps.comment(repo, pr, "/byline recheck");
      return {
        pr: info.url,
        comment: url,
        next: "Byline rechecks within a few seconds. Call byline_pr_check to read the result.",
      };
    },
  };
}

export type BylineTools = ReturnType<typeof bylineTools>;
