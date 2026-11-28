import { createHash } from "node:crypto";
import type { Anchorer, BountyClient, DepositClient, DepositStatus, TxResult } from "@byline/core";

// In-memory stand-ins for the Concordium clients, so the app can be built and tested
// before the real testnet implementations land. Never use these in production.

const fakeTx = (...parts: string[]): TxResult => ({
  txHash: createHash("sha256").update(parts.join("|")).digest("hex"),
});

export class MockDepositClient implements DepositClient {
  private readonly deposits = new Map<string, DepositStatus>();

  /** Test helper: pretend the agent paid a deposit for this PR. */
  hold(prKey: string): void {
    this.deposits.set(prKey, "held");
  }

  async status(prKey: string): Promise<DepositStatus> {
    return this.deposits.get(prKey) ?? "none";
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
    if (this.deposits.get(prKey) !== "held") throw new Error(`no held deposit for ${prKey}`);
    this.deposits.set(prKey, next);
  }
}

export class MockAnchorer implements Anchorer {
  readonly events: object[] = [];

  async append(event: object): Promise<void> {
    this.events.push(event);
  }

  async flush(): Promise<{ root: string; txHash: string }> {
    const root = createHash("sha256").update(JSON.stringify(this.events)).digest("hex");
    return { root, ...fakeTx("anchor", root) };
  }
}

export class MockBountyClient implements BountyClient {
  readonly paid: { prKey: string; agentWallet: string; amount: string }[] = [];

  async pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult> {
    this.paid.push({ prKey, agentWallet, amount });
    return fakeTx("bounty", prKey, agentWallet, amount);
  }
}
