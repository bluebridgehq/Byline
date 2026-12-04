import { AccountAddress } from "@concordium/web-sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  deserializeDepositRecord,
  deserializeDepositStatus,
  jsonSafe,
  serializeDepositKey,
  serializeInitParams,
  serializePrKeyParam,
  serializeVerdictParams,
  serializeVerdictSigningBytes,
  signDepositVerdict,
} from "../src/deposit.ts";

/** verdict_signing_bytes for a fixed forfeit verdict; the contract tests assert the same hex. */
const SHARED_VECTOR_HEX =
  "42594c494e452d564552444943542d5632643200000000000000000000000000000103030303030303030303030303030303030303030303030303030303030303030202020202020202020202020202020202020202020202020202020202020202050000006f2f722337";

const TEST_ACCOUNT = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";

describe("deposit contract binary codecs", () => {
  it("encodes InitParams as the Ed25519 public key and refund_after in ms", () => {
    const pk = new Uint8Array(32).fill(9);
    const out = serializeInitParams(pk, 60_000);
    expect(out.length).toBe(40);
    expect(out[0]).toBe(9);
    expect(out.readBigUInt64LE(32)).toBe(60_000n);
    expect(serializeInitParams(pk).readBigUInt64LE(32)).toBe(30n * 24n * 3600n * 1000n);
    expect(() => serializeInitParams(new Uint8Array(31))).toThrow(/32-byte/);
  });

  it("encodes a DepositKey as the pr_key then the depositor's 32 bytes", () => {
    const out = serializeDepositKey("a/b#1", TEST_ACCOUNT);
    expect(out.readUInt32LE(0)).toBe(5);
    expect(out.subarray(4, 9).toString("utf8")).toBe("a/b#1");
    expect(out.subarray(9)).toEqual(
      Buffer.from(AccountAddress.fromBase58(TEST_ACCOUNT).decodedAddress),
    );
  });

  it("encodes pr_key with u32 LE length prefix", () => {
    const out = serializePrKeyParam("a/b#1");
    expect(out.readUInt32LE(0)).toBe(5);
    expect(out.subarray(4).toString("utf8")).toBe("a/b#1");
  });

  it("builds deterministic BYLINE-VERDICT-V2 signing bytes and valid Ed25519 signatures", () => {
    const seedHex = "2a".repeat(32);
    const pk = ed25519.getPublicKey(Buffer.from(seedHex, "hex"));

    const releaseVerdict = {
      contract: { index: 12900, subindex: 0 },
      prKey: "bluebridgehq/byline-demo#10",
      depositor: TEST_ACCOUNT,
      action: { kind: "release" as const },
    };
    const msg = serializeVerdictSigningBytes(releaseVerdict);
    expect(msg.subarray(0, 17).toString("utf8")).toBe("BYLINE-VERDICT-V2");
    expect(msg.readBigUInt64LE(17)).toBe(12900n);
    expect(msg.readBigUInt64LE(25)).toBe(0n);
    expect(msg[33]).toBe(0); // Release tag

    const sig = signDepositVerdict(releaseVerdict, seedHex);
    expect(sig.length).toBe(64);
    expect(ed25519.verify(sig, msg, pk)).toBe(true);

    const paramBytes = serializeVerdictParams(releaseVerdict, sig);
    // 8 + 8 + (4 + 27) + 32 + 1 + 64 = 144
    expect(paramBytes.length).toBe(144);

    const forfeitVerdict = {
      contract: { index: 12900, subindex: 0 },
      prKey: "bluebridgehq/byline-demo#11",
      depositor: TEST_ACCOUNT,
      action: { kind: "forfeit" as const, recipient: TEST_ACCOUNT },
    };
    const forfeitMsg = serializeVerdictSigningBytes(forfeitVerdict);
    expect(forfeitMsg[33]).toBe(1); // Forfeit tag
    const forfeitSig = signDepositVerdict(forfeitVerdict, seedHex);
    expect(ed25519.verify(forfeitSig, forfeitMsg, pk)).toBe(true);
    const forfeitParamBytes = serializeVerdictParams(forfeitVerdict, forfeitSig);
    // 8 + 8 + (4 + 27) + 32 + (1 + 32) + 64 = 176
    expect(forfeitParamBytes.length).toBe(176);
  });

  it("signs the same bytes as the contract (vector shared with contracts/deposit/tests)", () => {
    const account = (fill: number) =>
      AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer));
    const msg = serializeVerdictSigningBytes({
      contract: { index: 12900, subindex: 0 },
      prKey: "o/r#7",
      depositor: account(2),
      action: { kind: "forfeit", recipient: account(3) },
    });
    expect(msg.toString("hex")).toBe(SHARED_VECTOR_HEX);
  });

  it("decodes DepositStatus enum tags", () => {
    expect(deserializeDepositStatus(Uint8Array.of(0))).toBe("none");
    expect(deserializeDepositStatus(Uint8Array.of(1))).toBe("held");
    expect(deserializeDepositStatus(Uint8Array.of(2))).toBe("released");
    expect(deserializeDepositStatus(Uint8Array.of(3))).toBe("forfeited");
    expect(() => deserializeDepositStatus(Uint8Array.of(9))).toThrow(/Unknown/);
  });

  it("decodes view_deposit so the app can see who paid and how much", () => {
    expect(deserializeDepositRecord(Uint8Array.from([0]))).toEqual({
      status: "none",
      depositor: null,
      amountMicroCcd: 0n,
    });
    const amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(10_000_000n);
    const bytes = Buffer.concat([
      Buffer.from([1]),
      Buffer.from(AccountAddress.fromBase58(TEST_ACCOUNT).decodedAddress),
      amount,
      Buffer.from([1]),
      Buffer.alloc(8), // deposited_at
    ]);
    expect(deserializeDepositRecord(bytes)).toEqual({
      status: "held",
      depositor: TEST_ACCOUNT,
      amountMicroCcd: 10_000_000n,
    });
    expect(() => deserializeDepositRecord(Uint8Array.from([1, 2]))).toThrow(/Malformed/);
  });

  it("stringifies SDK objects that hold bigints", () => {
    expect(jsonSafe({ address: { index: 13180n, subindex: 0n } })).toBe(
      '{"address":{"index":"13180","subindex":"0"}}',
    );
  });
});
