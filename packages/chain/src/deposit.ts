import { readFileSync } from "node:fs";
import type { DepositClient, DepositInfo, DepositStatus, TxResult } from "@byline/core";
import {
  AccountAddress,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  ContractName,
  calculateModuleReference,
  Energy,
  InitName,
  ModuleReference,
  Parameter,
  ReceiveName,
  Transaction,
  TransactionExpiry,
  versionedModuleSourceFromBuffer,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { SponsorService } from "./sponsor.ts";
import { type GrpcConfig, type LoadedWallet, TESTNET_GRPC } from "./submit.ts";

export const VERDICT_DOMAIN_PREFIX = Buffer.from("BYLINE-VERDICT-V3", "utf8");
/** Default time after which a depositor may reclaim a deposit nobody settled. */
export const DEFAULT_REFUND_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const DEPOSIT_CONTRACT_NAME = "byline_deposit";
/** The CIS-8004 Agent Registry on testnet, which every v3 deposit is checked against. */
export const TESTNET_AGENT_REGISTRY: ContractRef = { index: 12802, subindex: 0 };

export type ContractRef = { index: number; subindex: number };

/** A forfeit names no recipient: it pays the `forfeit_to` account fixed at deposit time. */
export type VerdictAction = { kind: "release" } | { kind: "forfeit" };

export type DepositVerdict = {
  contract: ContractRef;
  prKey: string;
  /** The account whose deposit the verdict settles. */
  depositor: string;
  action: VerdictAction;
};

/** JSON.stringify that survives the bigint fields in SDK reject reasons and summaries. */
export function jsonSafe(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

function encodeU32LE(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function encodeU64LE(n: number | bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

function encodeString(s: string): Buffer {
  const utf8 = Buffer.from(s, "utf8");
  return Buffer.concat([encodeU32LE(utf8.length), utf8]);
}

function decodeAccountBytes(base58: string): Buffer {
  return Buffer.from(AccountAddress.fromBase58(base58).decodedAddress);
}

/**
 * Serialize InitParams { registry: ContractAddress, verdict_key: PublicKeyEd25519,
 * refund_after: Duration (u64 LE ms) }.
 */
export function serializeInitParams(
  verdictPublicKey: Uint8Array,
  refundAfterMs: number = DEFAULT_REFUND_AFTER_MS,
  registry: ContractRef = TESTNET_AGENT_REGISTRY,
): Buffer {
  if (verdictPublicKey.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key, got ${verdictPublicKey.length}`);
  }
  return Buffer.concat([
    encodeU64LE(registry.index),
    encodeU64LE(registry.subindex),
    Buffer.from(verdictPublicKey),
    encodeU64LE(refundAfterMs),
  ]);
}

/** Serialize PrKeyParams { pr_key: String }, used by reclaim. */
export function serializePrKeyParam(prKey: string): Buffer {
  return encodeString(prKey);
}

export type DepositTerms = {
  prKey: string;
  /** CIS-8004 token id of the agent the deposit vouches for. */
  agentToken: string;
  /** Who a forfeit pays (the repo's maintainer account), or null when nobody can be paid. */
  forfeitTo: string | null;
};

/**
 * Serialize DepositParams { pr_key: String, agent_token: u64, forfeit_to: Option<AccountAddress> }.
 */
export function serializeDepositParams(terms: DepositTerms): Buffer {
  if (!/^\d+$/.test(terms.agentToken)) throw new Error(`Bad agent token id: ${terms.agentToken}`);
  return Buffer.concat([
    encodeString(terms.prKey),
    encodeU64LE(BigInt(terms.agentToken)),
    terms.forfeitTo === null
      ? Buffer.from([0])
      : Buffer.concat([Buffer.from([1]), decodeAccountBytes(terms.forfeitTo)]),
  ]);
}

/** Serialize DepositKey { pr_key: String, depositor: AccountAddress }, used by the views. */
export function serializeDepositKey(prKey: string, depositor: string): Buffer {
  return Buffer.concat([encodeString(prKey), decodeAccountBytes(depositor)]);
}

/**
 * Exact canonical signing bytes matching `verdict_signing_bytes` in `contracts/deposit/src/lib.rs`:
 * `b"BYLINE-VERDICT-V3" || contract.index (u64 LE) || contract.subindex (u64 LE)
 *  || action_tag (0 = Release, 1 = Forfeit) || depositor (32B)
 *  || pr_key.len() (u32 LE) || pr_key.as_bytes()`
 */
export function serializeVerdictSigningBytes(verdict: DepositVerdict): Buffer {
  return Buffer.concat([
    VERDICT_DOMAIN_PREFIX,
    encodeU64LE(verdict.contract.index),
    encodeU64LE(verdict.contract.subindex),
    Buffer.from([verdict.action.kind === "release" ? 0 : 1]),
    decodeAccountBytes(verdict.depositor),
    encodeString(verdict.prKey),
  ]);
}

/** Sign a DepositVerdict with Byline's 32-byte Ed25519 verdict seed. */
export function signDepositVerdict(verdict: DepositVerdict, verdictSeedHex: string): Uint8Array {
  const seed = Buffer.from(verdictSeedHex, "hex");
  if (seed.length !== 32) {
    throw new Error(`Expected 32-byte hex verdict seed, got ${seed.length} bytes`);
  }
  return ed25519.sign(serializeVerdictSigningBytes(verdict), seed);
}

/** Serialize VerdictParams { verdict: Verdict, signature: SignatureEd25519 } matching concordium-std Serial. */
export function serializeVerdictParams(verdict: DepositVerdict, signature: Uint8Array): Buffer {
  if (signature.length !== 64) {
    throw new Error(`Expected 64-byte Ed25519 signature, got ${signature.length}`);
  }
  return Buffer.concat([
    encodeU64LE(verdict.contract.index),
    encodeU64LE(verdict.contract.subindex),
    encodeString(verdict.prKey),
    decodeAccountBytes(verdict.depositor),
    Buffer.from([verdict.action.kind === "release" ? 0 : 1]),
    Buffer.from(signature),
  ]);
}

/** Deserialize DepositStatus enum returned by `byline_deposit.view_status`. */
export function deserializeDepositStatus(bytes: Uint8Array): DepositStatus {
  if (bytes.length < 1) throw new Error("Empty DepositStatus return value");
  switch (bytes[0]) {
    case 0:
      return "none";
    case 1:
      return "held";
    case 2:
      return "released";
    case 3:
      return "forfeited";
    default:
      throw new Error(`Unknown DepositStatus tag: ${bytes[0]}`);
  }
}

/** Deserialize Option<DepositRecord> returned by `byline_deposit.view_deposit`. */
export function deserializeDepositRecord(bytes: Uint8Array): DepositInfo {
  const b = Buffer.from(bytes);
  if (b.length < 1) throw new Error("Empty view_deposit return value");
  if (b[0] === 0) {
    return {
      status: "none",
      depositor: null,
      amountMicroCcd: 0n,
      agentToken: null,
      forfeitTo: null,
    };
  }
  if (b[0] !== 1) throw new Error("Malformed view_deposit return value");
  // A v2 contract's record stops after deposited_at: it names no agent and no recipient.
  if (b.length === 50) {
    return {
      depositor: accountAt(b, 1),
      amountMicroCcd: b.readBigUInt64LE(33),
      status: deserializeDepositStatus(b.subarray(41, 42)),
      agentToken: null,
      forfeitTo: null,
    };
  }
  // Some(DepositRecord { depositor, amount, status, deposited_at, agent_token, forfeit_to })
  if (b.length < 59) throw new Error("Malformed view_deposit return value");
  const tag = b.readUInt8(58);
  const hasForfeitTo = tag === 1;
  if (tag > 1 || b.length !== (hasForfeitTo ? 91 : 59)) {
    throw new Error("Malformed view_deposit return value");
  }
  return {
    depositor: accountAt(b, 1),
    amountMicroCcd: b.readBigUInt64LE(33),
    status: deserializeDepositStatus(b.subarray(41, 42)),
    agentToken: b.readBigUInt64LE(50).toString(),
    forfeitTo: hasForfeitTo ? accountAt(b, 59) : null,
  };
}

function accountAt(b: Buffer, offset: number): string {
  const bytes = Uint8Array.from(b.subarray(offset, offset + 32));
  return AccountAddress.toBase58(AccountAddress.fromBuffer(bytes.buffer));
}

export function createGrpcClient(grpc: GrpcConfig = {}): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(
    grpc.host ?? TESTNET_GRPC.host,
    grpc.port ?? TESTNET_GRPC.port,
    credentials.createSsl(),
  );
}

export type DeployDepositResult = {
  moduleRef: string;
  deployTxHash: string;
  initTxHash: string;
  contract: ContractRef;
  explorerInstanceUrl: string;
};

/** Deploy module.wasm.v1 and initialize `byline_deposit` on Concordium testnet. */
export async function deployDepositContract(opts: {
  wasmPath: string;
  operatorWallet: LoadedWallet;
  verdictPublicKey: Uint8Array;
  refundAfterMs?: number;
  registry?: ContractRef;
  grpc?: GrpcConfig;
}): Promise<DeployDepositResult> {
  const client = createGrpcClient(opts.grpc);
  const sender = AccountAddress.fromBase58(opts.operatorWallet.address);
  const signer = buildAccountSigner(opts.operatorWallet.exportData);

  // 1. Deploy Wasm v1 module (skip if already deployed on chain)
  const wasmBuf = readFileSync(opts.wasmPath);
  const wasmAb = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength);
  const source = versionedModuleSourceFromBuffer(wasmAb);
  const modRef = calculateModuleReference(source);
  const moduleRef = ModuleReference.toHexString(modRef);
  let deployTxHash = "already-deployed";

  let alreadyExists = false;
  try {
    await client.getModuleSource(modRef);
    alreadyExists = true;
  } catch (err) {
    if ((err as { code?: unknown }).code !== "NOT_FOUND") throw err;
  }

  if (!alreadyExists) {
    const { nonce: deployNonce } = await client.getNextAccountNonce(sender);
    const deployTx = Transaction.deployModule(source)
      .addMetadata({ sender, nonce: deployNonce, expiry: TransactionExpiry.futureMinutes(10) })
      .build();
    const deploySigned = await Transaction.sign(deployTx, signer);
    const deployHash = await client.sendTransaction(Transaction.finalize(deploySigned));
    const deployFinal = await client.waitForTransactionFinalization(deployHash);
    const deploySummary = deployFinal.summary as { rejectReason?: unknown };
    if (deploySummary.rejectReason) {
      throw new Error(`Deploy module rejected: ${jsonSafe(deploySummary.rejectReason)}`);
    }
    deployTxHash = deployHash.toString();
  }

  // 2. Initialize contract instance
  const { nonce: initNonce } = await client.getNextAccountNonce(sender);
  const initParam = Parameter.fromHexString(
    serializeInitParams(opts.verdictPublicKey, opts.refundAfterMs, opts.registry).toString("hex"),
  );
  const initTx = Transaction.initContract(
    {
      amount: CcdAmount.zero(),
      moduleRef: modRef,
      initName: ContractName.fromString(DEPOSIT_CONTRACT_NAME),
      param: initParam,
    },
    Energy.create(30_000n),
  )
    .addMetadata({ sender, nonce: initNonce, expiry: TransactionExpiry.futureMinutes(10) })
    .build();
  const initSigned = await Transaction.sign(initTx, signer);
  const initHash = await client.sendTransaction(Transaction.finalize(initSigned));
  const initFinal = await client.waitForTransactionFinalization(initHash);
  const initSummary = initFinal.summary as {
    contractInitialized?: { address: { index: bigint; subindex: bigint } };
    rejectReason?: unknown;
  };
  if (initSummary.rejectReason || !initSummary.contractInitialized) {
    throw new Error(`Init contract rejected: ${jsonSafe(initSummary)}`);
  }
  const addr = initSummary.contractInitialized.address;
  const contract: ContractRef = {
    index: Number(addr.index),
    subindex: Number(addr.subindex),
  };

  return {
    moduleRef,
    deployTxHash,
    initTxHash: initHash.toString(),
    contract,
    explorerInstanceUrl: `https://ccdexplorer.io/testnet/instance/${contract.index}/${contract.subindex}`,
  };
}

export type ConcordiumDepositClientOptions = {
  contract: ContractRef;
  operatorWallet: LoadedWallet;
  verdictSeedHex: string;
  sponsor?: SponsorService;
  grpc?: GrpcConfig;
};

/** Real Concordium testnet implementation of `DepositClient` from `@byline/core`. */
export class ConcordiumDepositClient implements DepositClient {
  private readonly client: ConcordiumGRPCNodeClient;
  readonly contract: ContractRef;

  constructor(private readonly opts: ConcordiumDepositClientOptions) {
    this.contract = opts.contract;
    this.client = createGrpcClient(opts.grpc);
  }

  async status(prKey: string, depositor: string): Promise<DepositStatus> {
    return deserializeDepositStatus(await this.view("view_status", prKey, depositor));
  }

  /** The owner's deposit for this PR, with its amount, which the app checks against policy. */
  async info(prKey: string, depositor: string): Promise<DepositInfo> {
    return deserializeDepositRecord(await this.view("view_deposit", prKey, depositor));
  }

  private async view(
    entrypoint: "view_status" | "view_deposit",
    prKey: string,
    depositor: string,
  ): Promise<Uint8Array> {
    const res = await this.client.invokeContract({
      contract: ContractAddress.create(this.contract.index, this.contract.subindex),
      method: ReceiveName.fromString(`${DEPOSIT_CONTRACT_NAME}.${entrypoint}`),
      parameter: Parameter.fromHexString(serializeDepositKey(prKey, depositor).toString("hex")),
    });
    if (!res || res.tag === "failure") {
      throw new Error(`${entrypoint} failed: ${res ? jsonSafe(res.reason) : "empty response"}`);
    }
    if (!res.returnValue) throw new Error(`${entrypoint} returned empty value`);
    return res.returnValue.buffer;
  }

  /** Agent locks CCD against a PR key. Uses SponsorService if configured so the agent pays 0 fee. */
  deposit(
    agentWallet: LoadedWallet,
    terms: DepositTerms,
    amountCcd: number | bigint,
  ): Promise<TxResult> {
    return submitDeposit({
      contract: this.contract,
      agentWallet,
      ...terms,
      amountCcd,
      sponsor: this.opts.sponsor,
      client: this.client,
    });
  }

  async release(prKey: string, depositor: string): Promise<TxResult> {
    const verdict: DepositVerdict = {
      contract: this.contract,
      prKey,
      depositor,
      action: { kind: "release" },
    };
    return this.submitVerdict("release", verdict);
  }

  /** Pays the deposit to the `forfeit_to` account its depositor named. */
  async forfeit(prKey: string, depositor: string): Promise<TxResult> {
    const verdict: DepositVerdict = {
      contract: this.contract,
      prKey,
      depositor,
      action: { kind: "forfeit" },
    };
    return this.submitVerdict("forfeit", verdict);
  }

  private async submitVerdict(
    entrypoint: "release" | "forfeit",
    verdict: DepositVerdict,
  ): Promise<TxResult> {
    const signature = signDepositVerdict(verdict, this.opts.verdictSeedHex);
    const sender = AccountAddress.fromBase58(this.opts.operatorWallet.address);
    const { nonce } = await this.client.getNextAccountNonce(sender);
    const payload = {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(this.contract.index, this.contract.subindex),
      receiveName: ReceiveName.fromString(`${DEPOSIT_CONTRACT_NAME}.${entrypoint}`),
      message: Parameter.fromHexString(serializeVerdictParams(verdict, signature).toString("hex")),
    };
    const energy = Energy.create(20_000n);
    const signer = buildAccountSigner(this.opts.operatorWallet.exportData);

    if (this.opts.sponsor) {
      const signable = Transaction.updateContract(payload, energy)
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(5) })
        .addSponsor(AccountAddress.fromBase58(this.opts.sponsor.sponsorAddress))
        .build();
      const halfSigned = await Transaction.sign(signable, signer);
      const res = await this.opts.sponsor.sponsorAndSubmit(Transaction.toJSON(halfSigned));
      return { txHash: res.txHash };
    }

    const tx = Transaction.updateContract(payload, energy)
      .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(10) })
      .build();
    const signed = await Transaction.sign(tx, signer);
    const hash = await this.client.sendTransaction(Transaction.finalize(signed));
    const final = await this.client.waitForTransactionFinalization(hash);
    assertSucceeded(final.summary, hash.toString());
    return { txHash: hash.toString() };
  }
}

