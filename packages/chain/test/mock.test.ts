import { prKey } from "@byline/core";
import { describe, expect, it } from "vitest";
import { MockDepositClient } from "../src/mock.ts";

describe("MockDepositClient", () => {
  const key = prKey("bluebridgehq", "byline-demo", 1);

  it("moves a held deposit to released", async () => {
    const client = new MockDepositClient();
    expect(await client.status(key, "owner")).toBe("none");
    client.hold(key, "owner");
    const { txHash } = await client.release(key, "owner");
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await client.status(key, "owner")).toBe("released");
  });

  it("refuses to settle a deposit twice", async () => {
    const client = new MockDepositClient();
    client.hold(key, "owner");
    await client.forfeit(key, "owner");
    await expect(client.release(key, "owner")).rejects.toThrow(/no held deposit/);
  });

  it("forfeits only to the recipient fixed at deposit time", async () => {
    const client = new MockDepositClient();
    client.hold(key, "owner", 10n, { forfeitTo: null });
    await expect(client.forfeit(key, "owner")).rejects.toThrow(/no forfeit recipient/);
    expect(await client.status(key, "owner")).toBe("held");
  });

  it("keeps each depositor's deposit for a PR apart", async () => {
    const client = new MockDepositClient();
    client.hold(key, "stranger", 1n);
    expect(await client.status(key, "owner")).toBe("none");
    client.hold(key, "owner");
    await client.release(key, "owner");
    expect(await client.status(key, "stranger")).toBe("held");
  });
});
