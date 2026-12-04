import { describe, expect, it } from "vitest";
import { checkCommit, isGithubMerge } from "../src/signatures.ts";
import fixture from "./fixtures/ssh-signed-commit.json" with { type: "json" };

describe("checkCommit", () => {
  it("accepts a valid SSH signature", () => {
    const r = checkCommit("abc", { signature: fixture.signature, payload: fixture.payload });
    expect(r.status).toBe("valid");
  });

  it("flags a tampered commit as invalid", () => {
    const r = checkCommit("abc", { signature: fixture.signature, payload: `${fixture.payload}x` });
    expect(r.status).toBe("invalid");
  });

  it("treats a missing signature as unsigned", () => {
    expect(checkCommit("abc", { signature: null, payload: null }).status).toBe("unsigned");
    expect(checkCommit("abc", undefined).status).toBe("unsigned");
  });

  it("does not try to parse GPG signatures", () => {
    const gpg = "-----BEGIN PGP SIGNATURE-----\nxyz\n-----END PGP SIGNATURE-----";
    expect(checkCommit("abc", { signature: gpg, payload: "p" }).status).toBe("not_ssh");
  });
});

describe("isGithubMerge", () => {
  const merge = {
    parents: [{}, {}],
    committer: { login: "web-flow" },
    commit: { verification: { verified: true } },
  };

  it("spots a merge commit GitHub made and signed", () => {
    expect(isGithubMerge(merge)).toBe(true);
  });

  it("ignores anything else", () => {
    expect(isGithubMerge({ ...merge, parents: [{}] })).toBe(false);
    expect(isGithubMerge({ ...merge, committer: { login: "someone" } })).toBe(false);
    expect(isGithubMerge({ ...merge, commit: { verification: { verified: false } } })).toBe(false);
    expect(isGithubMerge({})).toBe(false);
  });
});
