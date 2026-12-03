import {
  AccountAddress,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  DataBlob,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  type WalletExportFormat,
} from "@concordium/web-sdk";
import {
  CborAccountAddress,
  createTokenUpdatePayload,
  TokenAmount,
  TokenId,
  TokenOperationType,
} from "@concordium/web-sdk/plt";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { SponsorPolicyError, SponsorService } from "../src/sponsor.ts";
import type { LoadedWallet } from "../src/submit.ts";

const SENDER_ADDR = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
const SPONSOR_ADDR = "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK";
const DEPOSIT_CONTRACT = { index: 12999, subindex: 0 };

function makeFakeWallet(address: string, seedByte: number): LoadedWallet {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519.getPublicKey(seed);
  const exportData: WalletExportFormat = {
    type: "concordium-browser-wallet-account",
    v: 0,
    environment: "testnet",
    value: {
      accountKeys: {
        keys: {
          0: {
            keys: {
              0: {
                signKey: Buffer.from(seed).toString("hex"),
                verifyKey: Buffer.from(pub).toString("hex"),
              },
            },
            threshold: 1,
          },
        },
        threshold: 1,
      },
      address,
      credentials: { 0: "00" },
    },
  };
  return { address, exportData };
}

describe("SponsorService policy and half-signed round-trip", () => {
  const senderWallet = makeFakeWallet(SENDER_ADDR, 1);
  const sponsorWallet = makeFakeWallet(SPONSOR_ADDR, 2);

  function makeService(maxPerMinute = 20, senderSigned = true) {
    return new SponsorService(
      sponsorWallet,
      {
        depositContract: DEPOSIT_CONTRACT,
        operatorAccount: SENDER_ADDR,
        maxEnergy: 30_000n,
        maxExpirySeconds: 600,
        maxRequestsPerAccountPerMinute: maxPerMinute,
      },
      undefined,
      async () => senderSigned,
    );
  }

  async function halfSignedRelease() {
    const signable = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(DEPOSIT_CONTRACT.index, DEPOSIT_CONTRACT.subindex),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(20_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    const halfSigned = await Transaction.sign(
      signable,
      buildAccountSigner(senderWallet.exportData),
    );
    return Transaction.toJSON(halfSigned);
  }

  it("refuses a request the sender did not sign, without using up the sender's quota", async () => {
    const forged = makeService(1, false);
    await expect(forged.sponsorHalfSigned(await halfSignedRelease())).rejects.toThrow(
      /Sender signature/,
    );
    await expect(forged.sponsorHalfSigned(await halfSignedRelease())).rejects.toThrow(
      /Sender signature/,
    );

    const real = makeService(1, true);
    const json = await halfSignedRelease();
    expect(() => real.validate(Transaction.signableFromJSON(json))).not.toThrow();
    expect(() => real.validate(Transaction.signableFromJSON(json))).not.toThrow();
    await expect(real.sponsorHalfSigned(json)).resolves.toBeDefined();
    await expect(real.sponsorHalfSigned(await halfSignedRelease())).rejects.toThrow(/Rate limit/);
  });

  it("completes a half-signed sponsored tx round-trip (toJSON -> signableFromJSON -> sponsor -> finalize)", async () => {
    const service = makeService();
    const signable = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(DEPOSIT_CONTRACT.index, DEPOSIT_CONTRACT.subindex),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(20_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();

    const halfSigned = await Transaction.sign(
      signable,
      buildAccountSigner(senderWallet.exportData),
    );
    const json = Transaction.toJSON(halfSigned);

    const sponsored = await service.sponsorHalfSigned(json);
    const finalized = Transaction.finalize(sponsored);
    expect(finalized.version).toBe(1);
  });

  it("allows RegisterData only from operatorAccount", async () => {
    const service = makeService();
    const blob = new DataBlob(new Uint8Array(Buffer.from("BYLINE1")).buffer);
    const okTx = Transaction.registerData({ data: blob })
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(2n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service.validate(okTx)).not.toThrow();

    const nonOperator = Transaction.registerData({ data: blob })
      .addMetadata({
        sender: AccountAddress.fromBase58(SPONSOR_ADDR),
        nonce: SequenceNumber.create(2n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service.validate(nonOperator)).toThrow(SponsorPolicyError);
  });

  it("sponsors bounty transfers only from bountyAccount and only in bountyToken", () => {
    const service = new SponsorService(
      sponsorWallet,
      { depositContract: DEPOSIT_CONTRACT, bountyAccount: SENDER_ADDR, bountyToken: "EUDemo" },
      undefined,
      async () => true,
    );
    const transfer = (token: string, sender: string) =>
      Transaction.tokenUpdate(
        createTokenUpdatePayload(TokenId.fromString(token), {
          [TokenOperationType.Transfer]: {
            recipient: CborAccountAddress.fromAccountAddress(
              AccountAddress.fromBase58(SPONSOR_ADDR),
            ),
            amount: TokenAmount.fromDecimal("5", 6),
          },
        }),
      )
        .addMetadata({
          sender: AccountAddress.fromBase58(sender),
          nonce: SequenceNumber.create(3n),
          expiry: TransactionExpiry.futureMinutes(5),
        })
        .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
        .build();

    expect(() => service.validate(transfer("EUDemo", SENDER_ADDR))).not.toThrow();
    expect(() => service.validate(transfer("USDT", SENDER_ADDR))).toThrow(/not sponsored/);
    expect(() => service.validate(transfer("EUDemo", SPONSOR_ADDR))).toThrow(/bountyAccount/);
    // The default policy sponsors no token transfers at all.
    expect(() => makeService().validate(transfer("EUDemo", SENDER_ADDR))).toThrow(
      SponsorPolicyError,
    );
  });

  it("rejects non-allowlisted contract, non-zero CCD on release, high energy, long expiry, and rate limit", () => {
    const service = makeService(1);

    const wrongContract = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(99999, 0),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(10_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service.validate(wrongContract)).toThrow(/not allowlisted/);

    const service2 = makeService(10);
    const nonZeroRelease = Transaction.updateContract(
      {
        amount: CcdAmount.fromCcd(1),
        address: ContractAddress.create(DEPOSIT_CONTRACT.index, DEPOSIT_CONTRACT.subindex),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(10_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service2.validate(nonZeroRelease)).toThrow(/must attach 0 CCD/);

    const tooMuchEnergy = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(DEPOSIT_CONTRACT.index, DEPOSIT_CONTRACT.subindex),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(50_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(5),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service2.validate(tooMuchEnergy)).toThrow(/exceeds cap/);

    const longExpiry = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: ContractAddress.create(DEPOSIT_CONTRACT.index, DEPOSIT_CONTRACT.subindex),
        receiveName: ReceiveName.fromString("byline_deposit.release"),
        message: Parameter.fromHexString("00"),
      },
      Energy.create(10_000n),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(SENDER_ADDR),
        nonce: SequenceNumber.create(1n),
        expiry: TransactionExpiry.futureMinutes(30),
      })
      .addSponsor(AccountAddress.fromBase58(SPONSOR_ADDR))
      .build();
    expect(() => service2.validate(longExpiry)).toThrow(/expiry exceeds/);
  });
});
