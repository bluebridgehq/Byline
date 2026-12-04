import {
  AccountAddress,
  AccountTransactionType,
  buildAccountSigner,
  Transaction,
} from "@concordium/web-sdk";
import type { ConcordiumGRPCNodeClient } from "@concordium/web-sdk/nodejs";
import { type ContractRef, createGrpcClient, DEPOSIT_CONTRACT_NAME, jsonSafe } from "./deposit.ts";
import type { GrpcConfig, LoadedWallet } from "./submit.ts";

export type SponsorPolicy = {
  /** Only this contract instance may be invoked via sponsored UpdateContract transactions. */
  depositContract: ContractRef;
  /** Allowed entrypoints on depositContract. */
  allowedEntrypoints?: string[];
  /** Operator account allowed to submit sponsored RegisterData anchor transactions. */
  operatorAccount?: string;
  /** Account allowed to send sponsored bounty payments, and only in bountyToken. */
  bountyAccount?: string;
  bountyToken?: string;
  /** Maximum execution energy the sponsor will pay for (default: 30_000). */
  maxEnergy?: bigint;
  /** Maximum expiry window from now in seconds (default: 600 = 10 minutes). */
  maxExpirySeconds?: number;
  /** Maximum sponsored transactions per sender account per minute (default: 20). */
  maxRequestsPerAccountPerMinute?: number;
};

export class SponsorPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SponsorPolicyError";
  }
}

type SignableV1 = Extract<Transaction.Signable, { version: 1 }>;

/** Checks the sender's own signature on a half-signed transaction. */
export type SenderVerifier = (signable: SignableV1) => Promise<boolean>;

export type SponsorSubmitResult = {
  txHash: string;
  explorerUrl: string;
  sponsorAddress: string;
};

/**
 * Locked-down Concordium V1 sponsor service (PLAN §10 security checklist):
 * - Only sponsors `byline_deposit` entrypoints (`deposit`, `release`, `forfeit`) and
 *   `RegisterData` from `operatorAccount`, and bounty payments in `bountyToken` from
 *   `bountyAccount`.
 * - Enforces 0 CCD attached on `release` and `forfeit`, energy cap, expiry <= 10 min,
 *   and per-account rate limiting.
 * - One process per sponsor account so nonces/concurrency stay clean.
 */
export class SponsorService {
  readonly sponsorAddress: string;
  private readonly allowedEntrypoints: Set<string>;
  private readonly maxEnergy: bigint;
  private readonly maxExpirySeconds: number;
  private readonly maxPerMinute: number;
  private readonly client: ConcordiumGRPCNodeClient;
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly verifySender: SenderVerifier;

  constructor(
    private readonly sponsorWallet: LoadedWallet,
    private readonly policy: SponsorPolicy,
    grpc?: GrpcConfig,
    verifySender?: SenderVerifier,
  ) {
    this.sponsorAddress = sponsorWallet.address;
    this.allowedEntrypoints = new Set(
      policy.allowedEntrypoints ?? [
        `${DEPOSIT_CONTRACT_NAME}.deposit`,
        `${DEPOSIT_CONTRACT_NAME}.release`,
        `${DEPOSIT_CONTRACT_NAME}.forfeit`,
        `${DEPOSIT_CONTRACT_NAME}.reclaim`,
      ],
    );
    this.maxEnergy = policy.maxEnergy ?? 30_000n;
    this.maxExpirySeconds = policy.maxExpirySeconds ?? 600;
    this.maxPerMinute = policy.maxRequestsPerAccountPerMinute ?? 20;
    this.client = createGrpcClient(grpc);
    this.verifySender = verifySender ?? ((signable) => this.verifyAgainstChain(signable));
  }

