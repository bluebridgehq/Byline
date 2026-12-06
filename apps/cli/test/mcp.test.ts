import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  bylineTools,
  type CheckRun,
  depositAsk,
  type McpConfig,
  type McpDeps,
  maintainerAccountIn,
} from "../src/mcp.ts";
import { createMcpServer } from "../src/mcp-server.ts";
import type { Bought } from "../src/x402.ts";

const KEY = "8e".repeat(32);
const BADGE = "JyP9YSCjpdgazGZyjhnnX";
const REPO = "bluebridgehq/byline-demo";
const OWNER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";
const MAINTAINER = "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t";
const POLICY = `deposit:\n  required_for: all\nmaintainer_account: ${MAINTAINER} # forfeits go here\n`;

const askSummary = (
  pr = `${REPO}#7`,
  amount = "10",
  contract = " --contract 13300,0",
  terms = ` --agent 1777 --forfeit-to ${MAINTAINER}`,
) =>
  [
    "Signed by a verified agent.",
    "",
    "```bash",
    `byline deposit --pr ${pr} --amount ${amount}${terms}${contract}`,
    "```",
  ].join("\n");

const bylineRun = (over: Partial<CheckRun> = {}): CheckRun => ({
  appSlug: "byline-by-bluebridgehq",
  conclusion: "action_required",
  title: "Verified agent, deposit needed",
  summary: askSummary(),
  url: "https://github.com/x/checks/1",
  ...over,
});

function setup(
  opts: {
    cfg?: Partial<McpConfig>;
    author?: string;
    state?: string;
    runs?: CheckRun[];
    registered?: boolean;
    policy?: string | null;
  } = {},
) {
  const calls = { deposits: [] as unknown[], comments: [] as unknown[], bought: [] as string[] };
  const cfg: McpConfig = {
    pubKeyHex: KEY,
    bylineUrl: "https://byline.example",
    maxDepositCcd: 10,
    contracts: ["13300,0"],
    appSlug: "byline-by-bluebridgehq",
    canPay: true,
    walletAddress: OWNER,
    ...opts.cfg,
  };
  const deps: McpDeps = {
    ownerOfKey: async () => ({ owner: OWNER, status: "Active", proofScheme: "ed25519" }),
    agentByKey: async () =>
      opts.registered === false
        ? null
        : { tokenId: "1777", tokenAddress: `ccd:4221/cis-2:${BADGE}`, ownerAccount: OWNER },
    checkBadge: async () => ({ badgeValid: true, issues: [] }),
    byline: async (path) =>
      path.endsWith("/profile")
        ? { card: { githubLogin: "byline-test-bot" } }
        : {
            totals: { prs: 1, merged: 1 },
            prs: [{ repo: REPO, pr: 3, lastOutcome: "verified", merged: true, spam: false }],
          },
    pullRequest: async (_repo, pr) => ({
      author: opts.author ?? "byline-test-bot",
      headSha: "a".repeat(40),
      state: opts.state ?? "open",
      merged: false,
      url: `https://github.com/${REPO}/pull/${pr}`,
    }),
    checkRuns: async () => opts.runs ?? [bylineRun()],
    comment: async (repo, pr, body) => {
      calls.comments.push({ repo, pr, body });
      return `https://github.com/${repo}/pull/${pr}#issuecomment-1`;
    },
    policyFile: async () => (opts.policy === undefined ? POLICY : opts.policy),
    deposit: async (prKey, amountCcd, contract, terms) => {
      calls.deposits.push({ prKey, amountCcd, contract, ...terms });
      return { txHash: "f".repeat(64) };
    },
    buyStanding: async (badge) => {
      calls.bought.push(badge);
      return {
        report: {
          agent: { badge },
          record: { prs: 3, merged: 2, spam: 0 },
          ownerProof: { status: "none" },
          inclusion: { seq: 4, anchorTx: "c".repeat(64) },
        } as unknown as Bought["report"],
        verification: { ok: true, checks: [{ name: "signature", ok: true, detail: "ok" }] },
        paid: { amount: "0.1 EUDemo", asset: "EUDemo", payTo: MAINTAINER, txHash: "e".repeat(64) },
      };
    },
  };
  return { tools: bylineTools(cfg, deps), calls };
}

