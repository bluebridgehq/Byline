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
};

export const DEFAULT_POLICY: Policy = {
  onUnverified: "label",
  exemptCollaborators: true,
  exemptUsers: [],
  labels: { verified: "verified-agent", unverified: "unverified-agent" },
};

export const POLICY_FILE = "byline.yml";

const isLabel = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 50;

/** Reads the raw YAML object. Anything missing or malformed falls back to the default. */
export function parsePolicy(raw: unknown): Policy {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const labels = (r.labels && typeof r.labels === "object" ? r.labels : {}) as Record<
    string,
    unknown
  >;
  return {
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

const COLLABORATOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isExempt(policy: Policy, author: string, association: string | undefined): boolean {
  if (policy.exemptUsers.some((u) => u.toLowerCase() === author.toLowerCase())) return true;
  return policy.exemptCollaborators && COLLABORATOR_ASSOCIATIONS.has(association ?? "");
}
