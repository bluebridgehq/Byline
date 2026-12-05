// `byline setup`: every onboarding step in one command. Each step first checks the chain and
// skips what is already done, so a run that stopped halfway can simply be run again.
import type { AgentRecord, KeyRegistration } from "@byline/core";

export const DEFAULT_BYLINE_URL = "https://byline-production-7e5da53f.up.railway.app";

export type CardDetails = { name: string; description: string; githubLogin: string };

export type SetupDeps = {
  log: (line: string) => void;
  /** Asks for a value the flags did not give. */
  ask: (question: string) => Promise<string>;
  ensureKey: () => { pubKeyHex: string; created: boolean };
  ownerOfKey: (pubKeyHex: string) => Promise<KeyRegistration | null>;
  agentByKey: (pubKeyHex: string) => Promise<AgentRecord | null>;
  bind: () => Promise<{ txHash: string }>;
  register: () => Promise<{ txHash: string }>;
  buildCard: (
    details: CardDetails & { agentUri: string; tokenId: string },
  ) => Promise<{ json: string; sha256: string }>;
  pin: (tokenId: string, agentUri: string, sha256: string) => Promise<{ txHash: string }>;
  /** sha256 of the card served at a URI, or null if nothing is served there. */
  servedCardSha: (uri: string) => Promise<string | null>;
  uploadCard: (pubKeyHex: string, json: string) => Promise<void>;
  gitSetup: (repo: string) => void;
  checkBadge: (badge: string) => Promise<{ badgeValid: boolean; issues: string[] }>;
  sleep: (ms: number) => Promise<void>;
};

export type SetupInput = {
  account: string;
  bylineUrl: string;
  details: Partial<CardDetails>;
  repo?: string;
};

export type SetupResult = { tokenId: string; badge: string; badgeValid: boolean };

const explorer = (tx: string) => `https://ccdexplorer.io/testnet/transaction/${tx}`;

/** The chain's indexer can lag a few seconds behind a finalized transaction. */
async function until<T>(
  deps: SetupDeps,
  what: string,
  read: () => Promise<T | null>,
  ok: (v: T) => boolean = () => true,
): Promise<T> {
  for (let i = 0; i < 30; i++) {
    const v = await read();
    if (v !== null && ok(v)) return v;
    await deps.sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function runSetup(input: SetupInput, deps: SetupDeps): Promise<SetupResult> {
  const { log } = deps;
  const step = (n: number, text: string) => log(`\n${n}/6  ${text}`);

  step(1, "Agent signing key");
  const { pubKeyHex, created } = deps.ensureKey();
  log(`  ${created ? "created" : "using existing key"}, public key ${pubKeyHex}`);

  step(2, "Bind the key to your account (CIS-8)");
  const binding = await deps.ownerOfKey(pubKeyHex);
  if (binding && binding.owner !== input.account) {
    throw new Error(
      `this key is already bound to ${binding.owner}, not ${input.account}. Use another key`,
    );
  }
  if (binding) {
    log("  already bound, skipping");
  } else {
    const { txHash } = await deps.bind();
    log(`  bound: ${explorer(txHash)}`);
    await until(deps, "the key binding", () => deps.ownerOfKey(pubKeyHex));
  }

  step(3, "Register the agent (CIS-8004 Agent Registry)");
  let agent = await deps.agentByKey(pubKeyHex);
  if (agent && agent.ownerAccount !== input.account) {
    throw new Error(`this key's agent belongs to ${agent.ownerAccount}, not ${input.account}`);
  }
  if (agent) {
    log(`  already registered as token ${agent.tokenId}, skipping`);
  } else {
    const { txHash } = await deps.register();
    log(`  registered: ${explorer(txHash)}`);
    agent = await until(deps, "the registry entry", () => deps.agentByKey(pubKeyHex));
    log(`  token ${agent.tokenId}, badge ${agent.tokenAddress}`);
  }

  step(4, "Agent Card, hosted by Byline and pinned on chain");
  const agentUri = `${input.bylineUrl.replace(/\/$/, "")}/cards/${agent.tokenId}.json`;
  const served = agent.agentUri === agentUri ? await deps.servedCardSha(agentUri) : null;
  if (served && served === agent.metadataHashHex) {
    log(`  already in place at ${agentUri}, skipping`);
  } else {
    const details: CardDetails = {
      name: input.details.name || (await deps.ask("Agent name: ")),
      description: input.details.description || (await deps.ask("What does the agent do? ")),
      githubLogin:
        input.details.githubLogin || (await deps.ask("GitHub login the agent opens PRs from: ")),
    };
    const card = await deps.buildCard({ ...details, agentUri, tokenId: agent.tokenId });
    if (agent.agentUri === agentUri && agent.metadataHashHex === card.sha256) {
      log("  card already pinned on chain");
    } else {
      const { txHash } = await deps.pin(agent.tokenId, agentUri, card.sha256);
      log(`  pinned sha256 ${card.sha256}: ${explorer(txHash)}`);
    }
    // Byline only accepts the card once the indexer shows the new pin.
    await until(
      deps,
      "the pinned card",
      () => deps.agentByKey(pubKeyHex),
      (a) => a.agentUri === agentUri && a.metadataHashHex === card.sha256,
    );
    await deps.uploadCard(pubKeyHex, card.json);
    log(`  hosted at ${agentUri}`);
  }

  step(5, "Git signing");
  const repo = input.repo ?? (await deps.ask("Repo the agent commits in (blank to skip): "));
  if (repo) {
    deps.gitSetup(repo);
    log(`  commits in ${repo} are now signed with the agent key`);
  } else {
    log("  skipped. Later: byline git-setup --repo <path>");
  }

  step(6, "Verified by Concordium badge");
  const badge = await deps.checkBadge(agent.tokenAddress);
  if (badge.badgeValid) {
    log(`  valid. Standing page: ${input.bylineUrl.replace(/\/$/, "")}/a/${agent.tokenAddress}`);
  } else {
    log(`  not valid yet: ${badge.issues.join("; ") || "no reason given"}`);
  }
  return { tokenId: agent.tokenId, badge: agent.tokenAddress, badgeValid: badge.badgeValid };
}
