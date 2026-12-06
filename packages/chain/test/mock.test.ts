import { prKey } from "@byline/core";
import { describe, expect, it } from "vitest";
import { MockDepositClient } from "../src/mock.ts";

describe("MockDepositClient", () => {
  const key = prKey("bluebridgehq", "byline-demo", 1);

  it("moves a held deposit to released", async () => {
    const client = new MockDepositClient();
    expect((await client.info(key, "7")).status).toBe("none");
    client.hold(key, "7");
    const { txHash } = await client.release(key, "7", 1);
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await client.info(key, "7")).status).toBe("released");
  });

  it("refuses to settle a deposit twice", async () => {
    const client = new MockDepositClient();
    client.hold(key, "7");
    await client.forfeit(key, "7", 1);
    await expect(client.release(key, "7", 1)).rejects.toThrow(/no held deposit/);
  });

  it("forfeits only to the recipient fixed at deposit time", async () => {
    const client = new MockDepositClient();
    client.hold(key, "7", 10n, { forfeitTo: null });
    await expect(client.forfeit(key, "7", 1)).rejects.toThrow(/no forfeit recipient/);
    expect((await client.info(key, "7")).status).toBe("held");
  });

  it("takes a new round once the last deposit is settled, and settles only that round", async () => {
    const client = new MockDepositClient();
    client.hold(key, "7");
    expect(() => client.hold(key, "7")).toThrow(/already held/);
    await client.release(key, "7", 1);
    client.hold(key, "7", 20n);
    expect(await client.info(key, "7")).toMatchObject({ status: "held", round: 2 });
    await expect(client.forfeit(key, "7", 1)).rejects.toThrow(/round 2, not 1/);
  });

  it("keeps each agent's deposit for a PR apart", async () => {
    const client = new MockDepositClient();
    client.hold(key, "8", 1n);
    expect((await client.info(key, "7")).status).toBe("none");
    client.hold(key, "7");
    await client.release(key, "7", 1);
    expect((await client.info(key, "8")).status).toBe("held");
  });
});
