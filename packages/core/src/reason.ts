import { networkOfBadge } from "./registry.ts";
import type { CommitSignature } from "./signatures.ts";
import type { Verdict } from "./types.ts";

// Shared by the GitHub App and the GitHub Action, so both explain a verdict the same way.

const REGISTRY_URL = "https://agent-registry-mcp.concordium.com";

// Logins are wrapped in backticks so Byline's comments never ping anyone.
const login = (l: string) => `\`${l.replace(/[`\r\n]/g, "")}\``;

// A company's legal name comes from its identity provider, so it is shown as plain words, never markdown.
const plainWords = (s: string) => s.replace(/[^\p{L}\p{N} .,&'()-]/gu, "").slice(0, 120);

export function badgeLink(badge: string): string {
  const network = networkOfBadge(badge) ?? "testnet";
  return `[\`${badge}\`](${REGISTRY_URL}/v1/check-badge/${badge}?network=${network})`;
}

/** One sentence a maintainer can read, for each kind of verdict. */
export function reason(v: Verdict): string {
  switch (v.kind) {
    case "verified":
      return `Signed by Concordium${v.agent.network === "mainnet" ? " mainnet" : ""} agent ${badgeLink(v.agent.badge)} (token ${v.agent.tokenId}). ${v.business ? `A verified business stands behind it: ${plainWords(v.business)}.` : "A verified human stands behind it."}`;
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
    case "owner_unproven":
      return `Agent ${badgeLink(v.agent.badge)} (token ${v.agent.tokenId}) is registered, but this repo also asks its owner to prove with Concordium ID${v.needs?.length ? `: ${v.needs.join(", ")}. They have not proved ${v.needs.length > 1 ? "these" : "this"} yet` : " that they are 18 or older with a valid ID document, and they have not yet"}.${v.proveUrl ? ` The owner can add the proof in about a minute: ${v.proveUrl}` : ""}`;
    case "registry_unreachable":
      return "Byline could not reach the Concordium registry. It will check again on the next push.";
  }
}

/** One row of the commit table under a verdict. */
export function commitRow(c: CommitSignature): string {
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
    case "github_merge":
      return `| ${short} | merge made by GitHub (Update branch), not counted | |`;
  }
}
