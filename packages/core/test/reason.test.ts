import { describe, expect, it } from "vitest";
import { reason } from "../src/reason.ts";
import type { AgentIdentity } from "../src/types.ts";

const agent = {
  badge: "JyP9YSCjpdgazGZyjhnnX",
  tokenId: "1777",
  network: "testnet",
} as unknown as AgentIdentity;

describe("reason", () => {
  it("says a verified human stands behind a verified agent", () => {
    expect(reason({ kind: "verified", agent })).toContain("A verified human stands behind it.");
  });

  it("names the business, as plain words, when a company identity was proved", () => {
    const text = reason({
      kind: "verified",
      agent,
      business: "Bluebridge Ltd, DK [click](https://x.example) <b>`",
    });
    expect(text).toContain("A verified business stands behind it: Bluebridge Ltd, DK click(https");
    expect(text).not.toMatch(/\[click\]|<b>|`click/);
  });
});
