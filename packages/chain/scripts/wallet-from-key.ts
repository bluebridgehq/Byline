// Builds a wallet .export file from an account's hex private key, for wallets that only show
// the key. The key is read from a hidden prompt, checked against the account's key on chain,
// and written to a file only you can read.
// Usage: pnpm wallet:import <account address> <output .export path>
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { AccountAddress, buildAccountSigner, parseWallet } from "@concordium/web-sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createGrpcClient } from "../src/deposit.ts";

const [address, out] = process.argv.slice(2);
if (!address || !out) {
  console.error("Usage: pnpm wallet:import <account address> <output .export path>");
  process.exit(1);
}
if (existsSync(out)) {
  console.error(`${out} already exists, not overwriting it.`);
  process.exit(1);
}

async function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const muted = new Writable({ write: (_chunk, _enc, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  const answer = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer.trim().replace(/^0x/i, "").toLowerCase();
}

const info = await createGrpcClient().getAccountInfo(AccountAddress.fromBase58(address));
const cred = info.accountCredentials[0]?.value;
if (cred?.type !== "normal" || info.accountThreshold !== 1) {
  console.error("This helper only handles accounts with one normal credential and threshold 1.");
  process.exit(1);
}
const onChainKey = cred.contents.credentialPublicKeys.keys[0]?.verifyKey;

const input = await askHidden(`Private key for ${address} (hidden, hex): `);
// Some wallets show the 32 byte key followed by the 32 byte public key.
const signKey = input.length === 128 ? input.slice(0, 64) : input;
if (!/^[0-9a-f]{64}$/.test(signKey)) {
  console.error("That is not a 64 character hex key. Nothing was written.");
  process.exit(1);
}
const verifyKey = Buffer.from(ed25519.getPublicKey(Buffer.from(signKey, "hex"))).toString("hex");
if (verifyKey !== onChainKey) {
  console.error("That key does not belong to this account on chain. Nothing was written.");
  process.exit(1);
}

const wallet = {
  type: "concordium-browser-wallet-account",
  v: 0,
  environment: "testnet",
  value: {
    address,
    credentials: { 0: cred.contents.credId },
    accountKeys: {
      threshold: 1,
      keys: { 0: { threshold: 1, keys: { 0: { signKey, verifyKey } } } },
    },
  },
};
const text = JSON.stringify(wallet, null, 2);
buildAccountSigner(parseWallet(text));
writeFileSync(out, text, { mode: 0o600, flag: "wx" });
console.log(`Wrote ${out} for ${address}. The key matches the account on chain.`);
