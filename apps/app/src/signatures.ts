import { SshSigError, verifySshSig } from "@byline/core";

export type CommitVerification = {
  signature: string | null;
  payload: string | null;
};

export type CommitSignature =
  | { sha: string; status: "unsigned" }
  | { sha: string; status: "not_ssh" }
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
