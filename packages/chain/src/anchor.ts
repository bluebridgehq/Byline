import type { Anchorer, TxResult } from "@byline/core";
import {
  AccountAddress,
  buildAccountSigner,
  DataBlob,
  Transaction,
  TransactionExpiry,
  TransactionHash,
} from "@concordium/web-sdk";
import type { ConcordiumGRPCNodeClient } from "@concordium/web-sdk/nodejs";
import { createGrpcClient, jsonSafe } from "./deposit.ts";
import type { GrpcConfig, LoadedWallet } from "./submit.ts";

/** RegisterData from the operator account, which pays its own small fee. */
export class ConcordiumAnchorer implements Anchorer {
  private readonly client: ConcordiumGRPCNodeClient;

  constructor(
    private readonly wallet: LoadedWallet | null,
    grpc: GrpcConfig = {},
  ) {
    this.client = createGrpcClient(grpc);
  }

  async anchor(data: Uint8Array): Promise<TxResult> {
    if (!this.wallet) throw new Error("no operator wallet, so this anchorer can only read");
    const sender = AccountAddress.fromBase58(this.wallet.address);
    const { nonce } = await this.client.getNextAccountNonce(sender);
    const blob = new DataBlob(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
    );
    const tx = Transaction.registerData({ data: blob })
      .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(10) })
      .build();
    const signed = await Transaction.sign(tx, buildAccountSigner(this.wallet.exportData));
    const hash = await this.client.sendTransaction(Transaction.finalize(signed));
    const final = await this.client.waitForTransactionFinalization(hash);
    const summary = final.summary as { rejectReason?: unknown };
    if (summary.rejectReason) {
      throw new Error(
        `RegisterData ${hash.toString()} rejected: ${jsonSafe(summary.rejectReason)}`,
      );
    }
    return { txHash: hash.toString() };
  }

  async read(txHash: string): Promise<Uint8Array | null> {
    return (await this.readWithSender(txHash))?.data ?? null;
  }

  /** The registered data and the account that sent it, so a reader can tell Byline's anchors apart. */
  async readWithSender(txHash: string): Promise<{ data: Uint8Array; sender: string } | null> {
    let status: Awaited<ReturnType<ConcordiumGRPCNodeClient["getBlockItemStatus"]>>;
    try {
      status = await this.client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (err) {
      if ((err as { code?: unknown }).code === "NOT_FOUND") return null;
      throw err;
    }
    if (status.status !== "finalized") return null;
    const summary = status.outcome.summary as {
      transactionType?: string;
      sender?: AccountAddress.Type;
      dataRegistered?: { data: string };
    };
    if (summary.transactionType !== "registerData" || !summary.dataRegistered) return null;
    return {
      data: new Uint8Array(Buffer.from(summary.dataRegistered.data, "hex")),
      sender: summary.sender ? AccountAddress.toBase58(summary.sender) : "",
    };
  }
}
