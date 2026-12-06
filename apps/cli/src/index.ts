import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import {
  bindKeyOnChain,
  buildAgentCardJson,
  ConcordiumAnchorer,
  DEFAULT_CIS8_NAMESPACE,
  loadWalletFile,
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  registerAgentOnChain,
  repinAgentUriOnChain,
  SponsorService,
  submitDeposit,
  submitReclaim,
  submitWaive,
} from "@byline/chain";
import { checkReportAnchors, isPrKey, RegistryClient, TESTNET, verifyReport } from "@byline/core";
import {
  getBoolFlag,
  getStringFlag,
  invocationDir,
  parseFlags,
  requireStringFlag,
  resolvePath,
} from "./args.ts";
import { helpText, isCommand } from "./commands.ts";
import { bylineTools, checkForfeitTo, DEFAULT_APP_SLUG, DEFAULT_MAX_REPORTS } from "./mcp.ts";
import { githubDeps, serveMcp } from "./mcp-server.ts";
import { DEFAULT_BYLINE_URL, runSetup } from "./setup.ts";
import { buyStanding, chainDecimals, fetchIssuerKeys, parseCaps, walletScheme } from "./x402.ts";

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

function createKey(keyPath: string, comment: string): void {
  mkdirSync(dirname(keyPath), { recursive: true });
  execFileSync("ssh-keygen", ["-t", "ed25519", "-C", comment, "-f", keyPath, "-N", "", "-q"], {
    stdio: "inherit",
  });
}

