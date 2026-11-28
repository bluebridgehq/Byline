import { describe, expect, it } from "vitest";
import fixture from "../../../packages/core/test/fixtures/ssh-signed-commit.json" with {
  type: "json",
};
import { checkCommit } from "../src/signatures.ts";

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
