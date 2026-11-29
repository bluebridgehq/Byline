import { describe, expect, it } from "vitest";
import { getBoolFlag, getStringFlag, parseFlags, requireStringFlag } from "../src/args.ts";

describe("CLI flag parser", () => {
  it("parses --flag value, --flag=value, boolean flags, and positionals", () => {
    const parsed = parseFlags([
      "--wallet",
      "wallets/agent.export",
      "--namespace=byline:git-ssh",
      "--repin",
      "extra",
    ]);
    expect(getStringFlag(parsed.flags, "wallet")).toBe("wallets/agent.export");
    expect(getStringFlag(parsed.flags, "namespace")).toBe("byline:git-ssh");
    expect(getBoolFlag(parsed.flags, "repin")).toBe(true);
    expect(getBoolFlag(parsed.flags, "missing")).toBe(false);
    expect(parsed.positional).toEqual(["extra"]);
  });

  it("throws when a required string flag is missing", () => {
    expect(() => requireStringFlag({}, "wallet")).toThrow(/--wallet/);
  });
});
