import {
  cachedRegistry,
  checkCommit,
  decide,
  type Registry,
  RegistryClient,
  registryConfigFromEnv,
  type Verdict,
} from "@byline/core";
import type { Context, Probot } from "probot";
import { isExempt, POLICY_FILE, type Policy, parsePolicy } from "./policy.ts";
import { COMMENT_MARKER, checkOutput, commentBody, conclusionOf, outcomeOf } from "./report.ts";

export const CHECK_NAME = "Verified by Concordium";

type PrContext = Context<"pull_request">;

export type AppDeps = { registry?: Registry };

export function createApp(deps: AppDeps = {}) {
  let registry = deps.registry;

  return (app: Probot) => {
    app.on(
      ["pull_request.opened", "pull_request.synchronize", "pull_request.reopened"],
      async (context) => {
        registry ??= cachedRegistry(new RegistryClient(registryConfigFromEnv()));
        const pr = context.payload.pull_request;
        const author = pr.user?.login ?? "";

        const commits = await context.octokit.paginate(
          context.octokit.rest.pulls.listCommits,
          context.pullRequest({ per_page: 100 }),
        );
        const signatures = commits.map((c) => checkCommit(c.sha, c.commit.verification));
        const verdict = await decide({ commits: signatures, prAuthor: author }, registry);
        const policy = parsePolicy(await context.config(POLICY_FILE));
        const outcome = outcomeOf(verdict, isExempt(policy, author, pr.author_association));

        await context.octokit.rest.checks.create(
          context.repo({
            name: CHECK_NAME,
            head_sha: pr.head.sha,
            status: "completed",
            conclusion: conclusionOf(outcome),
            output: checkOutput(verdict, outcome, signatures),
          }),
        );

        if (outcome === "verified") {
          await addLabel(context, policy.labels.verified);
          await removeLabel(context, policy.labels.unverified);
          await updateExistingComment(context, verdict);
        } else if (outcome === "enforced") {
          const close = policy.onUnverified === "close" && pr.state === "open";
          await addLabel(context, policy.labels.unverified);
          await removeLabel(context, policy.labels.verified);
          await upsertComment(context, commentBody(verdict, close));
          if (close)
            await context.octokit.rest.pulls.update(context.pullRequest({ state: "closed" }));
        }
        // Registry down or an exempt collaborator: the check says why, nothing else changes.
      },
    );
  };
}

export default createApp();

async function addLabel(context: PrContext, label: string): Promise<void> {
  await context.octokit.rest.issues.addLabels(context.issue({ labels: [label] }));
}

async function removeLabel(context: PrContext, label: string): Promise<void> {
  const has = context.payload.pull_request.labels?.some((l) => l.name === label);
  if (!has) return;
  try {
    await context.octokit.rest.issues.removeLabel(context.issue({ name: label }));
  } catch (err) {
    if ((err as { status?: number }).status !== 404) throw err;
  }
}

async function findComment(context: PrContext): Promise<number | undefined> {
  const comments = await context.octokit.paginate(
    context.octokit.rest.issues.listComments,
    context.issue({ per_page: 100 }),
  );
  const found = comments.find((c) => c.user?.type === "Bot" && c.body?.startsWith(COMMENT_MARKER));
  return found ? Number(found.id) : undefined;
}

/** One Byline comment per PR, edited in place on later pushes instead of piling up. */
async function upsertComment(context: PrContext, body: string): Promise<void> {
  const id = await findComment(context);
  if (id) {
    await context.octokit.rest.issues.updateComment(context.repo({ comment_id: id, body }));
  } else {
    await context.octokit.rest.issues.createComment(context.issue({ body }));
  }
}

/** When a PR becomes verified, fix up an earlier complaint, but never start a new thread. */
async function updateExistingComment(context: PrContext, verdict: Verdict): Promise<void> {
  const id = await findComment(context);
  if (id) {
    await context.octokit.rest.issues.updateComment(
      context.repo({ comment_id: id, body: commentBody(verdict, false) }),
    );
  }
}

export type { Policy };
