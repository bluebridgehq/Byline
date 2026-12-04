import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  bindKeyOnChain,
  buildAgentCardJson,
  DEFAULT_CIS8_NAMESPACE,
  loadWalletFile,
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  registerAgentOnChain,
  repinAgentUriOnChain,
  SponsorService,
  submitDeposit,
  submitReclaim,
} from "@byline/chain";
import { isPrKey, RegistryClient, TESTNET } from "@byline/core";
import {
  getBoolFlag,
  getStringFlag,
  invocationDir,
  parseFlags,
  requireStringFlag,
  resolvePath,
} from "./args.ts";
import { helpText, isCommand } from "./commands.ts";

const DEFAULT_KEY_PATH = "~/.ssh/byline_agent_ed25519";

function resolvePubKeyHex(flags: Record<string, string | boolean>): string {
  const direct = getStringFlag(flags, "pub-key");
  if (direct) {
    if (!/^[0-9a-fA-F]{64}$/.test(direct)) {
      throw new Error("--pub-key must be a 64-char hex Ed25519 public key");
    }
    return direct.toLowerCase();
  }
  const keyPath = resolvePath(getStringFlag(flags, "key") ?? DEFAULT_KEY_PATH);
  const pubPath = keyPath.endsWith(".pub") ? keyPath : `${keyPath}.pub`;
  if (existsSync(pubPath)) {
    return parseOpenSshEd25519PublicKey(readFileSync(pubPath, "utf8")).publicKeyHex;
  }
  return parseOpenSshEd25519PrivateKey(readFileSync(keyPath, "utf8")).publicKeyHex;
}

function cmdInit(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const keyPath = resolvePath(getStringFlag(flags, "key") ?? DEFAULT_KEY_PATH);
  const comment = getStringFlag(flags, "comment") ?? "byline-agent";
  const force = getBoolFlag(flags, "force");

  if (existsSync(keyPath) && !force) {
    const parsed = parseOpenSshEd25519PrivateKey(readFileSync(keyPath, "utf8"));
    console.log(`Key already exists at ${keyPath} (pass --force to overwrite)`);
    console.log(`pubKeyHex:   ${parsed.publicKeyHex}`);
    console.log(`fingerprint: ${parsed.fingerprint}`);
    console.log(`publicKey:   ${parsed.openssh}`);
    return 0;
  }

  if (force && existsSync(keyPath)) {
    console.warn(`Overwriting ${keyPath}. A key already bound on chain will no longer match.`);
    rmSync(keyPath, { force: true });
    rmSync(`${keyPath}.pub`, { force: true });
  }
  mkdirSync(dirname(keyPath), { recursive: true });
  execFileSync("ssh-keygen", ["-t", "ed25519", "-C", comment, "-f", keyPath, "-N", ""], {
    stdio: "inherit",
  });
  const parsed = parseOpenSshEd25519PrivateKey(readFileSync(keyPath, "utf8"));
  console.log(`Created Ed25519 signing key at ${keyPath}`);
  console.log(`pubKeyHex:   ${parsed.publicKeyHex}`);
  console.log(`fingerprint: ${parsed.fingerprint}`);
  console.log(`publicKey:   ${parsed.openssh}`);
  return 0;
}

async function cmdBind(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const walletPath = resolvePath(requireStringFlag(flags, "wallet"));
  const keyPath = resolvePath(getStringFlag(flags, "key") ?? DEFAULT_KEY_PATH);
  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;

  const wallet = loadWalletFile(walletPath);
  console.log(
    `Binding ${keyPath} to ${wallet.address} (namespace=${namespace}, network=testnet)...`,
  );
  const result = await bindKeyOnChain({ keyPath, wallet, namespace });
  console.log(`pubKeyHex: ${result.pubKeyHex}`);
  console.log(`txHash:    ${result.tx.txHash}`);
  console.log(`explorer:  ${result.tx.explorerUrl}`);
  console.log(`verified:  owner_of_key=${result.verifiedOwner ?? "not found"}`);
  return result.verifiedOwner === wallet.address ? 0 : 1;
}

