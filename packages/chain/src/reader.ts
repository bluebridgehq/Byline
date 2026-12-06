import type { AnchorRead, DepositInfo } from "@byline/core";
import { ContractAddress, Parameter, ReceiveName, TransactionHash } from "@concordium/web-sdk";
import type { ConcordiumGRPCNodeClient } from "@concordium/web-sdk/nodejs";
import { ConcordiumAnchorer } from "./anchor.ts";
import {
  type ContractRef,
  createGrpcClient,
  DEPOSIT_CONTRACT_NAME,
  deserializeDepositRecord,
  deserializeLegacyDepositRecord,
  isLegacyDepositContract,
  jsonSafe,
  serializeDepositKey,
  serializeLegacyDepositKey,
} from "./deposit.ts";
import type { GrpcConfig } from "./submit.ts";

/** A transaction as the chain reports it now. */
export type TxState = {
  finalized: boolean;
  /** Finalized but rejected by the chain. */
  rejected: boolean;
  type?: string;
};

/** One protocol level token transfer inside a transaction. */
export type TokenTransferEvent = {
  tokenId: string;
  to: string;
  /** Smallest units, with the token's decimals. */
  value: bigint;
  decimals: number;
  /** The memo decoded as text, when it is a CBOR text string. */
  memo: string | null;
};

/** Read only access to Concordium, enough to recheck Byline's claims. Needs no keys. */
export interface ChainReader {
  /** A finalized RegisterData transaction with its sender, or null. */
  readAnchor(txHash: string): Promise<AnchorRead>;
  /** null when the chain does not know the transaction. */
  txState(txHash: string): Promise<TxState | null>;
  /** Token transfers in a finalized transaction, or null when it is not finalized. */
  tokenTransfers(txHash: string): Promise<TokenTransferEvent[] | null>;
  /** A deposit in `contract`, or in the reader's own deposit contract when none is given. */
  depositInfo(
    prKey: string,
    who: { depositor: string; agentToken: string },
    contract?: ContractRef,
  ): Promise<DepositInfo>;
  /** A deposit contract's CCD balance, in microCCD. */
  contractBalance(contract?: ContractRef): Promise<bigint>;
}

/** Decodes a CBOR text string (major type 3), the shape Byline's bounty memos use. */
export function decodeCborText(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes);
  const head = b[0];
  if (head === undefined || head >> 5 !== 3) return null;
  const info = head & 0x1f;
  let len: number;
  let at = 1;
  if (info < 24) len = info;
  else if (info === 24) [len, at] = [b.readUInt8(1), 2];
  else if (info === 25) [len, at] = [b.readUInt16BE(1), 3];
  else if (info === 26) [len, at] = [b.readUInt32BE(1), 5];
  else return null;
  if (b.length !== at + len) return null;
  return b.subarray(at).toString("utf8");
}

/** Text of an SDK value that may be a plain string, a wrapper with toJSON, or an address. */
function text(v: unknown): string {
  if (typeof v === "string") return v;
  const json = (v as { toJSON?: () => unknown })?.toJSON?.();
  if (typeof json === "string") return json;
  const inner = (v as { address?: unknown; value?: unknown })?.address;
  if (inner !== undefined) return text(inner);
  return String(v);
}

function memoBytes(memo: unknown): Uint8Array | null {
  if (memo == null) return null;
  if (memo instanceof Uint8Array) return memo;
  const hex = text(memo);
  return /^([0-9a-f]{2})+$/i.test(hex) ? Buffer.from(hex, "hex") : null;
}

export class ConcordiumReader implements ChainReader {
  private readonly client: ConcordiumGRPCNodeClient;
  private readonly anchors: ConcordiumAnchorer;

  constructor(
    private readonly contract: ContractRef,
    grpc: GrpcConfig = {},
  ) {
    this.client = createGrpcClient(grpc);
    this.anchors = new ConcordiumAnchorer(null, grpc);
  }

  readAnchor(txHash: string): Promise<AnchorRead> {
    return this.anchors.read(txHash);
  }

  private async status(txHash: string) {
    try {
      return await this.client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (err) {
      if ((err as { code?: unknown }).code === "NOT_FOUND") return null;
      throw err;
    }
  }

  async txState(txHash: string): Promise<TxState | null> {
    const status = await this.status(txHash);
    if (!status) return null;
    if (status.status !== "finalized") return { finalized: false, rejected: false };
    const summary = status.outcome.summary as { transactionType?: string; rejectReason?: unknown };
    return {
      finalized: true,
      rejected: summary.transactionType === "failed" || summary.rejectReason !== undefined,
      type: summary.transactionType,
    };
  }

  async tokenTransfers(txHash: string): Promise<TokenTransferEvent[] | null> {
    const status = await this.status(txHash);
    if (status?.status !== "finalized") return null;
    const summary = status.outcome.summary as { events?: unknown[] };
    const out: TokenTransferEvent[] = [];
    for (const e of summary.events ?? []) {
      const ev = e as {
        tag?: string;
        tokenId?: unknown;
        to?: unknown;
        amount?: { value?: unknown; decimals?: unknown };
        memo?: unknown;
      };
      if (ev.tag !== "TokenTransfer") continue;
      const bytes = memoBytes(ev.memo);
      out.push({
        tokenId: text(ev.tokenId),
        to: text(ev.to),
        value: BigInt(text(ev.amount?.value ?? 0)),
        decimals: Number(ev.amount?.decimals ?? 0),
        memo: bytes ? decodeCborText(bytes) : null,
      });
    }
    return out;
  }

  /**
   * A deposit as the contract it was made on records it. Earlier contracts key deposits by
   * depositor, the current one by agent token.
   */
  async depositInfo(
    prKey: string,
    who: { depositor: string; agentToken: string },
    contract: ContractRef = this.contract,
  ): Promise<DepositInfo> {
    const legacy = isLegacyDepositContract(contract);
    const key = legacy
      ? serializeLegacyDepositKey(prKey, who.depositor)
      : serializeDepositKey(prKey, who.agentToken);
    const res = await this.client.invokeContract({
      contract: ContractAddress.create(contract.index, contract.subindex),
      method: ReceiveName.fromString(`${DEPOSIT_CONTRACT_NAME}.view_deposit`),
      parameter: Parameter.fromHexString(key.toString("hex")),
    });
    if (!res || res.tag === "failure" || !res.returnValue) {
      throw new Error(`view_deposit failed: ${res ? jsonSafe(res) : "empty response"}`);
    }
    return legacy
      ? deserializeLegacyDepositRecord(res.returnValue.buffer)
      : deserializeDepositRecord(res.returnValue.buffer, who.agentToken);
  }

  async contractBalance(contract: ContractRef = this.contract): Promise<bigint> {
    const info = await this.client.getInstanceInfo(
      ContractAddress.create(contract.index, contract.subindex),
    );
    return info.amount.microCcdAmount;
  }
}
