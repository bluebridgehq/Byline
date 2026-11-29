import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  deserializeDepositStatus,
  serializeInitParams,
  serializePrKeyParam,
  serializeVerdictParams,
  serializeVerdictSigningBytes,
  signDepositVerdict,
} from "../src/deposit.ts";

const TEST_ACCOUNT = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";

describe("deposit contract binary codecs", () => {
  it("encodes InitParams as raw 32-byte Ed25519 public key", () => {
    const pk = new Uint8Array(32).fill(9);
    const out = serializeInitParams(pk);
    expect(out.length).toBe(32);
    expect(out[0]).toBe(9);
    expect(() => serializeInitParams(new Uint8Array(31))).toThrow(/32-byte/);
  });

  it("encodes pr_key with u32 LE length prefix", () => {
    const out = serializePrKeyParam("a/b#1");
    expect(out.readUInt32LE(0)).toBe(5);
    expect(out.subarray(4).toString("utf8")).toBe("a/b#1");
  });

  it("builds deterministic BYLINE-VERDICT-V1 signing bytes and valid Ed25519 signatures", () => {
    const seedHex = "2a".repeat(32);
    const pk = ed25519.getPublicKey(Buffer.from(seedHex, "hex"));

    const releaseVerdict = {
      contract: { index: 12900, subindex: 0 },
      prKey: "bluebridgehq/byline-demo#10",
      action: { kind: "release" as const },
    };
    const msg = serializeVerdictSigningBytes(releaseVerdict);
    expect(msg.subarray(0, 17).toString("utf8")).toBe("BYLINE-VERDICT-V1");
    expect(msg.readBigUInt64LE(17)).toBe(12900n);
    expect(msg.readBigUInt64LE(25)).toBe(0n);
    expect(msg[33]).toBe(0); // Release tag

    const sig = signDepositVerdict(releaseVerdict, seedHex);
    expect(sig.length).toBe(64);
    expect(ed25519.verify(sig, msg, pk)).toBe(true);

    const paramBytes = serializeVerdictParams(releaseVerdict, sig);
    // 8 + 8 + (4 + 27) + 1 + 64 = 112
    expect(paramBytes.length).toBe(112);

    const forfeitVerdict = {
      contract: { index: 12900, subindex: 0 },
      prKey: "bluebridgehq/byline-demo#11",
      action: { kind: "forfeit" as const, recipient: TEST_ACCOUNT },
    };
    const forfeitMsg = serializeVerdictSigningBytes(forfeitVerdict);
    expect(forfeitMsg[33]).toBe(1); // Forfeit tag
    const forfeitSig = signDepositVerdict(forfeitVerdict, seedHex);
    expect(ed25519.verify(forfeitSig, forfeitMsg, pk)).toBe(true);
    const forfeitParamBytes = serializeVerdictParams(forfeitVerdict, forfeitSig);
    // 8 + 8 + (4 + 27) + (1 + 32) + 64 = 144
    expect(forfeitParamBytes.length).toBe(144);
  });

  it("decodes DepositStatus enum tags", () => {
    expect(deserializeDepositStatus(Uint8Array.of(0))).toBe("none");
    expect(deserializeDepositStatus(Uint8Array.of(1))).toBe("held");
    expect(deserializeDepositStatus(Uint8Array.of(2))).toBe("released");
    expect(deserializeDepositStatus(Uint8Array.of(3))).toBe("forfeited");
    expect(() => deserializeDepositStatus(Uint8Array.of(9))).toThrow(/Unknown/);
  });
});
