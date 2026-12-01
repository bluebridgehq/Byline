import { createHash } from "node:crypto";

// Anchoring the verdict log on Concordium. Each batch of log events becomes a Merkle tree over
// the events' hashes, and one RegisterData transaction carries the root, the batch's seq range
// and the log head. Anyone holding an event and its proof can check it against the chain.

export const ANCHOR_PREFIX = "BYLINE1";

/** What one RegisterData transaction says about the log. */
export type AnchorPayload = {
  /** Merkle root over the hashes of events fromSeq..toSeq, hex. */
  root: string;
  fromSeq: number;
  toSeq: number;
  /** Hash of event toSeq, which commits to the whole log before it, hex. */
  headHash: string;
};

/** One step from a leaf up to the root: the sibling hash and which side it sits on. */
export type ProofStep = { side: "left" | "right"; hash: string };

const sha256 = (...parts: Uint8Array[]): Buffer =>
  createHash("sha256").update(Buffer.concat(parts)).digest();

// RFC 6962 style domain separation, so a leaf can never pass for an inner node.
const leafNode = (leafHex: string) => sha256(Buffer.from([0]), hex32(leafHex));
const innerNode = (l: Buffer, r: Buffer) => sha256(Buffer.from([1]), l, r);

function hex32(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`not a 32 byte hex hash: ${hex}`);
  return Buffer.from(hex, "hex");
}

/** Every level of the tree, leaves first. An odd node at the end of a level moves up as is. */
function levels(leaves: string[]): Buffer[][] {
  if (leaves.length === 0) throw new Error("cannot build a Merkle tree with no leaves");
  const out = [leaves.map(leafNode)];
  for (let level = out[0] as Buffer[]; level.length > 1; ) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i] as Buffer;
      const r = level[i + 1];
      next.push(r ? innerNode(l, r) : l);
    }
    out.push(next);
    level = next;
  }
  return out;
}

export function merkleRoot(leaves: string[]): string {
  const all = levels(leaves);
  return (all[all.length - 1] as Buffer[])[0]?.toString("hex") ?? "";
}

export function merkleProof(leaves: string[], index: number): ProofStep[] {
  if (index < 0 || index >= leaves.length) throw new Error(`no leaf at index ${index}`);
  const proof: ProofStep[] = [];
  let i = index;
  for (const level of levels(leaves).slice(0, -1)) {
    const sibling = i % 2 === 0 ? level[i + 1] : level[i - 1];
    if (sibling) {
      proof.push({ side: i % 2 === 0 ? "right" : "left", hash: sibling.toString("hex") });
    }
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(leaf: string, proof: ProofStep[], root: string): boolean {
  let node = leafNode(leaf);
  for (const step of proof) {
    const sibling = hex32(step.hash);
    node = step.side === "left" ? innerNode(sibling, node) : innerNode(node, sibling);
  }
  return node.toString("hex") === root;
}

const PAYLOAD_LENGTH = ANCHOR_PREFIX.length + 32 + 8 + 8 + 32;

/** 87 bytes: "BYLINE1", root, fromSeq and toSeq as big endian u64, head hash. */
export function encodeAnchor(p: AnchorPayload): Uint8Array {
  const buf = Buffer.alloc(PAYLOAD_LENGTH);
  let at = buf.write(ANCHOR_PREFIX, 0, "ascii");
  at += hex32(p.root).copy(buf, at);
  buf.writeBigUInt64BE(BigInt(p.fromSeq), at);
  buf.writeBigUInt64BE(BigInt(p.toSeq), at + 8);
  hex32(p.headHash).copy(buf, at + 16);
  return new Uint8Array(buf);
}

/** Reads a payload back, or null if the bytes are not a Byline anchor. */
export function decodeAnchor(bytes: Uint8Array): AnchorPayload | null {
  const buf = Buffer.from(bytes);
  if (buf.length !== PAYLOAD_LENGTH) return null;
  if (buf.subarray(0, ANCHOR_PREFIX.length).toString("ascii") !== ANCHOR_PREFIX) return null;
  let at = ANCHOR_PREFIX.length;
  const root = buf.subarray(at, at + 32).toString("hex");
  at += 32;
  return {
    root,
    fromSeq: Number(buf.readBigUInt64BE(at)),
    toSeq: Number(buf.readBigUInt64BE(at + 8)),
    headHash: buf.subarray(at + 16, at + 48).toString("hex"),
  };
}
