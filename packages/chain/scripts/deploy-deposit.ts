// Starts a byline_deposit instance owned by the operator account. If the module is already on
// chain, only the init transaction is sent.
// Usage: pnpm deploy:deposit [path to .env]   (default apps/app/.env; reads OPERATOR_WALLET_EXPORT
// and VERDICT_SIGNING_KEY from it, and AGENT_REGISTRY_CONTRACT if set)
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { deployDepositContract, TESTNET_AGENT_REGISTRY } from "../src/deposit.ts";
import { loadWalletFile } from "../src/submit.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
process.loadEnvFile(process.argv[2] ?? `${root}apps/app/.env`);
const { OPERATOR_WALLET_EXPORT, VERDICT_SIGNING_KEY, AGENT_REGISTRY_CONTRACT } = process.env;
if (!OPERATOR_WALLET_EXPORT || !VERDICT_SIGNING_KEY) {
  console.error("OPERATOR_WALLET_EXPORT and VERDICT_SIGNING_KEY must be set in the .env file.");
  process.exit(1);
}

const operatorWallet = loadWalletFile(OPERATOR_WALLET_EXPORT);
const verdictPublicKey = ed25519.getPublicKey(Buffer.from(VERDICT_SIGNING_KEY, "hex"));
console.log(`Operator:    ${operatorWallet.address}`);
console.log(`Verdict key: ${Buffer.from(verdictPublicKey).toString("hex")} (public)`);
const [index, subindex] = (AGENT_REGISTRY_CONTRACT ?? "").split(",").map(Number);
const registry =
  Number.isInteger(index) && Number.isInteger(subindex)
    ? { index: index as number, subindex: subindex as number }
    : TESTNET_AGENT_REGISTRY;
console.log(`Registry:    <${registry.index},${registry.subindex}>`);

const r = await deployDepositContract({
  wasmPath: `${root}contracts/deposit/concordium-out/module.wasm.v1`,
  operatorWallet,
  verdictPublicKey,
  registry,
});
console.log(`Module:      ${r.moduleRef} (deploy tx: ${r.deployTxHash})`);
console.log(`Init tx:     ${r.initTxHash}`);
console.log(`Contract:    <${r.contract.index},${r.contract.subindex}>  ${r.explorerInstanceUrl}`);
console.log(`Set DEPOSIT_CONTRACT=${r.contract.index},${r.contract.subindex}`);
