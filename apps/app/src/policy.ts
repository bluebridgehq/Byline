import {
  BASE_OWNER_PROOF,
  isOwnerProofStatement,
  OWNER_PROOF_LABELS,
  type OwnerProofStatement,
} from "@byline/chain";

// Repo policy from .github/byline.yml. Probot's context.config reads it from the default
// branch only, so a pull request cannot change the rules it is judged by.

export type Policy = {
  /** What happens to a PR that is not verified: label it, or close it as well. */
  onUnverified: "label" | "close";
  /** Do not enforce on PRs from owners, members and collaborators (they still get a check). */
  exemptCollaborators: boolean;
  /** GitHub logins never enforced on, compared without case. */
  exemptUsers: string[];
  labels: { verified: string; unverified: string };
  deposit: {
    /** Who must lock a refundable deposit before a verified PR goes green. */
    requiredFor: "none" | "new_agents" | "all";
    minMicroCcd: bigint;
  };
  /** Concordium account that receives a forfeited deposit after `/byline spam`. */
  maintainerAccount?: string;
  /** Open a PR adding a verified agent to the repo's Vouch file once one of its PRs is merged. */
  vouch: { enabled: boolean; file?: string };
  /** `/byline bounty <amount>` pays a verified agent for a merged PR, up to maxAmount. */
  bounty: { enabled: boolean; maxAmount: number };
  /**
   * What an agent's owner must have proved with Concordium ID for the agent to count. Empty: no
   * proof needed. Otherwise always 18 or older with a valid ID, plus what the repo adds.
   */
  ownerProof: OwnerProofStatement[];
};

export const DEFAULT_POLICY: Policy = {
  onUnverified: "label",
  exemptCollaborators: true,
  exemptUsers: [],
  labels: { verified: "verified-agent", unverified: "unverified-agent" },
  deposit: { requiredFor: "none", minMicroCcd: 10_000_000n },
  vouch: { enabled: false },
  bounty: { enabled: false, maxAmount: 10 },
  ownerProof: [],
};

export const POLICY_FILE = "byline.yml";

const CONCORDIUM_ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

// A repo relative path to a .td file, never outside the repo.
const VOUCH_FILE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.td$/;

const isLabel = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 50;

/** Reads the raw YAML object. Anything missing or malformed falls back to the default. */
export function parsePolicy(raw: unknown): Policy {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const labels = (r.labels && typeof r.labels === "object" ? r.labels : {}) as Record<
    string,
    unknown
  >;
  const deposit = (r.deposit && typeof r.deposit === "object" ? r.deposit : {}) as Record<
    string,
    unknown
  >;
  const vouch = (r.vouch && typeof r.vouch === "object" ? r.vouch : {}) as Record<string, unknown>;
  const bounty = (r.bounty && typeof r.bounty === "object" ? r.bounty : {}) as Record<
    string,
    unknown
  >;
  const maxAmount = Number(bounty.max_amount);
  const min = Number(deposit.min_ccd);
  return {
    deposit: {
      requiredFor:
        deposit.required_for === "new_agents" ||
        deposit.required_for === "all" ||
        deposit.required_for === "none"
          ? deposit.required_for
          : DEFAULT_POLICY.deposit.requiredFor,
      minMicroCcd:
        Number.isFinite(min) && min > 0
          ? BigInt(Math.round(min * 1_000_000))
          : DEFAULT_POLICY.deposit.minMicroCcd,
    },
    maintainerAccount:
      typeof r.maintainer_account === "string" && CONCORDIUM_ACCOUNT.test(r.maintainer_account)
        ? r.maintainer_account
        : undefined,
    vouch: {
      enabled: vouch.enabled === true,
      ...(typeof vouch.file === "string" && VOUCH_FILE.test(vouch.file)
        ? { file: vouch.file }
        : {}),
    },
    bounty: {
      enabled: bounty.enabled === true,
      maxAmount:
        Number.isFinite(maxAmount) && maxAmount > 0 ? maxAmount : DEFAULT_POLICY.bounty.maxAmount,
    },
    ownerProof: ownerProofOf(r.require_owner_proof),
    onUnverified:
      r.on_unverified === "close" || r.on_unverified === "label"
        ? r.on_unverified
        : DEFAULT_POLICY.onUnverified,
    exemptCollaborators:
      typeof r.exempt_collaborators === "boolean"
        ? r.exempt_collaborators
        : DEFAULT_POLICY.exemptCollaborators,
    exemptUsers: Array.isArray(r.exempt_users)
      ? r.exempt_users.filter((u): u is string => typeof u === "string")
      : [],
    labels: {
      verified: isLabel(labels.verified) ? labels.verified : DEFAULT_POLICY.labels.verified,
      unverified: isLabel(labels.unverified) ? labels.unverified : DEFAULT_POLICY.labels.unverified,
    },
  };
}

/**
 * `true` asks for the base statements; a list asks for those statements on top of them. A list
 * with `business` asks only for a business proof, which a company identity makes on its own.
 */
function ownerProofOf(raw: unknown): OwnerProofStatement[] {
  if (raw === true) return [...BASE_OWNER_PROOF];
  if (!Array.isArray(raw)) return [];
  if (raw.includes("business")) return ["business"];
  const wanted = new Set<OwnerProofStatement>([
    ...BASE_OWNER_PROOF,
    ...raw.filter(isOwnerProofStatement),
  ]);
  return (Object.keys(OWNER_PROOF_LABELS) as OwnerProofStatement[]).filter((s) => wanted.has(s));
}

const COLLABORATOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isExempt(policy: Policy, author: string, association: string | undefined): boolean {
  if (policy.exemptUsers.some((u) => u.toLowerCase() === author.toLowerCase())) return true;
  return policy.exemptCollaborators && COLLABORATOR_ASSOCIATIONS.has(association ?? "");
}