function configureGitSigning(pubPath: string, repo: string | null): void {
  const git = (...args: string[]) =>
    execFileSync("git", repo ? ["-C", repo, "config", ...args] : ["config", "--global", ...args], {
      stdio: "inherit",
    });
  if (repo)
    execFileSync("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  git("gpg.format", "ssh");
  git("user.signingkey", pubPath);
  git("commit.gpgsign", "true");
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
  createKey(keyPath, comment);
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
  configureGitSigning(pubPath, global ? null : repo);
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

/** The --pr and --contract flags shared by deposit, reclaim and waive. */
function depositTarget(flags: ReturnType<typeof parseFlags>["flags"]) {
  const prKey = requireStringFlag(flags, "pr");
  // The contract rejects a malformed key, so catch it before paying the fee.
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

/** The --agent flag: deposits are keyed by PR and agent token. */
function agentTokenFlag(flags: ReturnType<typeof parseFlags>["flags"]): string {
  const agentToken = requireStringFlag(flags, "agent");
  if (!/^\d+$/.test(agentToken)) {
    throw new Error(`Invalid --agent "${agentToken}", expected the agent's registry token id`);
  }
  return agentToken;
}

async function cmdReclaim(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const agentWallet = loadWalletFile(resolvePath(requireStringFlag(flags, "wallet")));
  const { prKey, contract } = depositTarget(flags);
  const agentToken = agentTokenFlag(flags);
  console.log(
    `Reclaiming the deposit for ${prKey}, agent ${agentToken}, from <${contract.index},${contract.subindex}>...`,
  );
  const { txHash } = await submitReclaim({ contract, agentWallet, prKey, agentToken });
  console.log(`txHash:   ${txHash}`);
  console.log(`explorer: https://ccdexplorer.io/testnet/transaction/${txHash}`);
  return 0;
}

async function cmdWaive(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const wallet = loadWalletFile(resolvePath(requireStringFlag(flags, "wallet")));
  const { prKey, contract } = depositTarget(flags);
  const agentToken = agentTokenFlag(flags);
  console.log(
    `Handing the deposit for ${prKey}, agent ${agentToken}, back to the account that paid it, from <${contract.index},${contract.subindex}>...`,
  );
  const { txHash } = await submitWaive({ contract, wallet, prKey, agentToken });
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
  const agentToken = agentTokenFlag(flags);
  const forfeitTo = getStringFlag(flags, "forfeit-to") ?? null;
  // The account is fixed on chain for good, so it has to be the one the repo itself names.
  const repo = prKey.slice(0, prKey.indexOf("#"));
  await checkForfeitTo(repo, forfeitTo, githubDeps(process.env.GH_TOKEN).policyFile);
  const sponsorPath = getStringFlag(flags, "sponsor-wallet") ?? process.env.SPONSOR_WALLET_EXPORT;
  const sponsor = sponsorPath
    ? new SponsorService(loadWalletFile(resolvePath(sponsorPath)), { depositContract: contract })
    : undefined;
  if (!sponsor) {
    console.warn("No --sponsor-wallet (or SPONSOR_WALLET_EXPORT): the agent account pays the fee.");
  }
  const agentWallet = loadWalletFile(walletPath);
  console.log(`Depositing ${amount} CCD for ${prKey} into <${index},${subindex}>...`);
  console.log(
    forfeitTo
      ? `If it is forfeited, it goes to ${forfeitTo}.`
      : `${repo} names no maintainer account, so it can only be released or reclaimed.`,
  );
  const { txHash } = await submitDeposit({
    contract,
    agentWallet,
    prKey,
    agentToken,
    forfeitTo,
    amountCcd: amount,
    sponsor,
  });
  console.log(`txHash:   ${txHash}`);
  console.log(`explorer: https://ccdexplorer.io/testnet/transaction/${txHash}`);
  return 0;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
  rl.close();
  return answer.trim();
}

async function cmdSetup(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const walletFlag = getStringFlag(flags, "wallet") ?? (await ask("Owner wallet export file: "));
  const walletPath = resolvePath(walletFlag);
  if (!existsSync(walletPath)) {
    throw new Error(
      `no wallet file at ${walletPath}. Make one with: pnpm wallet:import <account address> ${walletFlag}`,
    );
  }
  const wallet = loadWalletFile(walletPath);
  const keyPath = resolvePath(getStringFlag(flags, "key") ?? DEFAULT_KEY_PATH);
  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;
  const bylineUrl = getStringFlag(flags, "byline") ?? process.env.BYLINE_URL ?? DEFAULT_BYLINE_URL;
  const registry = new RegistryClient({ ...TESTNET, namespace });
  const repoFlag = getStringFlag(flags, "repo");
  const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
  const pubKey = () => parseOpenSshEd25519PrivateKey(readFileSync(keyPath, "utf8")).publicKeyHex;

  console.log(`Setting up an agent owned by ${wallet.address}, hosted by ${bylineUrl}`);
  const result = await runSetup(
    {
      account: wallet.address,
      bylineUrl,
      repo: repoFlag === undefined ? undefined : resolvePath(repoFlag),
      details: {
        name: getStringFlag(flags, "name"),
        description: getStringFlag(flags, "description"),
        githubLogin: getStringFlag(flags, "github"),
      },
    },
    {
      log: (line) => console.log(line),
      ask,
      ensureKey: () => {
        const created = !existsSync(keyPath);
        if (created) createKey(keyPath, "byline-agent");
        return { pubKeyHex: pubKey(), created };
      },
      ownerOfKey: (k) => registry.ownerOfKey(k),
      agentByKey: (k) => registry.agentByKey(k),
      bind: async () => ({
        txHash: (await bindKeyOnChain({ keyPath, wallet, namespace })).tx.txHash,
      }),
      register: async () => ({
        txHash: (await registerAgentOnChain({ wallet, pubKeyHex: pubKey(), namespace, registry }))
          .tx.txHash,
      }),
      buildCard: async (d) => {
        const card = await buildAgentCardJson({
          ...d,
          ownerAccount: wallet.address,
          agentWallet: wallet.address,
          namespace,
          pubKeyHex: pubKey(),
        });
        return { json: card.card_json, sha256: sha256(card.card_json) };
      },
      pin: (tokenId, agentUri, metadataHashHex) =>
        repinAgentUriOnChain({ wallet, tokenId, agentUri, metadataHashHex }),
      servedCardSha: async (uri) => {
        const res = await fetch(uri).catch(() => null);
        return res?.ok ? sha256(Buffer.from(await res.arrayBuffer())) : null;
      },
      uploadCard: async (pubKeyHex, cardJson) => {
        const res = await fetch(`${bylineUrl.replace(/\/$/, "")}/api/cards`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pubKeyHex, cardJson }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(`Byline did not take the card: ${body.error ?? res.status}`);
        }
      },
      gitSetup: (repo) => configureGitSigning(`${keyPath}.pub`, resolvePath(repo)),
      checkBadge: (badge) => registry.checkBadge(badge),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    },
  );
  console.log(`\nDone. Agent token ${result.tokenId}, badge ${result.badge}.`);
  return result.badgeValid ? 0 : 1;
}

const DEFAULT_DEPOSIT_CONTRACT = "13265,0";

async function cmdMcp(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const namespace = getStringFlag(flags, "namespace") ?? DEFAULT_CIS8_NAMESPACE;
  const registry = new RegistryClient({ ...TESTNET, namespace });
  const bylineUrl = (
    getStringFlag(flags, "byline") ??
    process.env.BYLINE_URL ??
    DEFAULT_BYLINE_URL
  ).replace(/\/$/, "");
  const walletPath = getStringFlag(flags, "wallet");
  const agentWallet = walletPath ? loadWalletFile(resolvePath(walletPath)) : undefined;
  const sponsorPath = getStringFlag(flags, "sponsor-wallet") ?? process.env.SPONSOR_WALLET_EXPORT;
  const contracts = (
    getStringFlag(flags, "contract") ??
    process.env.DEPOSIT_CONTRACT ??
    DEFAULT_DEPOSIT_CONTRACT
  ).split(/\s+/);
  const maxDepositCcd = Number(getStringFlag(flags, "max-deposit") ?? "10");
  if (!Number.isFinite(maxDepositCcd) || maxDepositCcd < 0) {
    throw new Error(`Invalid --max-deposit "${maxDepositCcd}"`);
  }

  // Reports have their own cap, apart from deposits: by default 0.1 EUDemo and no CCD at all.
  const payCaps = parseCaps(getStringFlag(flags, "max-pay") ?? "0.1 EUDemo");
  const maxReports = Number(getStringFlag(flags, "max-reports") ?? DEFAULT_MAX_REPORTS);
  if (!Number.isInteger(maxReports) || maxReports < 0) {
    throw new Error(`Invalid --max-reports "${maxReports}"`);
  }
  const anchors = new ConcordiumAnchorer(null);

  const tools = bylineTools(
    {
      pubKeyHex: resolvePubKeyHex(flags),
      bylineUrl,
      githubLogin: getStringFlag(flags, "github"),
      maxDepositCcd,
      contracts,
      appSlug: getStringFlag(flags, "app") ?? DEFAULT_APP_SLUG,
      canPay: Boolean(agentWallet),
      walletAddress: agentWallet?.address,
      maxReports,
    },
    {
      ownerOfKey: (k) => registry.ownerOfKey(k),
      agentByKey: (k) => registry.agentByKey(k),
      checkBadge: (b) => registry.checkBadge(b),
      byline: async (path) => {
        const res = await fetch(`${bylineUrl}${path}`);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Byline answered ${res.status} for ${path}`);
        return res.json();
      },
      ...githubDeps(process.env.GH_TOKEN),
      buyStanding: (badge) => {
        if (!agentWallet) throw new Error("no wallet");
        return buyStanding(bylineUrl, badge, payCaps, {
          fetch,
          decimalsOf: chainDecimals,
          scheme: walletScheme(agentWallet),
          readAnchor: (tx) => anchors.readWithSender(tx),
        });
      },
      deposit: async (prKey, amountCcd, contractRaw, terms) => {
        if (!agentWallet) throw new Error("no wallet");
        const [index, subindex] = contractRaw.split(",").map(Number) as [number, number];
        const contract = { index, subindex };
        const sponsor = sponsorPath
          ? new SponsorService(loadWalletFile(resolvePath(sponsorPath)), {
              depositContract: contract,
            })
          : undefined;
        return submitDeposit({ contract, agentWallet, prKey, amountCcd, sponsor, ...terms });
      },
    },
  );
  await serveMcp(tools);
  // The server runs until the client closes stdin.
  await new Promise<void>((resolve) => process.stdin.on("close", resolve));
  return 0;
}

/** Buys an agent's signed standing from Byline over x402 and checks it. */
async function cmdStanding(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv);
  const badge = positional[0];
  if (!badge)
    throw new Error('Usage: byline standing <badge> --wallet <export> [--max-pay "0.1 EUDemo"]');
  const wallet = loadWalletFile(resolvePath(requireStringFlag(flags, "wallet")));
  const bylineUrl = getStringFlag(flags, "byline") ?? process.env.BYLINE_URL ?? DEFAULT_BYLINE_URL;
  const caps = parseCaps(getStringFlag(flags, "max-pay") ?? "0.1 EUDemo, 1 CCD");
  console.log(
    `Buying the standing of ${badge} from ${bylineUrl}, paying from ${wallet.address}...`,
  );
  const anchors = new ConcordiumAnchorer(null);
  const { report, verification, paid } = await buyStanding(bylineUrl, badge, caps, {
    fetch,
    decimalsOf: chainDecimals,
    scheme: walletScheme(wallet),
    readAnchor: (tx) => anchors.readWithSender(tx),
  });
  console.log(`Paid ${paid.amount} to ${paid.payTo}`);
  console.log(`  tx https://ccdexplorer.io/testnet/transaction/${paid.txHash}`);
  console.log("record:", JSON.stringify(report.record));
  console.log("owner ID proof:", report.ownerProof.status);
  printChecks(verification.checks);
  const out = resolvePath(getStringFlag(flags, "out") ?? `standing-${badge}.json`);
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `Saved the signed report to ${out}. Check it any time with: byline verify-report ${out}`,
  );
  return verification.ok ? 0 : 1;
}

/**
 * Checks a saved report against the key and anchor account Byline publishes, or the ones given
 * with --key and --anchor-account. --chain also reads every anchor back from Concordium.
 */
async function cmdVerifyReport(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, new Set(["chain"]));
  const file = positional[0];
  if (!file) {
    throw new Error(
      "Usage: byline verify-report <file> [--key <hex>] [--anchor-account <address>] [--chain]",
    );
  }
  const report = JSON.parse(readFileSync(resolvePath(file), "utf8"));
  let key = getStringFlag(flags, "key");
  let anchorAccount = getStringFlag(flags, "anchor-account");
  if (!key || !anchorAccount) {
    const bylineUrl =
      getStringFlag(flags, "byline") ?? process.env.BYLINE_URL ?? DEFAULT_BYLINE_URL;
    const published = await fetchIssuerKeys(bylineUrl).catch(() => ({
      publicKey: undefined,
      anchorAccount: undefined,
    }));
    key ??= published.publicKey;
    anchorAccount ??= published.anchorAccount;
    if (!key) console.log(`  ${bylineUrl} publishes no report key; pass --key to pin one`);
  }
  const verification = verifyReport(report, key);
  if (getBoolFlag(flags, "chain") && verification.checks.every((c) => c.name !== "format")) {
    const anchors = new ConcordiumAnchorer(null);
    const check = await checkReportAnchors(report, anchorAccount, (tx) =>
      anchors.readWithSender(tx),
    );
    verification.checks.push(check);
    verification.ok = verification.ok && check.ok;
  }
  printChecks(verification.checks);
  console.log(verification.ok ? "Report checks out." : "Report does NOT check out.");
  return verification.ok ? 0 : 1;
}

function printChecks(checks: { name: string; ok: boolean; detail: string }[]): void {
  for (const c of checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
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
      case "setup":
        return await cmdSetup(rest);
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
      case "waive":
        return await cmdWaive(rest);
      case "status":
        return await cmdStatus(rest);
      case "mcp":
        return await cmdMcp(rest);
      case "standing":
        return await cmdStanding(rest);
      case "verify-report":
        return await cmdVerifyReport(rest);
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
