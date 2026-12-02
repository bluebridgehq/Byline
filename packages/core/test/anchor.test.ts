import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeAnchor,
  encodeAnchor,
  merkleProof,
  merkleRoot,
  verifyMerkleProof,
} from "../src/anchor.ts";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
const leaves = (n: number) => Array.from({ length: n }, (_, i) => h(`event ${i}`));

describe("Merkle tree", () => {
  it("proves every leaf for trees of many sizes, including odd ones", () => {
    for (const n of [1, 2, 3, 4, 5, 7, 8, 13]) {
      const ls = leaves(n);
      const root = merkleRoot(ls);
      ls.forEach((leaf, i) => {
        expect(verifyMerkleProof(leaf, merkleProof(ls, i), root)).toBe(true);
      });
    }
  });

  it("rejects a wrong leaf, a wrong position or a wrong root", () => {
    const ls = leaves(5);
    const root = merkleRoot(ls);
    const proof = merkleProof(ls, 2);
    expect(verifyMerkleProof(h("forged"), proof, root)).toBe(false);
    expect(verifyMerkleProof(ls[3] as string, proof, root)).toBe(false);
    expect(verifyMerkleProof(ls[2] as string, proof, merkleRoot(leaves(6)))).toBe(false);
  });

  it("keeps leaves and inner nodes apart, so two leaves cannot pass as their parent", () => {
    const ls = leaves(2);
    expect(merkleRoot(ls)).not.toBe(merkleRoot([merkleRoot(ls)]));
    expect(merkleRoot([ls[0] as string])).not.toBe(ls[0]);
  });

  it("depends on order and refuses empty or malformed input", () => {
    const ls = leaves(3);
    expect(merkleRoot(ls)).not.toBe(merkleRoot([...ls].reverse()));
    expect(() => merkleRoot([])).toThrow();
    expect(() => merkleRoot(["xyz"])).toThrow();
    expect(() => merkleProof(ls, 3)).toThrow();
  });
});

describe("anchor payload", () => {
  const payload = { root: h("root"), fromSeq: 1, toSeq: 4_000_000_001, headHash: h("head") };

  it("round trips in 87 bytes that start with BYLINE1", () => {
    const bytes = encodeAnchor(payload);
    expect(bytes.length).toBe(87);
    expect(Buffer.from(bytes.subarray(0, 7)).toString("ascii")).toBe("BYLINE1");
    expect(decodeAnchor(bytes)).toEqual(payload);
  });

  it("ignores data that is not a Byline anchor", () => {
    const bytes = encodeAnchor(payload);
    expect(decodeAnchor(bytes.subarray(0, 86))).toBeNull();
    const other = Buffer.from(bytes);
    other.write("OTHER01", 0, "ascii");
    expect(decodeAnchor(other)).toBeNull();
  });
});
