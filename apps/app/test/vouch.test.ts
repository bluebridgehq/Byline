import { describe, expect, it } from "vitest";
import { addVouch, findEntry, isGithubLogin } from "../src/vouch.ts";

const FILE = `# Vouched users for this repo.
# Syntax: one handle per line, sorted.

alice
-github:bob spam bot
github:Carol
-mallory automated advertising
zed
`;

describe("findEntry", () => {
  it("finds vouched and denounced handles, with or without the github prefix", () => {
    expect(findEntry(FILE, "alice")).toEqual({ denounced: false });
    expect(findEntry(FILE, "carol")).toEqual({ denounced: false });
    expect(findEntry(FILE, "bob")).toEqual({ denounced: true });
    expect(findEntry(FILE, "Mallory")).toEqual({ denounced: true });
  });

  it("ignores comments, other platforms and missing handles", () => {
    expect(findEntry(FILE, "Vouched")).toBeNull();
    expect(findEntry("gitlab:dave\n", "dave")).toBeNull();
    expect(findEntry(FILE, "dave")).toBeNull();
  });
});

describe("addVouch", () => {
  it("inserts in sorted order, ignoring the denounce prefix and platform", () => {
    const out = addVouch(FILE, "byline-agent", "verified via Concordium");
    expect(out.split("\n").slice(3, 7)).toEqual([
      "alice",
      "-github:bob spam bot",
      "github:byline-agent verified via Concordium",
      "github:Carol",
    ]);
    expect(out.endsWith("zed\n")).toBe(true);
  });

  it("appends after the last entry and keeps the trailing newline", () => {
    expect(addVouch(FILE, "zz-top", "x").endsWith("zed\ngithub:zz-top x\n")).toBe(true);
    expect(addVouch("# header\n", "amy", "x")).toBe("# header\ngithub:amy x\n");
    expect(addVouch("", "amy", "x")).toBe("github:amy x\n");
    expect(addVouch("bob", "amy", "x")).toBe("github:amy x\nbob");
  });

  it("flattens the comment onto one line", () => {
    expect(addVouch("", "amy", "line one\nline two")).toBe("github:amy line one line two\n");
  });

  it("refuses anything that is not a GitHub login", () => {
    expect(() => addVouch(FILE, "evil\n-alice", "x")).toThrow();
    expect(isGithubLogin("good-agent")).toBe(true);
    for (const bad of ["", "-lead", "trail-", "double--dash", "a b", "x".repeat(40), "bot[bot]"]) {
      expect(isGithubLogin(bad)).toBe(false);
    }
  });
});
