import { prKey } from "@byline/core";
import { describe, expect, it } from "vitest";
import { MockDepositClient } from "../src/mock.ts";

describe("MockDepositClient", () => {
  const key = prKey("bluebridgehq", "byline-demo", 1);

  it("moves a held deposit to released", async () => {
    const client = new MockDepositClient();
    expect(await client.status(key)).toBe("none");
    client.hold(key);
    const { txHash } = await client.release(key);
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await client.status(key)).toBe("released");
  });

  it("refuses to settle a deposit twice", async () => {
    const client = new MockDepositClient();
    client.hold(key);
    await client.forfeit(key, "maintainer");
    await expect(client.release(key)).rejects.toThrow(/no held deposit/);
  });
});