/**
 * Deposit as the agent's owner. Needs only that wallet, never the operator wallet or verdict key,
 * so agent-side tools (the CLI) can use it. With a sponsor the agent pays no fee. The contract
 * asks the Agent Registry that the wallet owns `agentToken` and that the agent is Active.
 */
export function submitDeposit(
  opts: AgentCallOptions & DepositTerms & { amountCcd: number | bigint },
) {
  return submitAgentCall(
    "deposit",
    CcdAmount.fromCcd(opts.amountCcd),
    serializeDepositParams(opts),
    opts,
  );
}

/** Takes back a deposit nobody settled, once the contract's refund_after has passed. */
export function submitReclaim(opts: AgentCallOptions & { prKey: string }) {
  return submitAgentCall("reclaim", CcdAmount.zero(), serializePrKeyParam(opts.prKey), opts);
}

/** The `forfeit_to` account hands a held deposit back to its depositor, without Byline. */
export function submitWaive(opts: {
  contract: ContractRef;
  wallet: LoadedWallet;
  prKey: string;
  depositor: string;
  grpc?: GrpcConfig;
  client?: ConcordiumGRPCNodeClient;
}) {
  return submitAgentCall(
    "waive",
    CcdAmount.zero(),
    serializeDepositKey(opts.prKey, opts.depositor),
    { ...opts, agentWallet: opts.wallet },
  );
}

