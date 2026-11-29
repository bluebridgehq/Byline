import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";

export type ParsedEd25519Key = {
  /** 32-byte raw Ed25519 private seed. */
  seed: Uint8Array;
  /** 32-byte raw Ed25519 public key. */
  publicKey: Uint8Array;
  /** Lowercase 64-char hex representation of publicKey. */
  publicKeyHex: string;
  /** OpenSSH authorized_keys line ("ssh-ed25519 AAAA..."). */
  openssh: string;
  /** SHA256:... fingerprint matching ssh-keygen -lf. */
  fingerprint: string;
};

function makeReader(buf: Buffer) {
  let o = 0;
  const u32 = () => {
    if (o + 4 > buf.length) throw new Error("Unexpected end of OpenSSH key buffer");
    const v = buf.readUInt32BE(o);
    o += 4;
    return v;
  };
  const str = () => {
    const len = u32();
    if (o + len > buf.length) throw new Error("OpenSSH string length exceeds buffer");
    const slice = buf.subarray(o, o + len);
    o += len;
    return slice;
  };
  const raw = (n: number) => {
    if (o + n > buf.length) throw new Error("OpenSSH raw read exceeds buffer");
    const slice = buf.subarray(o, o + n);
    o += n;
    return slice;
  };
  return { u32, str, raw };
}

/**
 * Extract the 32-byte Ed25519 seed and 32-byte public key from an unencrypted OpenSSH private key.
 * CIS-8 requires a raw Ed25519 signature over canonical bytes (not ssh-keygen -Y sign SSHSIG).
 */
export function parseOpenSshEd25519PrivateKey(pem: string): ParsedEd25519Key {
  if (
    !pem.includes("-----BEGIN OPENSSH PRIVATE KEY-----") ||
    !pem.includes("-----END OPENSSH PRIVATE KEY-----")
  ) {
    throw new Error("Expected an OpenSSH private key (BEGIN OPENSSH PRIVATE KEY)");
  }
  const b64 = pem
    .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/g, "")
    .replace(/-----END OPENSSH PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const r = makeReader(Buffer.from(b64, "base64"));
  const magic = r.raw(15).toString("utf8");
  if (magic !== "openssh-key-v1\0") {
    throw new Error(`Unexpected OpenSSH key magic: ${JSON.stringify(magic)}`);
  }
  const cipher = r.str().toString("utf8");
  const kdf = r.str().toString("utf8");
  r.str(); // kdfoptions
  if (cipher !== "none" || kdf !== "none") {
    throw new Error(`Encrypted SSH keys are not supported (cipher=${cipher}, kdf=${kdf})`);
  }
  const numKeys = r.u32();
  if (numKeys !== 1) throw new Error(`Expected 1 key in OpenSSH file, got ${numKeys}`);
  const pubBlob = r.str();
  const priv = makeReader(r.str());
  const check1 = priv.u32();
  const check2 = priv.u32();
  if (check1 !== check2) throw new Error("OpenSSH private key checkint mismatch");
  const keyType = priv.str().toString("utf8");
  if (keyType !== "ssh-ed25519") throw new Error(`Expected ssh-ed25519, got ${keyType}`);
  const pk = priv.str();
  const sk = priv.str();
  if (pk.length !== 32 || sk.length !== 64) {
    throw new Error(`Invalid Ed25519 key lengths: pk=${pk.length}, sk=${sk.length}`);
  }
  const seed = new Uint8Array(sk.subarray(0, 32));
  const derivedPk = ed25519.getPublicKey(seed);
  if (Buffer.compare(Buffer.from(derivedPk), pk) !== 0) {
    throw new Error("Derived Ed25519 public key does not match public key in file");
  }
  const openssh = `ssh-ed25519 ${pubBlob.toString("base64")}`;
  const fingerprint = `SHA256:${createHash("sha256").update(pubBlob).digest("base64").replace(/=+$/, "")}`;
  return {
    seed,
    publicKey: new Uint8Array(pk),
    publicKeyHex: Buffer.from(pk).toString("hex"),
    openssh,
    fingerprint,
  };
}

/** Parse a single-line OpenSSH Ed25519 public key (.pub file) into its 32-byte hex public key. */
export function parseOpenSshEd25519PublicKey(pubLine: string): {
  publicKeyHex: string;
  fingerprint: string;
} {
  const parts = pubLine.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh-ed25519") {
    throw new Error("Expected an ssh-ed25519 public key line");
  }
  const blob = Buffer.from(parts[1] as string, "base64");
  const r = makeReader(blob);
  const type = r.str().toString("utf8");
  if (type !== "ssh-ed25519") throw new Error(`Unexpected key type inside blob: ${type}`);
  const pk = r.str();
  if (pk.length !== 32) throw new Error(`Expected 32-byte Ed25519 public key, got ${pk.length}`);
  const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  return { publicKeyHex: pk.toString("hex"), fingerprint };
}

/** Raw Ed25519 signature over canonical bytes (CIS-8 proof scheme solana-ed25519). */
export function signRawEd25519(message: Uint8Array, seed: Uint8Array): string {
  const sig = ed25519.sign(message, seed);
  return Buffer.from(sig).toString("hex");
}
