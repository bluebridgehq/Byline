// OpenSSH Ed25519 keys without Node APIs, so the verify page can make and read the agent's key in
// the browser. Format: PROTOCOL.key in OpenSSH (unencrypted "openssh-key-v1").

const MAGIC = "openssh-key-v1\0";
const TYPE = "ssh-ed25519";
const enc = new TextEncoder();
const dec = new TextDecoder();

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const sshString = (b: Uint8Array) => concat([u32(b.length), b]);
const text = (s: string) => sshString(enc.encode(s));

function toBase64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const raw = atob(s);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export const toHex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const publicBlob = (pub: Uint8Array) => concat([text(TYPE), sshString(pub)]);

/** The one line public key, as in a .pub file. */
export function publicKeyLine(pub: Uint8Array, comment: string): string {
  return `${TYPE} ${toBase64(publicBlob(pub))} ${comment}`;
}

/** The private key file, readable by ssh-keygen and git. `check` is the format's random check value. */
export function privateKeyPem(
  seed: Uint8Array,
  pub: Uint8Array,
  comment: string,
  check: number,
): string {
  const body = [u32(check), u32(check), text(TYPE), sshString(pub)];
  body.push(sshString(concat([seed, pub])), text(comment));
  let priv = concat(body);
  const pad = (8 - (priv.length % 8)) % 8;
  priv = concat([priv, Uint8Array.from({ length: pad }, (_, i) => i + 1)]);
  const blob = concat([
    enc.encode(MAGIC),
    text("none"),
    text("none"),
    text(""),
    u32(1),
    sshString(publicBlob(pub)),
    sshString(priv),
  ]);
  const lines = toBase64(blob).match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** Reads an unencrypted Ed25519 private key file back into its seed and public key. */
export function parsePrivateKeyPem(pem: string): { seed: Uint8Array; pub: Uint8Array } {
  const b64 = pem.replace(/-----(BEGIN|END) OPENSSH PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const outer = reader(fromBase64(b64));
  if (dec.decode(outer.take(MAGIC.length)) !== MAGIC) throw new Error("not an OpenSSH private key");
  if (dec.decode(outer.str()) !== "none")
    throw new Error("the key has a passphrase; use one without");
  outer.str();
  outer.str();
  if (outer.num() !== 1) throw new Error("the file holds more than one key");
  outer.str();
  const priv = reader(outer.str());
  const check = priv.num();
  if (priv.num() !== check) throw new Error("the key file is damaged");
  if (dec.decode(priv.str()) !== TYPE) throw new Error("not an Ed25519 key");
  const pub = priv.str().slice();
  const both = priv.str();
  if (both.length !== 64) throw new Error("not an Ed25519 key");
  return { seed: both.slice(0, 32), pub };
}

function reader(bytes: Uint8Array) {
  let at = 0;
  const take = (n: number) => {
    if (at + n > bytes.length) throw new Error("the key file is cut short");
    const out = bytes.subarray(at, at + n);
    at += n;
    return out;
  };
  const num = () => {
    const b = take(4);
    return (((b[0] ?? 0) << 24) | ((b[1] ?? 0) << 16) | ((b[2] ?? 0) << 8) | (b[3] ?? 0)) >>> 0;
  };
  return { take, num, str: () => take(num()) };
}
