import type { Probot } from "probot";
import { type CommitSignature, checkCommit } from "./signatures.ts";

export const CHECK_NAME = "Verified by Concordium";

const describe = (c: CommitSignature): string => {
  const short = c.sha.slice(0, 7);
  switch (c.status) {
    case "valid":
      return `| \`${short}\` | signed | \`${c.fingerprint}\` |`;
    case "invalid":
      return `| \`${short}\` | bad signature | ${c.reason} |`;
    case "not_ssh":
      return `| \`${short}\` | not an SSH signature | |`;
    case "unsigned":
      return `| \`${short}\` | unsigned | |`;
  }
};

export default (app: Probot) => {
  app.on(
    ["pull_request.opened", "pull_request.synchronize", "pull_request.reopened"],
    async (context) => {
      const pr = context.payload.pull_request;
      const commits = await context.octokit.paginate(
        context.octokit.rest.pulls.listCommits,
        context.pullRequest({ per_page: 100 }),
      );
      const results = commits.map((c) => checkCommit(c.sha, c.commit.verification));
      const signed = results.filter((r) => r.status === "valid").length;

      // Concordium lookup (CIS-8 key -> CIS-8004 agent -> badge) is not wired yet,
      // so this check is informational only and never passes or fails a PR.
      await context.octokit.rest.checks.create(
        context.repo({
          name: CHECK_NAME,
          head_sha: pr.head.sha,
          status: "completed",
          conclusion: "neutral",
          output: {
            title: `${signed} of ${results.length} commits carry a valid SSH signature`,
            summary: [
              "Signature check only. Concordium registry lookup is coming next.",
              "",
              "| Commit | Status | Key |",
              "|---|---|---|",
              ...results.map(describe),
            ].join("\n"),
          },
        }),
      );
    },
  );
};
