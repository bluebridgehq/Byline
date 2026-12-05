import { readFileSync } from "node:fs";
import {
  AccountAddress,
  AccountTransactionType,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  parseWallet,
  ReceiveName,
  signTransaction,
  TransactionExpiry,
  type WalletExportFormat,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import type { ContractPayload } from "./mcp.ts";

export const TESTNET_GRPC = {
  host: "grpc.testnet.concordium.com",
  port: 20000,
} as const;

export type LoadedWallet = {
  address: string;
  exportData: WalletExportFormat;
};

/** Takes a path to a wallet export, or the export's JSON itself (for hosts that hold secrets as values). */
export function loadWalletFile(pathOrJson: string): LoadedWallet {
  const raw = pathOrJson.trimStart().startsWith("{")
    ? pathOrJson
    : readFileSync(pathOrJson, "utf8");
  const exportData = parseWallet(raw);
  return { address: exportData.value.address, exportData };
}

export type SubmitResult = {
  txHash: string;
  explorerUrl: string;
  summary: unknown;
};

export type GrpcConfig = {
  host?: string;
  port?: number;
};

/** Sign and submit a smart contract update payload built by Concordium MCP, waiting for finalization. */
export async function submitContractUpdate(
  wallet: LoadedWallet,
  payload: ContractPayload,
  grpc: GrpcConfig = {},
): Promise<SubmitResult> {
  const client = new ConcordiumGRPCNodeClient(
    grpc.host ?? TESTNET_GRPC.host,
    grpc.port ?? TESTNET_GRPC.port,
    credentials.createSsl(),
  );
  const sender = AccountAddress.fromBase58(wallet.address);
  const { nonce } = await client.getNextAccountNonce(sender);
  const tx = {
    type: AccountTransactionType.Update as const,
    header: {
      sender,
      nonce,
      expiry: TransactionExpiry.futureMinutes(10),
    },
    payload: {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(
        payload.contract_address.index,
        payload.contract_address.subindex,
      ),
      receiveName: ReceiveName.fromString(payload.receive_name),
      message: Parameter.fromHexString(payload.parameter_hex),
      maxContractExecutionEnergy: Energy.create(payload.suggested_energy),
    },
  };
  const signer = buildAccountSigner(wallet.exportData);
  const signature = await signTransaction(tx, signer);
  const hash = await client.sendAccountTransaction(tx, signature);
  const txHash = hash.toString();
  const status = await client.waitForTransactionFinalization(hash);
  const outcome = status.summary as { type?: string; rejectReason?: unknown };
  if (outcome && "rejectReason" in outcome && outcome.rejectReason) {
    throw new Error(
      `Transaction ${txHash} rejected: ${JSON.stringify(outcome.rejectReason, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
  }
  const networkPath = payload.network === "mainnet" ? "mainnet" : "testnet";
  return {
    txHash,
    explorerUrl: `https://ccdexplorer.io/${networkPath}/transaction/${txHash}`,
    summary: status.summary,
  };
}
