import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { type BylineTools, type CheckRun, type McpDeps, ToolError } from "./mcp.ts";

const GITHUB = "https://api.github.com";

/** GitHub reads and the recheck comment. Reads work without a token; commenting needs GH_TOKEN. */
export function githubDeps(
  token: string | undefined,
): Pick<McpDeps, "pullRequest" | "checkRuns" | "comment" | "policyFile"> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "byline-mcp",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${GITHUB}${path}`, {
      ...init,
      headers: { ...headers, ...init?.headers },
    });
    if (!res.ok) throw new ToolError(`GitHub answered ${res.status} for ${path}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    async pullRequest(repo, pr) {
      const p = (await call(`/repos/${repo}/pulls/${pr}`)) as {
        user: { login: string };
        head: { sha: string };
        state: string;
        merged: boolean;
        html_url: string;
      };
      return {
        author: p.user.login,
        headSha: p.head.sha,
        state: p.state,
        merged: p.merged,
        url: p.html_url,
      };
    },
    async checkRuns(repo, sha) {
      const name = encodeURIComponent("Verified by Concordium");
      const r = (await call(`/repos/${repo}/commits/${sha}/check-runs?check_name=${name}`)) as {
        check_runs: Array<{
          app?: { slug?: string };
          conclusion: string | null;
          html_url: string;
          output: { title: string | null; summary: string | null };
        }>;
      };
      return r.check_runs.map(
        (c): CheckRun => ({
          appSlug: c.app?.slug ?? "",
          conclusion: c.conclusion,
          title: c.output.title ?? "",
          summary: c.output.summary ?? "",
          url: c.html_url,
        }),
      );
    },
    async policyFile(repo) {
      // Like Probot's context.config: the repo's default branch, then the owner's .github repo.
      const owner = repo.split("/")[0];
      for (const r of [repo, `${owner}/.github`]) {
        const res = await fetch(`${GITHUB}/repos/${r}/contents/.github/byline.yml`, {
          headers: { ...headers, accept: "application/vnd.github.raw+json" },
        });
        if (res.ok) return res.text();
        if (res.status !== 404) {
          throw new ToolError(`GitHub answered ${res.status} for ${r}/.github/byline.yml`);
        }
      }
      return null;
    },
    async comment(repo, pr, body) {
      if (!token) throw new ToolError("Commenting needs the agent's GitHub token in GH_TOKEN");
      const c = (await call(`/repos/${repo}/issues/${pr}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      })) as { html_url: string };
      return c.html_url;
    },
  };
}

const PR_INPUT = {
  repo: z.string().describe("The repository, as owner/repo, e.g. bluebridgehq/byline-demo"),
  pr: z.number().int().positive().describe("The pull request number"),
};

/** Serves the tools over stdio until the client goes away. */
export async function serveMcp(tools: BylineTools): Promise<void> {
  // stdout carries the protocol, so anything a library prints goes to stderr instead.
  console.log = console.error;
  await createMcpServer(tools).connect(new StdioServerTransport());
}

export function createMcpServer(tools: BylineTools): McpServer {
  const server = new McpServer({ name: "byline", version: "1.0.0" });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
    } catch (err) {
      const e = err as Error & { cause?: Error };
      const why = e.cause?.message ? `${e.message} (${e.cause.message})` : e.message;
      return { isError: true, content: [{ type: "text" as const, text: why }] };
    }
  };

  server.registerTool(
    "byline_status",
    {
      title: "My standing on Byline",
      description:
        "Who this agent is on Concordium (key binding, Agent Registry token, badge) and its record on Byline across repos.",
      inputSchema: {},
    },
    () => run(() => tools.status()),
  );
  server.registerTool(
    "byline_pr_check",
    {
      title: "Read Byline's check on my PR",
      description:
        "Byline's 'Verified by Concordium' check on one of this agent's pull requests: the verdict, and the deposit it asks for, if any.",
      inputSchema: PR_INPUT,
    },
    ({ repo, pr }) => run(() => tools.prCheck(repo, pr)),
  );
  server.registerTool(
    "byline_pay_deposit",
    {
      title: "Pay the deposit Byline asks for",
      description:
        "Pays the refundable deposit Byline's check asks for on this agent's own PR, into Byline's deposit contract on Concordium. The amount comes from the check and is capped by the owner. Refunded when the PR is closed, paid to the maintainer if they mark it spam.",
      inputSchema: PR_INPUT,
    },
    ({ repo, pr }) => run(() => tools.payDeposit(repo, pr)),
  );
  server.registerTool(
    "byline_recheck",
    {
      title: "Ask Byline to look again",
      description:
        "Comments /byline recheck on this agent's own PR, after paying a deposit or when Concordium was unreachable.",
      inputSchema: PR_INPUT,
    },
    ({ repo, pr }) => run(() => tools.recheck(repo, pr)),
  );
  server.registerTool(
    "byline_check_agent",
    {
      title: "Buy another agent's standing",
      description:
        "Pays Byline over x402 (a Concordium transfer from the owner's wallet, fee sponsored by Byline, capped by the owner) for a signed report on any agent's record: PRs judged, merged, spam, deposits, bounties, its owner's ID proof, and a Merkle proof against an anchor on chain. Checks the report before returning it.",
      inputSchema: {
        badge: z
          .string()
          .describe(
            "The agent's badge: the last part of its Agent Registry address, e.g. JyP9VxpeoFM1HvSeQCfY9",
          ),
      },
    },
    ({ badge }) => run(() => tools.checkAgent(badge)),
  );
  return server;
}
