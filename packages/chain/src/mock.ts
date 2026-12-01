import { createHash } from "node:crypto";
import type {
  Anchorer,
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

  /** Test helper: pretend `depositor` paid a deposit for this PR. */
  hold(prKey: string, depositor = "mock-owner", amountMicroCcd = 10_000_000n): void {
    this.deposits.set(prKey, { status: "held", depositor, amountMicroCcd });
  }

  async status(prKey: string): Promise<DepositStatus> {
    return (await this.info(prKey)).status;
  }

  async info(prKey: string): Promise<DepositInfo> {
    return this.deposits.get(prKey) ?? { status: "none", depositor: null, amountMicroCcd: 0n };
  }

  async release(prKey: string): Promise<TxResult> {
    this.settle(prKey, "released");
    return fakeTx("release", prKey);
  }

  async forfeit(prKey: string, to: string): Promise<TxResult> {
    this.settle(prKey, "forfeited");
    return fakeTx("forfeit", prKey, to);
  }

  private settle(prKey: string, next: DepositStatus): void {
    const d = this.deposits.get(prKey);
    if (d?.status !== "held") throw new Error(`no held deposit for ${prKey}`);
    this.deposits.set(prKey, { ...d, status: next });
  }
}

export class MockAnchorer implements Anchorer {
  readonly posted = new Map<string, Uint8Array>();

  async anchor(data: Uint8Array): Promise<TxResult> {
    const tx = fakeTx("anchor", Buffer.from(data).toString("hex"));
    this.posted.set(tx.txHash, data);
    return tx;
  }

  async read(txHash: string): Promise<Uint8Array | null> {
    return this.posted.get(txHash) ?? null;
  }
}

export class MockBountyClient implements BountyClient {
  readonly paid: { prKey: string; agentWallet: string; amount: string }[] = [];

  async pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult> {
    this.paid.push({ prKey, agentWallet, amount });
    return fakeTx("bounty", prKey, agentWallet, amount);
  }
}
