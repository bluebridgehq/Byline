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
  /** Set when the agent is registered on Concordium mainnet; absent means Byline's own network. */
  network?: "mainnet";
};

export type Verdict =
  /** `business` is set when the owner proved a company identity: its legal name and country. */
  | { kind: "verified"; agent: AgentIdentity; business?: string }
  | { kind: "unsigned" }
  | { kind: "unknown_key"; pubKeyHex: string }
  | { kind: "revoked"; agent: AgentIdentity }
  | { kind: "badge_invalid"; agent: AgentIdentity; issues: string[] }
  | { kind: "author_mismatch"; agent: AgentIdentity; prAuthor: string }
  /** Verified, but the repo asks for a Concordium ID proof by the owner and there is none. */
  | {
      kind: "owner_unproven";
      agent: AgentIdentity;
      proveUrl?: string;
      /** What the owner still has to prove, in plain words. */
      needs?: string[];
    }
  | { kind: "registry_unreachable" };

export type DepositStatus = "none" | "held" | "released" | "forfeited" | "waived" | "reclaimed";

/** Full on-chain record for a PR's deposit. depositor is null when nothing was deposited. */
export type DepositInfo = {
  status: DepositStatus;
  depositor: string | null;
  amountMicroCcd: bigint;
  /** CIS-8004 token id the deposit vouches for. null when nothing was deposited. */
  agentToken: string | null;
  /** Who a forfeit pays, fixed at deposit time. null when nobody can be paid. */
  forfeitTo: string | null;
  /** Which deposit on this PR and agent it is, from 1. 0 when nothing was deposited. */
  round: number;
};

/**
 * A deposit only counts when it is held, at least the repo's minimum, and a forfeit would pay
 * exactly the repo's maintainer account (or nobody, when the repo names none, so a forfeit can
 * never pay an account of the agent's choosing). The contract already guarantees the depositor
 * is the agent's owner or agent wallet.
 */
export function depositSatisfies(
  info: DepositInfo,
  req: { minMicroCcd: bigint; forfeitTo: string | null },
): boolean {
  return (
    info.status === "held" &&
    info.amountMicroCcd >= req.minMicroCcd &&
    info.forfeitTo === req.forfeitTo
  );
}

export type TxResult = { txHash: string };

/**
 * Implemented in packages/chain, called by apps/app. Deposits are keyed by PR and agent token:
 * only the agent's owner or agent wallet can deposit under a token, so nobody can squat it. A
 * verdict names the deposit's round, so it can only settle the deposit it was signed for.
 */
export interface DepositClient {
  info(prKey: string, agentToken: string): Promise<DepositInfo>;
  release(prKey: string, agentToken: string, round: number): Promise<TxResult>;
  /** Pays the `forfeit_to` account the depositor named when depositing. */
  forfeit(prKey: string, agentToken: string, round: number): Promise<TxResult>;
}

/** Posts a Byline anchor (see anchor.ts) on chain with RegisterData, and reads one back. */
/** A finalized RegisterData transaction: its data and the account that sent it. */
export type AnchorRead = { data: Uint8Array; sender: string } | null;

export interface Anchorer {
  anchor(data: Uint8Array): Promise<TxResult>;
  /** A finalized RegisterData transaction, or null if there is none. */
  read(txHash: string): Promise<AnchorRead>;
}

export interface BountyClient {
  pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult>;
}

/** Stable key for a PR across the whole system: "owner/repo#123". */
export const prKey = (owner: string, repo: string, number: number): string =>
  `${owner}/${repo}#${number}`;

/** True for keys shaped like prKey() output. Byline never signs verdicts for any other shape. */
export const isPrKey = (s: string): boolean => /^[^/\s#]+\/[^/\s#]+#\d+$/.test(s);