  /**
   * Validate a V1 signable transaction against the sponsor policy. Throws SponsorPolicyError on any
   * violation. Pure: it does not touch the rate limit, which only counts verified requests.
   */
  validate(signable: Transaction.Signable, nowMs = Date.now()): void {
    if (signable.version !== 1) {
      throw new SponsorPolicyError("Only version 1 sponsored transactions are accepted");
    }
    const header = signable.header;
    const sponsorAcc = header.sponsor?.account;
    if (!sponsorAcc || sponsorAcc.address !== this.sponsorAddress) {
      throw new SponsorPolicyError(
        `Transaction sponsor (${sponsorAcc?.address ?? "none"}) does not match ${this.sponsorAddress}`,
      );
    }

    // Expiry check (<= maxExpirySeconds from now and not already expired)
    const expiryMs = Number(header.expiry.expiryEpochSeconds) * 1000;
    if (expiryMs <= nowMs) {
      throw new SponsorPolicyError("Transaction is already expired");
    }
    if (expiryMs - nowMs > this.maxExpirySeconds * 1000) {
      throw new SponsorPolicyError(
        `Transaction expiry exceeds maximum allowed window (${this.maxExpirySeconds}s)`,
      );
    }

    // Energy cap
    if (header.executionEnergyAmount.value > this.maxEnergy) {
      throw new SponsorPolicyError(
        `Execution energy ${header.executionEnergyAmount.value} exceeds cap ${this.maxEnergy}`,
      );
    }

    const sender = header.sender.address;

    // Payload allowlist
    const payload = signable.payload as unknown as {
      type: AccountTransactionType;
      tokenId?: { value: string };
      address?: { index: bigint; subindex: bigint };
      receiveName?: { value: string };
      amount?: { microCcdAmount: bigint };
    };

    if (payload.type === AccountTransactionType.Update) {
      const addr = payload.address;
      if (
        !addr ||
        Number(addr.index) !== this.policy.depositContract.index ||
        Number(addr.subindex) !== this.policy.depositContract.subindex
      ) {
        throw new SponsorPolicyError(
          `Contract <${addr?.index},${addr?.subindex}> is not allowlisted`,
        );
      }
      const receive = payload.receiveName?.value ?? "";
      if (!this.allowedEntrypoints.has(receive)) {
        throw new SponsorPolicyError(`Entrypoint "${receive}" is not allowlisted`);
      }
      // release and forfeit MUST carry 0 CCD
      if (
        receive !== `${DEPOSIT_CONTRACT_NAME}.deposit` &&
        (payload.amount?.microCcdAmount ?? 0n) !== 0n
      ) {
        throw new SponsorPolicyError(`Non-deposit entrypoint "${receive}" must attach 0 CCD`);
      }
      return;
    }

    if (payload.type === AccountTransactionType.RegisterData) {
      if (!this.policy.operatorAccount || sender !== this.policy.operatorAccount) {
        throw new SponsorPolicyError("RegisterData sponsorship is restricted to operatorAccount");
      }
      return;
    }

    if (payload.type === AccountTransactionType.TokenUpdate) {
      if (!this.policy.bountyAccount || sender !== this.policy.bountyAccount) {
        throw new SponsorPolicyError("Token transfers are sponsored only from bountyAccount");
      }
      if (payload.tokenId?.value !== this.policy.bountyToken) {
        throw new SponsorPolicyError(`Token "${payload.tokenId?.value}" is not sponsored`);
      }
      return;
    }

    throw new SponsorPolicyError(`Transaction type "${payload.type}" is not sponsored`);
  }

  /** Validate and add the sponsor signature to a half-signed V1 transaction JSON. */
  async sponsorHalfSigned(
    signableJson: unknown,
    nowMs = Date.now(),
  ): Promise<Transaction.Signable> {
    const signable = Transaction.signableFromJSON(signableJson);
    this.validate(signable, nowMs);
    if (signable.version !== 1) {
      throw new SponsorPolicyError("Only version 1 sponsored transactions are accepted");
    }
    // Only a request the sender really signed may use up the sender's quota.
    if (!(await this.verifySender(signable))) {
      throw new SponsorPolicyError("Sender signature is missing or invalid");
    }
    this.checkRateLimit(signable.header.sender.address, nowMs);
    const signer = buildAccountSigner(this.sponsorWallet.exportData);
    return Transaction.sponsor(signable, signer);
  }

  /** Validate, add sponsor signature, finalize, submit to Concordium testnet, and wait for finalization. */
  async sponsorAndSubmit(signableJson: unknown): Promise<SponsorSubmitResult> {
    const fullySigned = await this.sponsorHalfSigned(signableJson);
    const finalized = Transaction.finalize(fullySigned);
    const hash = await this.client.sendTransaction(finalized);
    const final = await this.client.waitForTransactionFinalization(hash);
    const summary = final.summary as { rejectReason?: unknown };
    if (summary?.rejectReason) {
      throw new Error(
        `Sponsored transaction ${hash.toString()} rejected: ${jsonSafe(summary.rejectReason)}`,
      );
    }
    const txHash = hash.toString();
    return {
      txHash,
      explorerUrl: `https://ccdexplorer.io/testnet/transaction/${txHash}`,
      sponsorAddress: this.sponsorAddress,
    };
  }

  private async verifyAgainstChain(signable: SignableV1): Promise<boolean> {
    const sig = signable.signatures?.sender;
    if (!sig || Object.keys(sig).length === 0) return false;
    const info = await this.client.getAccountInfo(signable.header.sender);
    return Transaction.verifySignature(signable, sig, info);
  }

  private checkRateLimit(sender: string, nowMs: number): void {
    const windowStart = nowMs - 60_000;
    const recent = (this.rateBuckets.get(sender) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.maxPerMinute) {
      throw new SponsorPolicyError(`Rate limit exceeded for ${sender}`);
    }
    recent.push(nowMs);
    this.rateBuckets.set(sender, recent);
  }
}

export { AccountAddress };
