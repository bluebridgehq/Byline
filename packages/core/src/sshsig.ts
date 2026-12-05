import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

// Verifies an OpenSSH SSHSIG signature (what `git commit -S` produces with gpg.format=ssh).
// Format: https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig
// Ed25519 signs a wrapper around the message hash, not the raw message.

export type SshSigResult = {
  ok: boolean;
  /** Raw 32 byte Ed25519 public key, hex. This is what we look up in CIS-8. */
  pubKeyHex: string;
  /** "ssh-ed25519 AAAA..." form. */
  openssh: string;
  /** "SHA256:..." fingerprint, same as `ssh-keygen -lf`. */
  fingerprint: string;
};

export class SshSigError extends Error {}

function reader(buf: Buffer) {
  let o = 0;
  const need = (n: number) => {
    if (o + n > buf.length) throw new SshSigError("truncated signature");
  };
  const u32 = () => {
    need(4);
    const v = buf.readUInt32BE(o);
    o += 4;
    return v;
  };
  const str = () => {
    const n = u32();
    need(n);
    const s = buf.subarray(o, o + n);
    o += n;
    return s;
  };
  const raw = (n: number) => {
    need(n);
    const s = buf.subarray(o, o + n);
    o += n;
    return s;
  };
  return { u32, str, raw };
}

const sshString = (b: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};

export function verifySshSig(armored: string, message: string, expectedNs = "git"): SshSigResult {
  const b64 = armored.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, "").replace(/\s+/g, "");
  const r = reader(Buffer.from(b64, "base64"));

  if (r.raw(6).toString() !== "SSHSIG") throw new SshSigError("bad magic");
  if (r.u32() !== 1) throw new SshSigError("unsupported version");
  const pubBlob = r.str();
  const ns = r.str().toString();
  const reserved = r.str();
  const hashAlg = r.str().toString();
  const sigBlob = r.str();

  if (ns !== expectedNs) throw new SshSigError(`unexpected namespace "${ns}"`);
  if (hashAlg !== "sha512" && hashAlg !== "sha256") {
    throw new SshSigError(`unsupported hash "${hashAlg}"`);
  }

  const pk = reader(pubBlob);
  if (pk.str().toString() !== "ssh-ed25519") throw new SshSigError("key is not ssh-ed25519");
  const pub32 = pk.str();
  if (pub32.length !== 32) throw new SshSigError("bad ed25519 key length");

  const sg = reader(sigBlob);
  if (sg.str().toString() !== "ssh-ed25519") throw new SshSigError("signature is not ssh-ed25519");
  const sig64 = sg.str();

  const digest = createHash(hashAlg).update(message).digest();
  const signed = Buffer.concat([
    Buffer.from("SSHSIG"),
    sshString(Buffer.from(ns)),
    sshString(reserved),
    sshString(Buffer.from(hashAlg)),
    sshString(digest),
  ]);
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: pub32.toString("base64url") },
    format: "jwk",
  });

  return {
    ok: verify(null, signed, key, sig64),
    pubKeyHex: pub32.toString("hex"),
    openssh: `ssh-ed25519 ${pubBlob.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(pubBlob).digest("base64").replace(/=+$/, "")}`,
  };
}

/**
 * Signs a message as `ssh-keygen -Y sign` does with an Ed25519 key, so a commit made through the
 * GitHub API carries the same signature `git commit -S` would. Ed25519 is deterministic, so the
 * output matches ssh-keygen byte for byte.
 */
export function signSshSig(
  message: string,
  seed: Uint8Array,
  publicKey: Uint8Array,
  ns = "git",
  hashAlg: "sha512" | "sha256" = "sha512",
): string {
  const pubBlob = Buffer.concat([
    sshString(Buffer.from("ssh-ed25519")),
    sshString(Buffer.from(publicKey)),
  ]);
  const digest = createHash(hashAlg).update(message).digest();
  const signed = Buffer.concat([
    Buffer.from("SSHSIG"),
    sshString(Buffer.from(ns)),
    sshString(Buffer.alloc(0)),
    sshString(Buffer.from(hashAlg)),
    sshString(digest),
  ]);
  const key = createPrivateKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      d: Buffer.from(seed).toString("base64url"),
      x: Buffer.from(publicKey).toString("base64url"),
    },
    format: "jwk",
  });
  const sig = sign(null, signed, key);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  const blob = Buffer.concat([
    Buffer.from("SSHSIG"),
    version,
    sshString(pubBlob),
    sshString(Buffer.from(ns)),
    sshString(Buffer.alloc(0)),
    sshString(Buffer.from(hashAlg)),
    sshString(Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(sig)])),
  ]);
  const lines = blob.toString("base64").match(/.{1,70}/g) ?? [];
  return ["-----BEGIN SSH SIGNATURE-----", ...lines, "-----END SSH SIGNATURE-----"].join("\n");
}
