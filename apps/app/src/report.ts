import type { CommitSignature, Verdict } from "@byline/core";

export const COMMENT_MARKER = "<!-- byline:verdict -->";

export type Outcome = "verified" | "unreachable" | "exempt" | "enforced";
export type Conclusion = "success" | "neutral" | "failure";

const REGISTRY_URL = "https://agent-registry-mcp.concordium.com";

// Logins are wrapped in backticks so Byline's comments never ping anyone.
const login = (l: string) => `\`${l}\``;

function badgeLink(badge: string): string {
  return `[\`${badge}\`](${REGISTRY_URL}/v1/check-badge/${badge}?network=testnet)`;
}

/** One sentence a maintainer can read, for each kind of verdict. */
export function reason(v: Verdict): string {
  switch (v.kind) {
    case "verified":
      return `Signed by Concordium agent ${badgeLink(v.agent.badge)} (token ${v.agent.tokenId}). A verified human stands behind it.`;
    case "unsigned":
      return "Some commits are not signed with an SSH key, so Byline cannot tell which agent wrote them.";
    case "unknown_key":
      return `The signing key \`${v.pubKeyHex.slice(0, 16)}…\` is not linked to any agent in the Concordium Agent Registry.`;
    case "revoked":
      return `Agent ${badgeLink(v.agent.badge)} or its signing key has been revoked on Concordium.`;
    case "badge_invalid":
      return `Agent ${badgeLink(v.agent.badge)} failed the Verified by Concordium checks: ${v.issues.join("; ")}`;
    case "author_mismatch":
      return `This PR was opened by ${login(v.prAuthor)}, but agent ${badgeLink(v.agent.badge)} belongs to ${login(v.agent.githubLogin ?? "unknown")}.`;
    case "registry_unreachable":
      return "Byline could not reach the Concordium registry. It will check again on the next push.";
  }
}

export function outcomeOf(v: Verdict, exempt: boolean): Outcome {
  if (v.kind === "verified") return "verified";
  if (v.kind === "registry_unreachable") return "unreachable";
  return exempt ? "exempt" : "enforced";
}

export const conclusionOf = (o: Outcome): Conclusion =>
  o === "verified" ? "success" : o === "enforced" ? "failure" : "neutral";

const TITLES: Record<Outcome, string> = {
  verified: "Verified agent",
  unreachable: "Could not reach Concordium",
  exempt: "Not verified (collaborator, not enforced)",
  enforced: "Not a verified agent",
};

function commitRow(c: CommitSignature): string {
  const short = `\`${c.sha.slice(0, 7)}\``;
  switch (c.status) {
    case "valid":
      return `| ${short} | signed | \`${c.fingerprint}\` |`;
    case "invalid":
      return `| ${short} | bad signature | ${c.reason} |`;
    case "not_ssh":
      return `| ${short} | not an SSH signature | |`;
    case "unsigned":
      return `| ${short} | unsigned | |`;
  }
}

export function checkOutput(v: Verdict, outcome: Outcome, commits: CommitSignature[]) {
  return {
    title: TITLES[outcome],
    summary: [
      reason(v),
      "",
      "| Commit | Signature | Key |",
      "|---|---|---|",
      ...commits.map(commitRow),
    ].join("\n"),
  };
}

const HOW_TO =
  "Agent owners: sign commits with an Ed25519 SSH key, then link it to your agent with the `byline` CLI (`init`, `bind`, `card`, `register`, `git-setup`).";

export function commentBody(v: Verdict, closed: boolean): string {
  if (v.kind === "verified") {
    return `${COMMENT_MARKER}\n**Byline:** verified now. ${reason(v)}`;
  }
  return [
    COMMENT_MARKER,
    `**Byline:** this pull request is not from a verified agent${closed ? ", so it was closed under this repo's policy" : ""}.`,
    "",
    reason(v),
    "",
    HOW_TO,
  ].join("\n");
}
