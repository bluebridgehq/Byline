import { readFileSync } from "node:fs";
import { type Registry, RegistryClient, TESTNET } from "@byline/core";
import {
  type BuildAgentCardInput,
  type BuildAgentCardResult,
  ConcordiumMcpClient,
  DEFAULT_CIS8_NAMESPACE,
  TESTNET_CIS8_CONTRACT,
} from "./mcp.ts";
import { parseOpenSshEd25519PrivateKey, signRawEd25519 } from "./ssh-key.ts";
import { type LoadedWallet, type SubmitResult, submitContractUpdate } from "./submit.ts";

export type BindKeyResult = {
  pubKeyHex: string;
  ownerAccount: string;
  namespace: string;
  tx: SubmitResult;
  verifiedOwner: string | null;
};

export async function bindKeyOnChain(opts: {
  keyPath: string;
  wallet: LoadedWallet;
  namespace?: string;
  mcp?: ConcordiumMcpClient;
}): Promise<BindKeyResult> {
  const namespace = opts.namespace ?? DEFAULT_CIS8_NAMESPACE;
  const mcp = opts.mcp ?? new ConcordiumMcpClient({ network: "testnet" });
  const parsed = parseOpenSshEd25519PrivateKey(readFileSync(opts.keyPath, "utf8"));

  const canonical = await mcp.buildCis8CanonicalBytes({
    concordiumAccount: opts.wallet.address,
    namespace,
    pubKeyHex: parsed.publicKeyHex,
  });
  const signatureHex = signRawEd25519(Buffer.from(canonical.bytes_hex, "hex"), parsed.seed);
  const payload = await mcp.buildCis8Register({
    sender: opts.wallet.address,
    namespace,
    pubKeyHex: parsed.publicKeyHex,
    signatureHex,
  });
  const tx = await submitContractUpdate(opts.wallet, payload);

  const registry = new RegistryClient({ ...TESTNET, namespace });
  const reg = await registry.ownerOfKey(parsed.publicKeyHex);

  return {
    pubKeyHex: parsed.publicKeyHex,
    ownerAccount: opts.wallet.address,
    namespace,
    tx,
    verifiedOwner: reg?.owner ?? null,
  };
}

export async function buildAgentCardJson(
  input: BuildAgentCardInput,
  mcp: ConcordiumMcpClient = new ConcordiumMcpClient({ network: "testnet" }),
): Promise<BuildAgentCardResult> {
  return mcp.buildAgentCard(input);
}

export type RegisterAgentResult = {
  tx: SubmitResult;
  tokenId: string | null;
  tokenAddress: string | null;
};

export async function registerAgentOnChain(opts: {
  wallet: LoadedWallet;
  pubKeyHex: string;
  namespace?: string;
  agentUri?: string;
  metadataHashHex?: string;
  mcp?: ConcordiumMcpClient;
  registry?: Registry;
}): Promise<RegisterAgentResult> {
  const namespace = opts.namespace ?? DEFAULT_CIS8_NAMESPACE;
  const mcp = opts.mcp ?? new ConcordiumMcpClient({ network: "testnet" });
  const registry = opts.registry ?? new RegistryClient({ ...TESTNET, namespace });

  // A second mint for the same key would leave two agents and Byline could pick the stale one.
  const existing = await registry.agentByKey(opts.pubKeyHex);
  if (existing) {
    throw new Error(
      `Key is already registered as agent token_id=${existing.tokenId} (${existing.tokenAddress}). ` +
        "Use `byline register --repin` to update its card instead.",
    );
  }

  const payload = await mcp.buildRegisterAgent({
    sender: opts.wallet.address,
    agentUri: opts.agentUri ?? null,
    metadataHashHex: opts.metadataHashHex ?? null,
    cis8Contract: TESTNET_CIS8_CONTRACT,
    namespace,
    pubKeyHex: opts.pubKeyHex,
  });
  const tx = await submitContractUpdate(opts.wallet, payload);

  const agent = await registry.agentByKey(opts.pubKeyHex);
  return {
    tx,
    tokenId: agent?.tokenId ?? null,
    tokenAddress: agent?.tokenAddress ?? null,
  };
}

export async function repinAgentUriOnChain(opts: {
  wallet: LoadedWallet;
  tokenId: string | number;
  agentUri?: string;
  metadataHashHex: string;
  mcp?: ConcordiumMcpClient;
}): Promise<SubmitResult> {
  const mcp = opts.mcp ?? new ConcordiumMcpClient({ network: "testnet" });
  const payload = await mcp.buildSetAgentUri({
    sender: opts.wallet.address,
    tokenId: opts.tokenId,
    agentUri: opts.agentUri ?? null,
    metadataHashHex: opts.metadataHashHex,
  });
  return submitContractUpdate(opts.wallet, payload);
}
