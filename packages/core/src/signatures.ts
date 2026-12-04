import { SshSigError, verifySshSig } from "./sshsig.ts";

export type CommitVerification = {
  signature: string | null;
  payload: string | null;
};

export type CommitSignature =
  | { sha: string; status: "unsigned" }
  | { sha: string; status: "not_ssh" }
  | { sha: string; status: "github_merge" }
  | { sha: string; status: "invalid"; reason: string }
  | { sha: string; status: "valid"; pubKeyHex: string; fingerprint: string };

/** Checks one commit's SSH signature using the raw data GitHub returns in commit.verification. */
export function checkCommit(sha: string, v: CommitVerification | undefined): CommitSignature {
  if (!v?.signature || !v.payload) return { sha, status: "unsigned" };
  if (!v.signature.includes("BEGIN SSH SIGNATURE")) return { sha, status: "not_ssh" };
  try {
    const res = verifySshSig(v.signature, v.payload);
    if (!res.ok) return { sha, status: "invalid", reason: "signature does not match commit" };
    return { sha, status: "valid", pubKeyHex: res.pubKeyHex, fingerprint: res.fingerprint };
  } catch (err) {
    const reason = err instanceof SshSigError ? err.message : "could not parse signature";
    return { sha, status: "invalid", reason };
  }
}

/** The parts of a GitHub API commit that identify a merge made by GitHub itself. */
export type GithubCommitShape = {
  parents?: unknown[];
  committer?: { login?: string } | null;
  commit?: { verification?: { verified?: boolean } | null };
};

/**
 * A merge commit GitHub made and signed, as the "Update branch" button does. It only brings the
 * base branch into the PR, so it is shown but not counted: the PR's own commits still have to be
 * signed by the agent.
 */
export function isGithubMerge(c: GithubCommitShape): boolean {
  return (
    (c.parents?.length ?? 0) > 1 &&
    c.committer?.login === "web-flow" &&
    c.commit?.verification?.verified === true
  );
}
