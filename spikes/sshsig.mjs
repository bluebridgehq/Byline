import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

function reader(buf) {
  let o = 0;
  const u32 = () => { const v = buf.readUInt32BE(o); o += 4; return v; };
  const str = () => { const n = u32(); const s = buf.subarray(o, o + n); o += n; return s; };
  return { u32, str, raw: (n) => { const s = buf.subarray(o, o + n); o += n; return s; } };
}
const sshString = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };

export function verifySshSig(armored, message, expectedNs = "git") {
  const b64 = armored.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, "").replace(/\s+/g, "");
  const r = reader(Buffer.from(b64, "base64"));
  if (r.raw(6).toString() !== "SSHSIG") throw new Error("bad magic");
  if (r.u32() !== 1) throw new Error("bad version");
  const pubBlob = r.str(), ns = r.str(), reserved = r.str(), hashAlg = r.str().toString(), sigBlob = r.str();
  const pk = reader(pubBlob);
  if (pk.str().toString() !== "ssh-ed25519") throw new Error("not ed25519");
  const pub32 = pk.str();
  const sg = reader(sigBlob);
  if (sg.str().toString() !== "ssh-ed25519") throw new Error("sig not ed25519");
  const sig64 = sg.str();
  if (ns.toString() !== expectedNs) throw new Error("namespace " + ns);
  const digest = createHash(hashAlg).update(message).digest(); // sha512 or sha256
  const signed = Buffer.concat([Buffer.from("SSHSIG"), sshString(Buffer.from(ns)), sshString(reserved),
    sshString(Buffer.from(hashAlg)), sshString(digest)]);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub32.toString("base64url") }, format: "jwk" });
  const ok = verify(null, signed, key, sig64);
  const openssh = "ssh-ed25519 " + pubBlob.toString("base64");
  const fingerprint = "SHA256:" + createHash("sha256").update(pubBlob).digest("base64").replace(/=+$/, "");
  return { ok, pub32: pub32.toString("hex"), openssh, fingerprint };
}

const v = JSON.parse(readFileSync(process.argv[2], "utf8"));
console.log(verifySshSig(v.signature, v.payload));
console.log("tampered:", verifySshSig(v.signature, v.payload + "x").ok);
