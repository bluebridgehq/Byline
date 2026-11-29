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
  const req = { ownerAccount: OWNER, minMicroCcd: 10_000_000n };
  const held = (over: Partial<DepositInfo> = {}): DepositInfo => ({
    status: "held",
    depositor: OWNER,
    amountMicroCcd: 10_000_000n,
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
    expect(depositSatisfies({ status: "none", depositor: null, amountMicroCcd: 0n }, req)).toBe(
      false,
    );
  });
});