describe("depositAsk", () => {
  it("reads the deposit from Byline's check summary", () => {
    expect(depositAsk(askSummary())).toEqual({
      prKey: `${REPO}#7`,
      amountCcd: 10,
      agentToken: "1777",
      forfeitTo: MAINTAINER,
      contract: "13300,0",
    });
    expect(depositAsk(askSummary(`${REPO}#7`, "2.5", "", " --agent 5"))).toEqual({
      prKey: `${REPO}#7`,
      amountCcd: 2.5,
      agentToken: "5",
      forfeitTo: null,
    });
    expect(depositAsk("A refundable deposit of 10 CCD is held.")).toBeNull();
    // An ask from before v3 names no agent, and paying it would fail on chain.
    expect(depositAsk(askSummary(`${REPO}#7`, "10", " --contract 13255,0", ""))).toBeNull();
  });
});

describe("maintainerAccountIn", () => {
  it("reads the top level account the way the app does", () => {
    expect(maintainerAccountIn(POLICY)).toBe(MAINTAINER);
    expect(maintainerAccountIn(`maintainer_account: "${MAINTAINER}"`)).toBe(MAINTAINER);
    expect(maintainerAccountIn(`  maintainer_account: ${MAINTAINER}`)).toBeNull();
    expect(maintainerAccountIn("maintainer_account: not-an-account")).toBeNull();
    expect(maintainerAccountIn(null)).toBeNull();
  });
});

describe("byline_status", () => {
  it("says who the agent is and links its page", async () => {
    const s = await setup().tools.status();
    expect(s).toMatchObject({
      boundTo: OWNER,
      tokenId: "1777",
      badge: BADGE,
      badgeValid: true,
      githubLogin: "byline-test-bot",
      page: `https://byline.example/a/${BADGE}`,
      totals: { prs: 1, merged: 1 },
    });
  });

  it("tells an unregistered agent how to register", async () => {
    const s = await setup({ registered: false }).tools.status();
    expect(s).toMatchObject({ registered: false, boundTo: OWNER });
  });
});

describe("byline_pr_check", () => {
  it("returns the deposit Byline asks for", async () => {
    const r = await setup().tools.prCheck(REPO, 7);
    expect(r.depositNeeded).toMatchObject({
      prKey: `${REPO}#7`,
      amountCcd: 10,
      contract: "13300,0",
    });
  });

  it("believes only checks posted by Byline's own app", async () => {
    const r = await setup({ runs: [bylineRun({ appSlug: "someone-else" })] }).tools.prCheck(
      REPO,
      7,
    );
    expect(r).toMatchObject({ check: null });
  });

  it("refuses a PR the agent did not open", async () => {
    await expect(setup({ author: "octocat" }).tools.prCheck(REPO, 7)).rejects.toThrow(
      /opened by octocat, not by this agent/,
    );
  });
});

