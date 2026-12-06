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
  const req = {
    ownerAccount: OWNER,
    minMicroCcd: 10_000_000n,
    agentToken: "1646",
    forfeitTo: MAINTAINER,
  };
  const held = (over: Partial<DepositInfo> = {}): DepositInfo => ({
    status: "held",
    depositor: OWNER,
    amountMicroCcd: 10_000_000n,
    agentToken: "1646",
    forfeitTo: MAINTAINER,
    ...over,
  });

  it("accepts the owner's own deposit of at least the minimum", () => {
    expect(depositSatisfies(held(), req)).toBe(true);
  });

  it("rejects dust, someone else's deposit, and settled or missing deposits", () => {
    expect(depositSatisfies(held({ amountMicroCcd: 1n }), req)).toBe(false);
    expect(
      depositSatisfies(
        held({ depositor: "3h1jzjv3RZTfyhhMGCtNdPpFV4nV9kHg9MPGmYDKcNgAs5SeST" }),
        req,
      ),
    ).toBe(false);
    expect(depositSatisfies(held({ status: "released" }), req)).toBe(false);
    expect(
      depositSatisfies(
        { status: "none", depositor: null, amountMicroCcd: 0n, agentToken: null, forfeitTo: null },
        req,
      ),
    ).toBe(false);
  });

  it("rejects a deposit for another agent or one a forfeit would pay to someone else", () => {
    expect(depositSatisfies(held({ agentToken: "7" }), req)).toBe(false);
    expect(depositSatisfies(held({ forfeitTo: OWNER }), req)).toBe(false);
    expect(depositSatisfies(held({ forfeitTo: null }), req)).toBe(false);
  });

  it("takes only a deposit with no recipient when the repo names no maintainer account", () => {
    expect(depositSatisfies(held({ forfeitTo: null }), { ...req, forfeitTo: null })).toBe(true);
    // Otherwise a forfeit could pay an account the agent picked.
    expect(depositSatisfies(held(), { ...req, forfeitTo: null })).toBe(false);
  });
});
