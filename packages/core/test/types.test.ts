import { describe, expect, it } from "vitest";
import { type DepositInfo, depositSatisfies, isPrKey, prKey } from "../src/types.ts";

describe("isPrKey", () => {
  it("accepts what prKey() builds", () => {
    expect(isPrKey(prKey("bluebridgehq", "byline-demo", 7))).toBe(true);
    expect(isPrKey("a.b/c_d-e#123")).toBe(true);
  });

  it.each(["byline-demo#7", "#7", "bluebridgehq/byline-demo", "o/r#x", "o/r/x#1", "o /r#1", ""])(
    "rejects %s",
    (k) => {
      expect(isPrKey(k)).toBe(false);
    },
  );
});

describe("depositSatisfies", () => {
  const OWNER = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
  const MAINTAINER = "3h1jzjv3RZTfyhhMGCtNdPpFV4nV9kHg9MPGmYDKcNgAs5SeST";
  const req = { minMicroCcd: 10_000_000n, forfeitTo: MAINTAINER };
  const held = (over: Partial<DepositInfo> = {}): DepositInfo => ({
    status: "held",
    depositor: OWNER,
    amountMicroCcd: 10_000_000n,
    agentToken: "1646",
    forfeitTo: MAINTAINER,
    round: 1,
    ...over,
  });

  it("accepts a held deposit of at least the minimum, from the owner or the agent wallet", () => {
    expect(depositSatisfies(held(), req)).toBe(true);
    // The contract only takes deposits from the agent's owner or its agent wallet.
    expect(depositSatisfies(held({ depositor: MAINTAINER }), req)).toBe(true);
    expect(depositSatisfies(held({ round: 4 }), req)).toBe(true);
  });

  it.each(["released", "forfeited", "waived", "reclaimed", "none"] as const)(
    "rejects a deposit that is %s",
    (status) => {
      expect(depositSatisfies(held({ status }), req)).toBe(false);
    },
  );

  it("rejects dust, and one a forfeit would pay to someone else", () => {
    expect(depositSatisfies(held({ amountMicroCcd: 1n }), req)).toBe(false);
    expect(depositSatisfies(held({ forfeitTo: OWNER }), req)).toBe(false);
    expect(depositSatisfies(held({ forfeitTo: null }), req)).toBe(false);
  });

  it("takes only a deposit with no recipient when the repo names no maintainer account", () => {
    expect(depositSatisfies(held({ forfeitTo: null }), { ...req, forfeitTo: null })).toBe(true);
    // Otherwise a forfeit could pay an account the agent picked.
    expect(depositSatisfies(held(), { ...req, forfeitTo: null })).toBe(false);
  });
});
