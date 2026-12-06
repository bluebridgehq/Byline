import { AccountAddress } from "@concordium/web-sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  deserializeDepositRecord,
  deserializeDepositStatus,
  deserializeLegacyDepositRecord,
  isLegacyDepositContract,
  jsonSafe,
  serializeDepositKey,
  serializeDepositParams,
  serializeInitParams,
  serializeLegacyDepositKey,
  serializeVerdictParams,
  serializeVerdictSigningBytes,
  signDepositVerdict,
} from "../src/deposit.ts";

/** verdict_signing_bytes for a fixed forfeit verdict; the contract tests assert the same hex. */
const SHARED_VECTOR_HEX = [
  "42594c494e452d564552444943542d5634", // "BYLINE-VERDICT-V4"
  "6432000000000000", // index 12900
  "0000000000000000", // subindex 0
  "01", // Forfeit
  "6e06000000000000", // agent token 1646
  "02000000", // round 2
  "05000000", // pr_key length
  "6f2f722337", // "o/r#7"
].join("");

/** Some(DepositRecord) as the contract returns it; the contract tests assert the same hex. */
const RECORD_VECTOR_HEX = [
  "01",
  "02".repeat(32), // depositor
  "8096980000000000", // 10 CCD
  "04", // Waived
  "0000000000000000", // deposited_at
  "01",
  "03".repeat(32), // forfeit_to
  "03000000", // round 3
].join("");

/** DepositKey { pr_key: "o/r#7", agent_token: 1646 }; the contract tests assert the same hex. */
const KEY_VECTOR_HEX = "050000006f2f7223376e06000000000000";

/** A record from an earlier contract (v3): agent token and forfeit_to, no round. */
const LEGACY_RECORD_HEX = [
  "01",
  "02".repeat(32),
  "8096980000000000",
  "01", // Held
  "0000000000000000",
  "6e06000000000000", // agent token 1646
  "01",
  "03".repeat(32),
].join("");

const account = (fill: number) =>
  AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer));

const TEST_ACCOUNT = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";