type AgentCallOptions = {
  contract: ContractRef;
  agentWallet: LoadedWallet;
  sponsor?: SponsorService;
  grpc?: GrpcConfig;
  client?: ConcordiumGRPCNodeClient;
};

async function submitAgentCall(
  entrypoint: "deposit" | "reclaim" | "waive",
  amount: CcdAmount.Type,
  message: Buffer,
  opts: AgentCallOptions,
): Promise<TxResult> {
  const client = opts.client ?? createGrpcClient(opts.grpc);
  const sender = AccountAddress.fromBase58(opts.agentWallet.address);
  const { nonce } = await client.getNextAccountNonce(sender);
  const payload = {
    amount,
    address: ContractAddress.create(opts.contract.index, opts.contract.subindex),
    receiveName: ReceiveName.fromString(`${DEPOSIT_CONTRACT_NAME}.${entrypoint}`),
    message: Parameter.fromHexString(message.toString("hex")),
  };
  // A deposit also asks the Agent Registry, which costs a little more.
  const energy = Energy.create(30_000n);
  const signer = buildAccountSigner(opts.agentWallet.exportData);

  if (opts.sponsor) {
    const signable = Transaction.updateContract(payload, energy)
      .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(5) })
      .addSponsor(AccountAddress.fromBase58(opts.sponsor.sponsorAddress))
      .build();
    const halfSigned = await Transaction.sign(signable, signer);
    const res = await opts.sponsor.sponsorAndSubmit(Transaction.toJSON(halfSigned));
    return { txHash: res.txHash };
  }

  const tx = Transaction.updateContract(payload, energy)
    .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(10) })
    .build();
  const signed = await Transaction.sign(tx, signer);
  const hash = await client.sendTransaction(Transaction.finalize(signed));
  const final = await client.waitForTransactionFinalization(hash);
  assertSucceeded(final.summary, hash.toString());
  return { txHash: hash.toString() };
}

function assertSucceeded(summary: unknown, txHash: string): void {
  const s = summary as { rejectReason?: unknown };
  if (s?.rejectReason) {
    throw new Error(`Transaction ${txHash} rejected: ${jsonSafe(s.rejectReason)}`);
  }
}

export { InitName };
