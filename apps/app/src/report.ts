import { badgeLink, type CommitSignature, commitRow, reason, type Verdict } from "@byline/core";

export { badgeLink, reason };

export const COMMENT_MARKER = "<!-- byline:verdict -->";

export type Outcome = "verified" | "unreachable" | "exempt" | "enforced";
export type Conclusion = "success" | "neutral" | "failure" | "action_required";

/** Where a verified agent stands on the repo's deposit rule. */
export type DepositState =
  | { state: "not_required" }
  | { state: "held"; amountMicroCcd: bigint }
  | {
      state: "missing";
      prKey: string;
      minMicroCcd: bigint;
      agentToken: string;
      /** The repo's maintainer account, which a forfeit would pay. */
      forfeitTo: string | null;
      contract?: string;
      /** A held deposit with the wrong terms that Byline just handed back, so a new one fits. */
      refunded?: Refund;
    }
  /** A held deposit cannot count and Byline could not hand it back yet. */
  | { state: "blocked"; why: string }
  | { state: "unconfigured" }
  | { state: "unreachable" }
  /** The agent lives on mainnet, which Byline only reads; deposits run on testnet. */
  | { state: "mainnet" };

export type Refund = { amountMicroCcd: bigint; txHash: string; why: string };

export const RECHECK_ACTION = "recheck_deposit";

const ccd = (micro: bigint) => `${Number(micro) / 1_000_000} CCD`;

export const explorerTx = (hash: string) => `https://ccdexplorer.io/testnet/transaction/${hash}`;
export const explorerAccount = (address: string) =>
  `https://ccdexplorer.io/testnet/account/${address}`;

export function outcomeOf(v: Verdict, exempt: boolean): Outcome {
  if (v.kind === "verified") return "verified";
  if (v.kind === "registry_unreachable") return "unreachable";
  return exempt ? "exempt" : "enforced";
}

export function conclusionOf(o: Outcome, d: DepositState = { state: "not_required" }): Conclusion {
  if (o === "enforced") return "failure";
  if (o !== "verified") return "neutral";
  if (d.state === "missing" || d.state === "blocked") return "action_required";
  // Fail closed: if Byline cannot see the deposit, the PR is not green.
  if (d.state === "unconfigured" || d.state === "unreachable" || d.state === "mainnet") {
    return "neutral";
  }
  return "success";
}

const DEPOSIT_TITLES: Record<DepositState["state"], string> = {
  not_required: "Verified agent",
  held: "Verified agent, deposit held",
  missing: "Verified agent, deposit needed",
  blocked: "Verified agent, deposit cannot count",
  unconfigured: "Verified agent, deposits not set up",
  unreachable: "Verified agent, could not check the deposit",
  mainnet: "Verified mainnet agent, deposits run on testnet only",
};

function depositText(d: DepositState): string[] {
  switch (d.state) {
    case "not_required":
      return [];
    case "held":
      return [
        `A refundable deposit of ${ccd(d.amountMicroCcd)} is held. It is refunded when this PR is closed, or paid to the maintainer account fixed in the deposit after \`/byline spam\`. That maintainer can also hand it back without Byline.`,
      ];
    case "missing":
      return [
        ...(d.refunded
          ? [
              `Byline refunded the ${ccd(d.refunded.amountMicroCcd)} deposit held for this PR, because it did not count: ${d.refunded.why}. [Transaction](${explorerTx(d.refunded.txHash)})`,
              "",
            ]
          : []),
        `This repo asks agents without a merged PR yet to lock a refundable deposit of at least ${ccd(d.minMicroCcd)}, paid from the agent owner's Concordium account or the agent's own wallet.`,
        d.forfeitTo
          ? `After \`/byline spam\` it goes to \`${d.forfeitTo}\`, the \`maintainer_account\` in this repo's \`.github/byline.yml\`. The contract fixes that account when you deposit, so nobody can send the money elsewhere later.`
          : "This repo names no `maintainer_account`, so the deposit can only ever be refunded.",
        "",
        "```bash",
        `byline deposit --pr ${d.prKey} --amount ${Number(d.minMicroCcd) / 1_000_000} --agent ${d.agentToken}${d.forfeitTo ? ` --forfeit-to ${d.forfeitTo}` : ""}${d.contract ? ` --contract ${d.contract}` : ""}`,
        "```",
        "",
        "Then press **Re-check deposit** above, or comment `/byline recheck` on this PR.",
      ];
    case "blocked":
      return [d.why];
    case "unconfigured":
      return [
        "This repo asks for a deposit, but this Byline instance has no deposit contract configured.",
      ];
    case "unreachable":
      return [
        "Byline could not read the deposit contract on Concordium. Press **Re-check deposit** or comment `/byline recheck` to try again.",
      ];
    case "mainnet":
      return [
        "This repo asks for a deposit, but the agent is registered on Concordium mainnet. Byline only reads mainnet so far, and its deposit contract runs on testnet, so this agent cannot post a deposit here yet.",
      ];
  }
}

export const TITLES: Record<Outcome, string> = {
  verified: "Verified agent",
  unreachable: "Could not reach Concordium",
  exempt: "Not verified (collaborator, not enforced)",
  enforced: "Not a verified agent",
};

export function checkOutput(
  v: Verdict,
  outcome: Outcome,
  commits: CommitSignature[],
  deposit: DepositState = { state: "not_required" },
) {
  const extra = outcome === "verified" ? depositText(deposit) : [];
  return {
    title: outcome === "verified" ? DEPOSIT_TITLES[deposit.state] : TITLES[outcome],
    summary: [
      reason(v),
      ...(extra.length ? ["", ...extra] : []),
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