describe("deposit contract binary codecs", () => {
  it("encodes InitParams as the registry, the Ed25519 public key and refund_after in ms", () => {
    const pk = new Uint8Array(32).fill(9);
    const out = serializeInitParams(pk, 60_000, { index: 7, subindex: 1 });
    expect(out.length).toBe(56);
    expect(out.readBigUInt64LE(0)).toBe(7n);
    expect(out.readBigUInt64LE(8)).toBe(1n);
    expect(out[16]).toBe(9);
    expect(out.readBigUInt64LE(48)).toBe(60_000n);
    const defaults = serializeInitParams(pk);
    expect(defaults.readBigUInt64LE(0)).toBe(12802n);
    expect(defaults.readBigUInt64LE(48)).toBe(30n * 24n * 3600n * 1000n);
    expect(() => serializeInitParams(new Uint8Array(31))).toThrow(/32-byte/);
  });

  it("encodes DepositParams as pr_key, agent token (u64 LE) and an optional forfeit_to", () => {
    const withTo = serializeDepositParams({
      prKey: "a/b#1",
      agentToken: "1646",
      forfeitTo: account(3),
    });
    expect(withTo.readUInt32LE(0)).toBe(5);
    expect(withTo.subarray(4, 9).toString("utf8")).toBe("a/b#1");
    expect(withTo.readBigUInt64LE(9)).toBe(1646n);
    expect(withTo[17]).toBe(1);
    expect(withTo.subarray(18)).toEqual(Buffer.alloc(32, 3));
    const without = serializeDepositParams({ prKey: "a/b#1", agentToken: "0", forfeitTo: null });
    expect(without.length).toBe(18);
    expect(without[17]).toBe(0);
    expect(() =>
      serializeDepositParams({ prKey: "a/b#1", agentToken: "x1", forfeitTo: null }),
    ).toThrow(/agent token/);
  });

  it("encodes a DepositKey as the pr_key then the agent token", () => {
    expect(serializeDepositKey("o/r#7", "1646").toString("hex")).toBe(KEY_VECTOR_HEX);
    // Earlier contracts keyed by the depositor's 32 bytes instead.
    const legacy = serializeLegacyDepositKey("a/b#1", TEST_ACCOUNT);
    expect(legacy.subarray(9)).toEqual(
      Buffer.from(AccountAddress.fromBase58(TEST_ACCOUNT).decodedAddress),
    );
  });

  it("knows which contracts use the earlier layout", () => {
    expect(isLegacyDepositContract({ index: 13264, subindex: 0 })).toBe(true);
    expect(isLegacyDepositContract({ index: 13255, subindex: 0 })).toBe(true);
    expect(isLegacyDepositContract({ index: 13300, subindex: 0 })).toBe(false);
  });

  it("builds deterministic BYLINE-VERDICT-V4 signing bytes and valid Ed25519 signatures", () => {
    const seedHex = "2a".repeat(32);
    const pk = ed25519.getPublicKey(Buffer.from(seedHex, "hex"));

    const releaseVerdict = {
      contract: { index: 12900, subindex: 0 },
      prKey: "bluebridgehq/byline-demo#10",
      agentToken: "1646",
      round: 1,
      action: { kind: "release" as const },
    };
    const msg = serializeVerdictSigningBytes(releaseVerdict);
    expect(msg.subarray(0, 17).toString("utf8")).toBe("BYLINE-VERDICT-V4");
    expect(msg.readBigUInt64LE(17)).toBe(12900n);
    expect(msg.readBigUInt64LE(25)).toBe(0n);
    expect(msg[33]).toBe(0); // Release tag
    expect(msg.readBigUInt64LE(34)).toBe(1646n);
    expect(msg.readUInt32LE(42)).toBe(1);

    const sig = signDepositVerdict(releaseVerdict, seedHex);
    expect(sig.length).toBe(64);
    expect(ed25519.verify(sig, msg, pk)).toBe(true);

    const paramBytes = serializeVerdictParams(releaseVerdict, sig);
    // 8 + 8 + (4 + 27) + 8 + 4 + 1 + 64 = 124
    expect(paramBytes.length).toBe(124);
    expect(paramBytes.readBigUInt64LE(47)).toBe(1646n);
    expect(paramBytes.readUInt32LE(55)).toBe(1);
    expect(paramBytes[59]).toBe(0);

    const forfeitVerdict = { ...releaseVerdict, round: 2, action: { kind: "forfeit" as const } };
    const forfeitMsg = serializeVerdictSigningBytes(forfeitVerdict);
    expect(forfeitMsg[33]).toBe(1); // Forfeit tag
    const forfeitSig = signDepositVerdict(forfeitVerdict, seedHex);
    expect(ed25519.verify(forfeitSig, forfeitMsg, pk)).toBe(true);
    // A forfeit carries no recipient: the same size as a release.
    expect(serializeVerdictParams(forfeitVerdict, forfeitSig).length).toBe(124);
    // A signature for one round does not cover another.
    expect(
      ed25519.verify(sig, serializeVerdictSigningBytes({ ...releaseVerdict, round: 2 }), pk),
    ).toBe(false);
    expect(() => serializeVerdictSigningBytes({ ...releaseVerdict, round: 0 })).toThrow(/round/);
  });

  it("signs the same bytes as the contract (vector shared with contracts/deposit/tests)", () => {
    const msg = serializeVerdictSigningBytes({
      contract: { index: 12900, subindex: 0 },
      prKey: "o/r#7",
      agentToken: "1646",
      round: 2,
      action: { kind: "forfeit" },
    });
    expect(msg.toString("hex")).toBe(SHARED_VECTOR_HEX);
  });

  it("decodes DepositStatus enum tags", () => {
    expect(deserializeDepositStatus(Uint8Array.of(0))).toBe("none");
    expect(deserializeDepositStatus(Uint8Array.of(1))).toBe("held");
    expect(deserializeDepositStatus(Uint8Array.of(2))).toBe("released");
    expect(deserializeDepositStatus(Uint8Array.of(3))).toBe("forfeited");
    expect(deserializeDepositStatus(Uint8Array.of(4))).toBe("waived");
    expect(deserializeDepositStatus(Uint8Array.of(5))).toBe("reclaimed");
    expect(() => deserializeDepositStatus(Uint8Array.of(9))).toThrow(/Unknown/);
  });

  it("decodes view_deposit so the app can see who paid, how much and which round", () => {
    expect(deserializeDepositRecord(Uint8Array.from([0]), "1646")).toEqual({
      status: "none",
      depositor: null,
      amountMicroCcd: 0n,
      agentToken: null,
      forfeitTo: null,
      round: 0,
    });
    const record = Buffer.from(RECORD_VECTOR_HEX, "hex");
    expect(deserializeDepositRecord(record, "1646")).toEqual({
      status: "waived",
      depositor: account(2),
      amountMicroCcd: 10_000_000n,
      agentToken: "1646",
      forfeitTo: account(3),
      round: 3,
    });
    // forfeit_to = None
    const none = Buffer.concat([record.subarray(0, 50), Buffer.from([0]), record.subarray(83)]);
    expect(deserializeDepositRecord(none, "1646")).toMatchObject({ forfeitTo: null, round: 3 });
    expect(() => deserializeDepositRecord(Uint8Array.from([1, 2]), "1")).toThrow(/Malformed/);
    expect(() => deserializeDepositRecord(record.subarray(0, 80), "1")).toThrow(/Malformed/);
    // A record in the earlier layout is never read as this one.
    expect(() => deserializeDepositRecord(Buffer.from(LEGACY_RECORD_HEX, "hex"), "1")).toThrow(
      /Malformed/,
    );
  });

  it("still decodes records of earlier contracts for the proof page", () => {
    expect(deserializeLegacyDepositRecord(Buffer.from(LEGACY_RECORD_HEX, "hex"))).toEqual({
      status: "held",
      depositor: account(2),
      amountMicroCcd: 10_000_000n,
      agentToken: "1646",
      forfeitTo: account(3),
      round: 1,
    });
    const v2 = Buffer.from(LEGACY_RECORD_HEX, "hex").subarray(0, 50);
    expect(deserializeLegacyDepositRecord(v2)).toMatchObject({ agentToken: null, forfeitTo: null });
  });

  it("stringifies SDK objects that hold bigints", () => {
    expect(jsonSafe({ address: { index: 13180n, subindex: 0n } })).toBe(
      '{"address":{"index":"13180","subindex":"0"}}',
    );
  });
});
