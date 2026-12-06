import { type Registry, RegistryUnreachable } from "./registry.ts";
import type { CommitSignature } from "./signatures.ts";
import type { AgentIdentity, Verdict } from "./types.ts";

export type DecideInput = {
  /** Every commit on the PR head, checked with checkCommit. */
  commits: CommitSignature[];
  /** GitHub login of the PR author. */
  prAuthor: string;
};

/**
 * Turns a PR's commit signatures into one Verdict. Fails closed: any registry or card host
 * problem gives registry_unreachable, never verified.
 */
export async function decide(
  input: DecideInput,
  registry: Registry,
  opts: { mainnet?: Registry } = {},
): Promise<Verdict> {
  const { prAuthor } = input;
  // GitHub's own "Update branch" merges are not the agent's work and are not counted.
  const commits = input.commits.filter((c) => c.status !== "github_merge");
  // One unsigned commit is enough: anyone could have written it.
  if (commits.length === 0 || commits.some((c) => c.status !== "valid")) {
    return { kind: "unsigned" };
  }

  const keys = [...new Set(commits.map((c) => (c.status === "valid" ? c.pubKeyHex : "")))];
  try {
    const verdicts = await Promise.all(
      keys.map((k) => resolveAnywhere(k, prAuthor, registry, opts.mainnet)),
    );
    const notVerified = verdicts.find((v) => v.kind !== "verified");
    if (notVerified) return notVerified;

    const agents = verdicts.map((v) => (v as { agent: AgentIdentity }).agent);
    const first = agents[0] as AgentIdentity;
    if (agents.some((a) => a.badge !== first.badge)) {
      return {
        kind: "badge_invalid",
        agent: first,
        issues: ["commits are signed by more than one agent"],
      };
    }
    return { kind: "verified", agent: first };
  } catch (err) {
    if (err instanceof RegistryUnreachable) return { kind: "registry_unreachable" };
    throw err;
  }
}

/**
 * Looks for the key on Byline's own network first. A key no agent there uses is looked up on
 * mainnet too, read only, and the agent found is marked as a mainnet agent.
 */
async function resolveAnywhere(
  pubKeyHex: string,
  prAuthor: string,
  registry: Registry,
  mainnet: Registry | undefined,
): Promise<Verdict> {
  const home = await resolveKey(pubKeyHex, prAuthor, registry);
  if (home.kind !== "unknown_key" || !mainnet) return home;
  const there = await resolveKey(pubKeyHex, prAuthor, mainnet);
  if ("agent" in there) there.agent.network = "mainnet";
  return there.kind === "unknown_key" ? home : there;
}

async function resolveKey(
  pubKeyHex: string,
  prAuthor: string,
  registry: Registry,
): Promise<Verdict> {
  const [reg, record] = await Promise.all([
    registry.ownerOfKey(pubKeyHex),
    registry.agentByKey(pubKeyHex),
  ]);
  if (!record) return { kind: "unknown_key", pubKeyHex };

  const agent: AgentIdentity = {
    pubKeyHex,
    ownerAccount: record.ownerAccount,
    badge: record.tokenAddress,
    tokenId: record.tokenId,
    checks: {},
  };

  // CIS-8004 does not follow CIS-8 revocations, so the key binding is rechecked every time.
  if (record.status !== "Active" || !reg || reg.status !== "Active") {
    return { kind: "revoked", agent };
  }
  if (reg.owner !== record.ownerAccount) {
    return {
      kind: "badge_invalid",
      agent,
      issues: ["signing key belongs to a different account than the agent"],
    };
  }

  const badge = await registry.checkBadge(record.tokenAddress);
  agent.checks = badge.checks;
  if (!badge.badgeValid) {
    return {
      kind: "badge_invalid",
      agent,
      issues: badge.issues.length ? badge.issues : ["badge is not valid"],
    };
  }
  if (!record.agentUri) {
    return { kind: "badge_invalid", agent, issues: ["agent has no Agent Card URI"] };
  }

  const card = await registry.fetchCard(record.agentUri);
  if (card.sha256Hex !== record.metadataHashHex) {
    return {
      kind: "badge_invalid",
      agent,
      issues: ["Agent Card changed since its hash was pinned on chain"],
    };
  }
  if (!card.githubLogin) {
    return { kind: "badge_invalid", agent, issues: ["Agent Card does not declare a GitHub login"] };
  }
  agent.githubLogin = card.githubLogin;
  if (card.githubLogin.toLowerCase() !== prAuthor.toLowerCase()) {
    return { kind: "author_mismatch", agent, prAuthor };
  }
  return { kind: "verified", agent };
}
