import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOpenSshEd25519PrivateKey } from "@byline/chain";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { parsePrivateKeyPem, privateKeyPem, publicKeyLine, toHex } from "../src/web/openssh.ts";

const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const pub = ed25519.getPublicKey(seed);
const pem = privateKeyPem(seed, pub, "byline-agent", 0x12345678);
const dir = mkdtempSync(join(tmpdir(), "byline-openssh-"));

describe("the page's OpenSSH key files", () => {
  it("are read by Byline's own key parser", () => {
    const parsed = parseOpenSshEd25519PrivateKey(pem);
    expect(parsed.publicKeyHex).toBe(toHex(pub));
    expect(Buffer.from(parsed.seed).toString("hex")).toBe(toHex(seed));
  });

  it("are read by ssh-keygen, which derives the same public key", () => {
    const file = join(dir, "page_key");
    writeFileSync(file, pem, { mode: 0o600 });
    const derived = execFileSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8" }).trim();
    expect(derived.split(" ").slice(0, 2)).toEqual(
      publicKeyLine(pub, "byline-agent").split(" ").slice(0, 2),
    );
  });

  it("read back a key made by ssh-keygen", () => {
    const file = join(dir, "keygen_key");
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", "t", "-f", file]);
    const parsed = parsePrivateKeyPem(readFileSync(file, "utf8"));
    expect(toHex(ed25519.getPublicKey(parsed.seed))).toBe(toHex(parsed.pub));
    expect(toHex(parsed.pub)).toBe(
      parseOpenSshEd25519PrivateKey(readFileSync(file, "utf8")).publicKeyHex,
    );
  });

  it("round trip, and refuse a damaged file", () => {
    const back = parsePrivateKeyPem(pem);
    expect(toHex(back.seed)).toBe(toHex(seed));
    expect(() => parsePrivateKeyPem("-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n")).toThrow();
  });
});