describe("byline_pay_deposit", () => {
  it("pays exactly what the check asks, into the allowed contract", async () => {
    const { tools, calls } = setup();
    const r = await tools.payDeposit(REPO, 7);
    expect(calls.deposits).toEqual([
      {
        prKey: `${REPO}#7`,
        amountCcd: 10,
        contract: "13300,0",
        agentToken: "1777",
        forfeitTo: MAINTAINER,
      },
    ]);
    expect(r.explorer).toContain("ccdexplorer.io/testnet/transaction/");
  });

  it("pays from the agent's own wallet too, which the contract accepts", async () => {
    const { tools, calls } = setup({ cfg: { walletAddress: "4".repeat(50) } });
    await expect(tools.payDeposit(REPO, 7)).resolves.toMatchObject({ agentToken: "1777" });
    expect(calls.deposits).toHaveLength(1);
  });

  it("refuses a deposit as another agent's token", async () => {
    const run = bylineRun({ summary: askSummary(`${REPO}#7`, "10", "", " --agent 1646") });
    const { tools, calls } = setup({ runs: [run] });
    await expect(tools.payDeposit(REPO, 7)).rejects.toThrow(
      /token 1646, but this agent is token 1777/,
    );
    expect(calls.deposits).toHaveLength(0);
  });

  it("refuses a forfeit recipient the repo's byline.yml does not name", async () => {
    const OTHER = "3".repeat(50);
    const run = bylineRun({
      summary: askSummary(`${REPO}#7`, "10", "", ` --agent 1777 --forfeit-to ${OTHER}`),
    });
    const { tools, calls } = setup({ runs: [run] });
    await expect(tools.payDeposit(REPO, 7)).rejects.toThrow(/names 4WAj.*Not paying/);
    expect(calls.deposits).toHaveLength(0);

    // A repo with no maintainer account gets a deposit that can never be forfeited.
    const none = bylineRun({ summary: askSummary(`${REPO}#7`, "10", "", " --agent 1777") });
    await expect(
      setup({ runs: [none], policy: null }).tools.payDeposit(REPO, 7),
    ).resolves.toMatchObject({ forfeitTo: null });
    await expect(setup({ runs: [none] }).tools.payDeposit(REPO, 7)).rejects.toThrow(
      /forfeit to nobody/,
    );
  });

  it("refuses more than the owner's cap", async () => {
    const { tools, calls } = setup({
      runs: [bylineRun({ summary: askSummary(`${REPO}#7`, "50") })],
    });
    await expect(tools.payDeposit(REPO, 7)).rejects.toThrow(/over this agent's limit of 10 CCD/);
    expect(calls.deposits).toHaveLength(0);
  });

  it("refuses a contract the owner did not allow", async () => {
    const run = bylineRun({ summary: askSummary(`${REPO}#7`, "10", " --contract 9999,0") });
    await expect(setup({ runs: [run] }).tools.payDeposit(REPO, 7)).rejects.toThrow(
      /Contract 9999,0 is not one this agent may pay into/,
    );
  });

  it("refuses a check that asks for a deposit on another PR", async () => {
    const run = bylineRun({ summary: askSummary(`${REPO}#8`) });
    await expect(setup({ runs: [run] }).tools.payDeposit(REPO, 7)).rejects.toThrow(
      /on .*#8, not on/,
    );
  });

  it("refuses when nothing is due, the PR is closed, or there is no wallet", async () => {
    const held = bylineRun({
      title: "Verified agent, deposit held",
      summary: "held",
      conclusion: "success",
    });
    await expect(setup({ runs: [held] }).tools.payDeposit(REPO, 7)).rejects.toThrow(
      /asks for no deposit/,
    );
    await expect(setup({ state: "closed" }).tools.payDeposit(REPO, 7)).rejects.toThrow(/is closed/);
    await expect(setup({ cfg: { canPay: false } }).tools.payDeposit(REPO, 7)).rejects.toThrow(
      /No wallet/,
    );
  });

  it("uses the login given by the owner over the card's", async () => {
    const { tools } = setup({ cfg: { githubLogin: "other-bot" } });
    await expect(tools.payDeposit(REPO, 7)).rejects.toThrow(/not by this agent \(other-bot\)/);
  });
});

describe("byline_recheck", () => {
  it("comments /byline recheck on the agent's own PR", async () => {
    const { tools, calls } = setup();
    await tools.recheck(REPO, 7);
    expect(calls.comments).toEqual([{ repo: REPO, pr: 7, body: "/byline recheck" }]);
  });
});

describe("the MCP server", () => {
  it("lists the four tools and answers a call over the protocol", async () => {
    const server = createMcpServer(setup().tools);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "byline_check_agent",
      "byline_pay_deposit",
      "byline_pr_check",
      "byline_recheck",
      "byline_status",
    ]);

    const ok = await client.callTool({ name: "byline_pr_check", arguments: { repo: REPO, pr: 7 } });
    expect(ok.isError).toBeFalsy();
    const refused = await client.callTool({
      name: "byline_pay_deposit",
      arguments: { repo: "not a repo", pr: 7 },
    });
    expect(refused.isError).toBe(true);
    await client.close();
  });
});

describe("checkAgent", () => {
  it("buys and returns another agent's checked standing", async () => {
    const { tools, calls } = setup();
    const out = await tools.checkAgent(` ${BADGE} `);
    expect(calls.bought).toEqual([BADGE]);
    expect(out).toMatchObject({
      reportVerified: true,
      record: { prs: 3, merged: 2 },
      provenEvents: [{ seq: 4 }],
      paid: { amount: "0.1 EUDemo", explorer: expect.stringContaining("e".repeat(64)) },
    });
  });

  it("stops after the number of reports the owner allowed", async () => {
    const { tools, calls } = setup({ cfg: { maxReports: 2 } });
    await tools.checkAgent(BADGE);
    await tools.checkAgent(BADGE);
    await expect(tools.checkAgent(BADGE)).rejects.toThrow(/may buy 2 reports/);
    expect(calls.bought).toEqual([BADGE, BADGE]);
  });

  it("refuses without a wallet", async () => {
    const { tools, calls } = setup({ cfg: { canPay: false } });
    await expect(tools.checkAgent(BADGE)).rejects.toThrow(/No wallet/);
    expect(calls.bought).toEqual([]);
  });
});