async function cmdCard(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const name = requireStringFlag(flags, "name");
  const description = requireStringFlag(flags, "description");
  const agentUri = requireStringFlag(flags, "uri");
  const githubLogin = requireStringFlag(flags, "github");
  const walletPath = getStringFlag(flags, "wallet");
  const ownerAccount = walletPath
    ? loadWalletFile(resolvePath(walletPath)).address
    : requireStringFlag(flags, "owner");
  const agentWallet = getStringFlag(flags, "agent-wallet") ?? ownerAccount;
  const tokenId = getStringFlag(flags, "token-id");
  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;
  const outPath = getStringFlag(flags, "out");
  const pubKeyHex =
    getStringFlag(flags, "pub-key") || getStringFlag(flags, "key")
      ? resolvePubKeyHex(flags)
      : undefined;

  const result = await buildAgentCardJson({
    name,
    description,
    agentUri,
    ownerAccount,
    agentWallet,
    tokenId,
    githubLogin,
    namespace,
    pubKeyHex,
  });

  if (outPath) {
    const resolved = resolvePath(outPath);
    mkdirSync(dirname(resolved), { recursive: true });
    // Write canonical JSON byte-for-byte — never reformat after hashing.
    writeFileSync(resolved, result.card_json, "utf8");
    console.log(`Wrote canonical Agent Card to ${resolved}`);
  } else {
    console.log(result.card_json);
  }
  console.log(`sha256:       ${result.sha256_hex}`);
  if (result.token_address) console.log(`tokenAddress: ${result.token_address}`);
  return 0;
}

async function cmdRegister(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const walletPath = resolvePath(requireStringFlag(flags, "wallet"));
  const wallet = loadWalletFile(walletPath);
  const agentUri = getStringFlag(flags, "uri");
  const metadataHashHex = getStringFlag(flags, "hash");

  if (getBoolFlag(flags, "repin")) {
    const tokenId = requireStringFlag(flags, "token-id");
    const hash = requireStringFlag(flags, "hash");
    console.log(`Re-pinning CIS-8004 token_id=${tokenId} hash=${hash}...`);
    const tx = await repinAgentUriOnChain({
      wallet,
      tokenId,
      agentUri,
      metadataHashHex: hash,
    });
    console.log(`txHash:   ${tx.txHash}`);
    console.log(`explorer: ${tx.explorerUrl}`);
    return 0;
  }

  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;
  const pubKeyHex = resolvePubKeyHex(flags);
  console.log(`Registering agent in CIS-8004 (owner=${wallet.address}, key=${pubKeyHex})...`);
  const result = await registerAgentOnChain({
    wallet,
    pubKeyHex,
    namespace,
    agentUri,
    metadataHashHex,
  });
  console.log(`txHash:       ${result.tx.txHash}`);
  console.log(`explorer:     ${result.tx.explorerUrl}`);
  console.log(`tokenId:      ${result.tokenId ?? "pending"}`);
  console.log(`tokenAddress: ${result.tokenAddress ?? "pending"}`);
  return 0;
}

