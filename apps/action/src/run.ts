import {
  type CommitSignature,
  checkCommit,
  commitRow,
  decide,
  isGithubMerge,
  MAINNET,
  type Registry,
  RegistryClient,
  reason,
  TESTNET,
  type Verdict,
} from "@byline/core";

export type ActionInputs = {
  /** The workflow event, read from GITHUB_EVENT_PATH. */
  event: unknown;
  token?: string;
  apiUrl?: string;
  onUnverified: "fail" | "warn";
  exemptCollaborators: boolean;
  registry?: Registry;
  mainnet?: Registry | null;
  fetch?: typeof fetch;
};

export type Outcome = "verified" | "exempt" | "unreachable" | "enforced";

export type ActionResult = {
  verdict: Verdict;
  outcome: Outcome;
  /** True when the job should fail. */
  failed: boolean;
  title: string;
  summary: string;
  outputs: Record<string, string>;
};

const COLLABORATORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const TITLES: Record<Outcome, string> = {
  verified: "Verified agent",
  exempt: "Not verified (collaborator, not enforced)",
  unreachable: "Could not reach Concordium",
  enforced: "Not a verified agent",
};

type PullRequestEvent = {
  pull_request?: {
    number: number;
    user?: { login?: string };
    author_association?: string;
  };
  repository?: { full_name?: string };
};

type ApiCommit = {
  sha: string;
  parents?: unknown[];
  committer?: { login?: string } | null;
  commit: {
    verification?: { verified?: boolean; signature: string | null; payload: string | null };
  };
};

async function prCommits(repo: string, number: number, inputs: ActionInputs): Promise<ApiCommit[]> {
  const get = inputs.fetch ?? globalThis.fetch;
  const base = inputs.apiUrl ?? "https://api.github.com";
  const out: ApiCommit[] = [];
  // GitHub lists at most 250 commits for a PR.
  for (let page = 1; page <= 3; page++) {
    const res = await get(
      `${base}/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...(inputs.token ? { authorization: `Bearer ${inputs.token}` } : {}),
        },
      },
    );
    if (!res.ok) throw new Error(`GitHub answered ${res.status} listing the PR's commits`);
    const batch = (await res.json()) as ApiCommit[];
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

export async function runCheck(inputs: ActionInputs): Promise<ActionResult> {
  const event = inputs.event as PullRequestEvent;
  const pr = event.pull_request;
  const repo = event.repository?.full_name;
  if (!pr || !repo) {
    throw new Error("Byline checks pull requests: run it on pull_request events");
  }
  const author = pr.user?.login ?? "";
  const commits = await prCommits(repo, pr.number, inputs);
  const signatures: CommitSignature[] = commits.map((c) =>
    isGithubMerge(c)
      ? { sha: c.sha, status: "github_merge" }
      : checkCommit(c.sha, c.commit.verification),
  );

  const registry = inputs.registry ?? new RegistryClient(TESTNET);
  const mainnet =
    inputs.mainnet === undefined
      ? new RegistryClient({ ...MAINNET, baseUrl: TESTNET.baseUrl, namespace: TESTNET.namespace })
      : inputs.mainnet;
  const verdict = await decide({ commits: signatures, prAuthor: author }, registry, {
    mainnet: mainnet ?? undefined,
  });

  const outcome: Outcome =
    verdict.kind === "verified"
      ? "verified"
      : verdict.kind === "registry_unreachable"
        ? "unreachable"
        : inputs.exemptCollaborators && COLLABORATORS.has(pr.author_association ?? "")
          ? "exempt"
          : "enforced";

  const agent = "agent" in verdict ? verdict.agent : undefined;
  return {
    verdict,
    outcome,
    failed: outcome === "enforced" && inputs.onUnverified === "fail",
    title: TITLES[outcome],
    summary: [
      `## Byline: ${TITLES[outcome]}`,
      "",
      reason(verdict),
      "",
      "| Commit | Signature | Key |",
      "|---|---|---|",
      ...signatures.map(commitRow),
      "",
      "Checked by the Byline GitHub Action against the Concordium Agent Registry. Deposits, bounties and owner ID proofs need the Byline GitHub App.",
    ].join("\n"),
    outputs: {
      verdict: verdict.kind,
      outcome,
      badge: agent?.badge ?? "",
      token: agent?.tokenId ?? "",
      network: agent ? (agent.network ?? "testnet") : "",
    },
  };
}
