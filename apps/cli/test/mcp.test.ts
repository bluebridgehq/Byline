import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  bylineTools,
  type CheckRun,
  depositAsk,
  type McpConfig,
  type McpDeps,
} from "../src/mcp.ts";
import { createMcpServer } from "../src/mcp-server.ts";

const KEY = "8e".repeat(32);
const BADGE = "JyP9YSCjpdgazGZyjhnnX";
const REPO = "bluebridgehq/byline-demo";
const OWNER = "4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8";

const askSummary = (pr = `${REPO}#7`, amount = "10", contract = " --contract 13255,0") =>
  [
    "Signed by a verified agent.",
    "",
    "```bash",
    `byline deposit --pr ${pr} --amount ${amount}${contract}`,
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
  } = {},
) {
  const calls = { deposits: [] as unknown[], comments: [] as unknown[] };
  const cfg: McpConfig = {
    pubKeyHex: KEY,
    bylineUrl: "https://byline.example",
    maxDepositCcd: 10,
    contracts: ["13255,0"],
    appSlug: "byline-by-bluebridgehq",
    canPay: true,
    ...opts.cfg,
  };
  const deps: McpDeps = {
    ownerOfKey: async () => ({ owner: OWNER, status: "Active", proofScheme: "ed25519" }),
    agentByKey: async () =>
      opts.registered === false
        ? null
        : { tokenId: "1777", tokenAddress: `ccd:4221/cis-2:${BADGE}` },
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
    deposit: async (prKey, amountCcd, contract) => {
      calls.deposits.push({ prKey, amountCcd, contract });
      return { txHash: "f".repeat(64) };
    },
  };
  return { tools: bylineTools(cfg, deps), calls };
}

describe("depositAsk", () => {
  it("reads the deposit from Byline's check summary", () => {
    expect(depositAsk(askSummary())).toEqual({
      prKey: `${REPO}#7`,
      amountCcd: 10,
      contract: "13255,0",
    });
    expect(depositAsk(askSummary(`${REPO}#7`, "2.5", ""))).toEqual({
      prKey: `${REPO}#7`,
      amountCcd: 2.5,
    });
    expect(depositAsk("A refundable deposit of 10 CCD is held.")).toBeNull();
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
    expect(r.depositNeeded).toEqual({ prKey: `${REPO}#7`, amountCcd: 10, contract: "13255,0" });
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
    expect(calls.deposits).toEqual([{ prKey: `${REPO}#7`, amountCcd: 10, contract: "13255,0" }]);
    expect(r.explorer).toContain("ccdexplorer.io/testnet/transaction/");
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