function cmdGitSetup(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const keyPath = resolvePath(getStringFlag(flags, "key") ?? DEFAULT_KEY_PATH);
  const pubPath = keyPath.endsWith(".pub") ? keyPath : `${keyPath}.pub`;
  if (!existsSync(pubPath)) throw new Error(`Public key not found at ${pubPath}`);
  const global = getBoolFlag(flags, "global");
  const repo = resolvePath(getStringFlag(flags, "repo") ?? invocationDir());
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      global ? ["config", "--global", ...args] : ["-C", repo, "config", ...args],
      {
        stdio: "inherit",
      },
    );
  if (!global) {
    execFileSync("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  }
  git("gpg.format", "ssh");
  git("user.signingkey", pubPath);
  git("commit.gpgsign", "true");
  console.log(`Configured git SSH signing (${global ? "global" : repo}) with ${pubPath}`);
  return 0;
}

async function cmdStatus(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;
  const pubKeyHex = resolvePubKeyHex(flags);
  const registry = new RegistryClient({ ...TESTNET, namespace });
  const keyReg = await registry.ownerOfKey(pubKeyHex);
  console.log("owner_of_key:", JSON.stringify(keyReg, null, 2));
  const agent = await registry.agentByKey(pubKeyHex);
  console.log("agent_by_external_reference:", JSON.stringify(agent, null, 2));
  if (agent) {
    const badge = await registry.checkBadge(agent.tokenAddress);
    console.log("check_badge:", JSON.stringify(badge, null, 2));
    return badge.badgeValid ? 0 : 1;
  }
  return 1;
}

/** The --pr and --contract flags shared by deposit and reclaim. */
function depositTarget(flags: ReturnType<typeof parseFlags>["flags"]) {
  const prKey = requireStringFlag(flags, "pr");
  // The contract has no admin path, so a deposit under a wrong key could never be paid out.
  if (!isPrKey(prKey)) {
    throw new Error(
      `Invalid --pr "${prKey}", expected "owner/repo#number", e.g. bluebridgehq/byline-demo#7`,
    );
  }
  const contractRaw = getStringFlag(flags, "contract") ?? process.env.DEPOSIT_CONTRACT;
  if (!contractRaw) {
    throw new Error("Missing --contract <index,subindex> (or DEPOSIT_CONTRACT env)");
  }
  const [index, subindex] = contractRaw.split(",").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(subindex)) {
    throw new Error(`Invalid contract "${contractRaw}", expected "<index>,<subindex>"`);
  }
  return { prKey, contract: { index: index as number, subindex: subindex as number } };
}

async function cmdReclaim(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const agentWallet = loadWalletFile(resolvePath(requireStringFlag(flags, "wallet")));
  const { prKey, contract } = depositTarget(flags);
  console.log(
    `Reclaiming the deposit for ${prKey} from <${contract.index},${contract.subindex}>...`,
  );
  const { txHash } = await submitReclaim({ contract, agentWallet, prKey });
  console.log(`txHash:   ${txHash}`);
  console.log(`explorer: https://ccdexplorer.io/testnet/transaction/${txHash}`);
  return 0;
}

async function cmdDeposit(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const walletPath = resolvePath(requireStringFlag(flags, "wallet"));
  const { prKey, contract } = depositTarget(flags);
  const { index, subindex } = contract;
  const amount = Number(getStringFlag(flags, "amount") ?? "10");
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid --amount "${amount}", must be > 0 CCD`);
  }
  const sponsorPath = getStringFlag(flags, "sponsor-wallet") ?? process.env.SPONSOR_WALLET_EXPORT;
  const sponsor = sponsorPath
    ? new SponsorService(loadWalletFile(resolvePath(sponsorPath)), { depositContract: contract })
    : undefined;
  if (!sponsor) {
    console.warn("No --sponsor-wallet (or SPONSOR_WALLET_EXPORT): the agent account pays the fee.");
  }
  const agentWallet = loadWalletFile(walletPath);
  console.log(`Depositing ${amount} CCD for ${prKey} into <${index},${subindex}>...`);
  const { txHash } = await submitDeposit({
    contract,
    agentWallet,
    prKey,
    amountCcd: amount,
    sponsor,
  });
  console.log(`txHash:   ${txHash}`);
  console.log(`explorer: https://ccdexplorer.io/testnet/transaction/${txHash}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(helpText());
    return 0;
  }
  if (!isCommand(cmd)) {
    console.error(`Unknown command "${cmd}"\n\n${helpText()}`);
    return 1;
  }
  try {
    switch (cmd) {
      case "init":
        return cmdInit(rest);
      case "bind":
        return await cmdBind(rest);
      case "card":
        return await cmdCard(rest);
      case "register":
        return await cmdRegister(rest);
      case "git-setup":
        return cmdGitSetup(rest);
      case "deposit":
        return await cmdDeposit(rest);
      case "reclaim":
        return await cmdReclaim(rest);
      case "status":
        return await cmdStatus(rest);
      default:
        console.error(`"byline ${cmd}" is not implemented yet`);
        return 2;
    }
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
