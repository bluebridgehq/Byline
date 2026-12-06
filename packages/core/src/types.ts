// Shared contract between the GitHub side (apps/app) and the Concordium side (packages/chain).
// Change it only when both sides agree.

export type AgentIdentity = {
  /** 32 byte Ed25519 key from the commit signature, hex. */
  pubKeyHex: string;
  /** Concordium account that owns the key in CIS-8. */
  ownerAccount: string;
  /** CIS-8004 token address (Base58Check). */
  badge: string;
  tokenId: string;
  /** GitHub login declared in the Agent Card. */
  githubLogin?: string;
  /** Raw results from the registry check-badge endpoint. */
  checks: Record<string, boolean | string>;
};

export type Verdict =
  | { kind: "verified"; agent: AgentIdentity }
  | { kind: "unsigned" }
  | { kind: "unknown_key"; pubKeyHex: string }
  | { kind: "revoked"; agent: AgentIdentity }
  | { kind: "badge_invalid"; agent: AgentIdentity; issues: string[] }
  | { kind: "author_mismatch"; agent: AgentIdentity; prAuthor: string }
  /** Verified, but the repo asks for a Concordium ID proof by the owner and there is none. */
  | { kind: "owner_unproven"; agent: AgentIdentity; proveUrl?: string }
  | { kind: "registry_unreachable" };

export type DepositStatus = "none" | "held" | "released" | "forfeited";

/** Full on-chain record for a PR's deposit. depositor is null when nothing was deposited. */
export type DepositInfo = {
  status: DepositStatus;
  depositor: string | null;
  amountMicroCcd: bigint;
  /** CIS-8004 token id the deposit vouches for. null when nothing was deposited. */
  agentToken: string | null;
  /** Who a forfeit pays, fixed at deposit time. null when nobody can be paid. */
  forfeitTo: string | null;
};

/**
 * A deposit only counts when the agent's own owner paid at least the repo's minimum, for this
 * agent, and a forfeit would pay exactly the repo's maintainer account (or nobody, when the repo
 * names none, so a forfeit can never pay an account of the agent's choosing).
 */
export function depositSatisfies(
  info: DepositInfo,
  req: {
    ownerAccount: string;
    minMicroCcd: bigint;
    agentToken: string;
    forfeitTo: string | null;
  },
): boolean {
  return (
    info.status === "held" &&
    info.depositor === req.ownerAccount &&
    info.amountMicroCcd >= req.minMicroCcd &&
    info.agentToken === req.agentToken &&
    info.forfeitTo === req.forfeitTo
  );
}

export type TxResult = { txHash: string };

/**
 * Implemented in packages/chain, called by apps/app. Deposits are keyed by PR and depositor, so
 * a stranger's deposit under the same PR key can never block or stand in for the owner's.
 */
export interface DepositClient {
  status(prKey: string, depositor: string): Promise<DepositStatus>;
  info(prKey: string, depositor: string): Promise<DepositInfo>;
  release(prKey: string, depositor: string): Promise<TxResult>;
  /** Pays the `forfeit_to` account the depositor named when depositing. */
  forfeit(prKey: string, depositor: string): Promise<TxResult>;
}

/** Posts a Byline anchor (see anchor.ts) on chain with RegisterData, and reads one back. */
export interface Anchorer {
  anchor(data: Uint8Array): Promise<TxResult>;
  /** The registered data of a finalized RegisterData transaction, or null if there is none. */
  read(txHash: string): Promise<Uint8Array | null>;
}

export interface BountyClient {
  pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult>;
}

/** Stable key for a PR across the whole system: "owner/repo#123". */
export const prKey = (owner: string, repo: string, number: number): string =>
  `${owner}/${repo}#${number}`;

/** True for keys shaped like prKey() output. Byline never signs verdicts for any other shape. */
export const isPrKey = (s: string): boolean => /^[^/\s#]+\/[^/\s#]+#\d+$/.test(s);
