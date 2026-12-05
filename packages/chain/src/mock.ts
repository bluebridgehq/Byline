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
  hold(
    prKey: string,
    depositor = "mock-owner",
    amountMicroCcd = 10_000_000n,
    terms: { agentToken?: string; forfeitTo?: string | null } = {},
  ): void {
    this.deposits.set(slot(prKey, depositor), {
      status: "held",
      depositor,
      amountMicroCcd,
      agentToken: terms.agentToken ?? "1",
      forfeitTo: terms.forfeitTo === undefined ? "mock-maintainer" : terms.forfeitTo,
    });
  }

  async status(prKey: string, depositor: string): Promise<DepositStatus> {
    return (await this.info(prKey, depositor)).status;
  }

  async info(prKey: string, depositor: string): Promise<DepositInfo> {
    return (
      this.deposits.get(slot(prKey, depositor)) ?? {
        status: "none",
        depositor: null,
        amountMicroCcd: 0n,
        agentToken: null,
        forfeitTo: null,
      }
    );
  }

  async release(prKey: string, depositor: string): Promise<TxResult> {
    this.settle(prKey, depositor, "released");
    return fakeTx("release", prKey, depositor);
  }

  async forfeit(prKey: string, depositor: string): Promise<TxResult> {
    const to = (await this.info(prKey, depositor)).forfeitTo;
    if (!to) throw new Error(`deposit for ${prKey} names no forfeit recipient`);
    this.settle(prKey, depositor, "forfeited");
    return fakeTx("forfeit", prKey, depositor, to);
  }

  private settle(prKey: string, depositor: string, next: DepositStatus): void {
    const d = this.deposits.get(slot(prKey, depositor));
    if (d?.status !== "held") throw new Error(`no held deposit for ${prKey}`);
    this.deposits.set(slot(prKey, depositor), { ...d, status: next });
  }
}

const slot = (prKey: string, depositor: string) => `${prKey}|${depositor}`;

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
