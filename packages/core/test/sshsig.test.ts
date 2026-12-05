import { describe, expect, it } from "vitest";
import { SshSigError, signSshSig, verifySshSig } from "../src/sshsig.ts";
import signFixture from "./fixtures/ssh-sign.json" with { type: "json" };
import fixture from "./fixtures/ssh-signed-commit.json" with { type: "json" };

describe("verifySshSig", () => {
  it("verifies a real SSH signed commit from GitHub", () => {
    const res = verifySshSig(fixture.signature, fixture.payload);
    expect(res.ok).toBe(true);
    expect(res.pubKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(res.openssh).toMatch(/^ssh-ed25519 AAAA/);
    expect(res.fingerprint).toMatch(/^SHA256:/);
  });

  it("fails when the commit payload is changed", () => {
    expect(verifySshSig(fixture.signature, `${fixture.payload}x`).ok).toBe(false);
  });

  it("rejects a namespace other than git", () => {
    expect(() => verifySshSig(fixture.signature, fixture.payload, "file")).toThrow(SshSigError);
  });

  it("rejects garbage without crashing", () => {
    expect(() =>
      verifySshSig("-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----", "x"),
    ).toThrow(SshSigError);
    expect(() => verifySshSig("", "x")).toThrow(SshSigError);
  });
});

describe("signSshSig", () => {
  const seed = Buffer.from(signFixture.seedHex, "hex");
  const pub = Buffer.from(signFixture.publicKeyHex, "hex");

  it("matches ssh-keygen -Y sign byte for byte", () => {
    expect(signSshSig(signFixture.message, seed, pub)).toBe(signFixture.signature);
  });

  it("verifies with the same key", () => {
    const res = verifySshSig(signSshSig("tree x\n\nmsg\n", seed, pub), "tree x\n\nmsg\n");
    expect(res.ok).toBe(true);
    expect(res.pubKeyHex).toBe(signFixture.publicKeyHex);
  });
});
