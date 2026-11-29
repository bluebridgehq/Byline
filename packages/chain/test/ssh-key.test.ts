import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  signRawEd25519,
} from "../src/ssh-key.ts";

function sshString(buf: Buffer | string): Buffer {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function makeTestOpenSshKey(
  seed: Uint8Array,
  comment = "test-agent",
): {
  pem: string;
  pubLine: string;
  pubHex: string;
} {
  const pk = Buffer.from(ed25519.getPublicKey(seed));
  const pubBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(pk)]);
  const sk64 = Buffer.concat([Buffer.from(seed), pk]);
  const check = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const privInner = Buffer.concat([
    check,
    check,
    sshString("ssh-ed25519"),
    sshString(pk),
    sshString(sk64),
    sshString(comment),
  ]);
  const padLen = (8 - (privInner.length % 8)) % 8;
  const pad = Buffer.from(Array.from({ length: padLen }, (_, i) => i + 1));
  const privBlock = Buffer.concat([privInner, pad]);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1, 0);
  const full = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "utf8"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    count,
    sshString(pubBlob),
    sshString(privBlock),
  ]);
  const pem = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    full.toString("base64"),
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");
  return {
    pem,
    pubLine: `ssh-ed25519 ${pubBlob.toString("base64")} ${comment}`,
    pubHex: pk.toString("hex"),
  };
}

describe("OpenSSH Ed25519 key parsing and raw signing", () => {
  it("extracts seed, public key, and signs canonical bytes cleanly", () => {
    const seed = new Uint8Array(32).fill(7);
    const { pem, pubLine, pubHex } = makeTestOpenSshKey(seed);

    const parsed = parseOpenSshEd25519PrivateKey(pem);
    expect(parsed.publicKeyHex).toBe(pubHex);
    expect(Buffer.from(parsed.seed).equals(Buffer.from(seed))).toBe(true);
    expect(parsed.fingerprint).toMatch(/^SHA256:/);

    const fromPub = parseOpenSshEd25519PublicKey(pubLine);
    expect(fromPub.publicKeyHex).toBe(pubHex);
    expect(fromPub.fingerprint).toBe(parsed.fingerprint);

    const msg = Buffer.from("CIS-8/v1/canonical-test", "utf8");
    const sigHex = signRawEd25519(msg, parsed.seed);
    expect(sigHex).toHaveLength(128);
    expect(ed25519.verify(Buffer.from(sigHex, "hex"), msg, parsed.publicKey)).toBe(true);
  });

  it("rejects non-OpenSSH private key input", () => {
    expect(() => parseOpenSshEd25519PrivateKey("not a key")).toThrow(/OPENSSH PRIVATE KEY/);
  });

  it("rejects non-ed25519 public key line", () => {
    expect(() => parseOpenSshEd25519PublicKey("ssh-rsa AAAAB3Nza")).toThrow(/ssh-ed25519/);
  });
});
