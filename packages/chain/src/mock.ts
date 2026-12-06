import { createHash } from "node:crypto";
import type {
  Anchorer,
  AnchorRead,
  BountyClient,
  DepositClient,
  DepositInfo,
  DepositStatus,
  TxResult,
} from "@byline/core";

// In-memory stand-ins for the Concordium clients, so the app can be built and tested
// before the real testnet implementations land. Never use these in production.

const fakeTx = (...parts: string[]): TxResult => ({
  txHash: createHash("sha256").update(parts.join("|")).digest("hex"),
});

export class MockDepositClient implements DepositClient {
  private readonly deposits = new Map<string, DepositInfo>();

  /** Test helper: pretend `depositor` paid a deposit for agent `agentToken` on this PR. */
  hold(
    prKey: string,
    agentToken = "1",
    amountMicroCcd = 10_000_000n,
    terms: { depositor?: string; forfeitTo?: string | null } = {},
  ): void {
    const prev = this.deposits.get(slot(prKey, agentToken));
    if (prev?.status === "held") throw new Error(`a deposit is already held for ${prKey}`);
    this.deposits.set(slot(prKey, agentToken), {
      status: "held",
      depositor: terms.depositor ?? "mock-owner",
      amountMicroCcd,
      agentToken,
      forfeitTo: terms.forfeitTo === undefined ? "mock-maintainer" : terms.forfeitTo,
      round: (prev?.round ?? 0) + 1,
    });
  }

  async info(prKey: string, agentToken: string): Promise<DepositInfo> {
    return (
      this.deposits.get(slot(prKey, agentToken)) ?? {
        status: "none",
        depositor: null,
        amountMicroCcd: 0n,
        agentToken: null,
        forfeitTo: null,
        round: 0,
      }
    );
  }

  async release(prKey: string, agentToken: string, round: number): Promise<TxResult> {
    this.settle(prKey, agentToken, round, "released");
    return fakeTx("release", prKey, agentToken, String(round));
  }

  async forfeit(prKey: string, agentToken: string, round: number): Promise<TxResult> {
    const to = (await this.info(prKey, agentToken)).forfeitTo;
    if (!to) throw new Error(`deposit for ${prKey} names no forfeit recipient`);
    this.settle(prKey, agentToken, round, "forfeited");
    return fakeTx("forfeit", prKey, agentToken, String(round), to);
  }

  private settle(prKey: string, agentToken: string, round: number, next: DepositStatus): void {
    const d = this.deposits.get(slot(prKey, agentToken));
    if (d?.status !== "held") throw new Error(`no held deposit for ${prKey}`);
    if (d.round !== round)
      throw new Error(`deposit for ${prKey} is round ${d.round}, not ${round}`);
    this.deposits.set(slot(prKey, agentToken), { ...d, status: next });
  }
}

const slot = (prKey: string, agentToken: string) => `${prKey}|${agentToken}`;

/** The account a MockAnchorer says sent its anchors. */
export const MOCK_ANCHOR_ACCOUNT = "4n3gia6rs5pA1siMbCMjt2AcpWibAzLoZwpQQUNzmEqwpb64zc";

export class MockAnchorer implements Anchorer {
  readonly posted = new Map<string, Uint8Array>();

  constructor(readonly sender = MOCK_ANCHOR_ACCOUNT) {}

  async anchor(data: Uint8Array): Promise<TxResult> {
    const tx = fakeTx("anchor", Buffer.from(data).toString("hex"));
    this.posted.set(tx.txHash, data);
    return tx;
  }

  async read(txHash: string): Promise<AnchorRead> {
    const data = this.posted.get(txHash);
    return data ? { data, sender: this.sender } : null;
  }
}

export class MockBountyClient implements BountyClient {
  readonly paid: { prKey: string; agentWallet: string; amount: string }[] = [];

  async pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult> {
    this.paid.push({ prKey, agentWallet, amount });
    return fakeTx("bounty", prKey, agentWallet, amount);
  }
}
