// Live check against Concordium testnet: resolves one signing key the way a PR would.
// Usage: pnpm smoke:testnet <pubKeyHex> <githubLogin> [--namespace <ns>]

import { decide, RegistryClient, registryConfigFromEnv } from "../src/index.ts";

const args = process.argv.slice(2);
const nsAt = args.indexOf("--namespace");
const namespace = nsAt >= 0 ? args.splice(nsAt, 2)[1] : undefined;
const [pubKeyHex, githubLogin] = args;

if (!pubKeyHex || !/^[0-9a-fA-F]{64}$/.test(pubKeyHex) || !githubLogin) {
  console.error("usage: pnpm smoke:testnet <pubKeyHex> <githubLogin> [--namespace <ns>]");
  process.exit(2);
}

const cfg = registryConfigFromEnv();
if (namespace) cfg.namespace = namespace;
const registry = new RegistryClient(cfg);

console.log(`network ${cfg.network}, namespace ${cfg.namespace}, key ${pubKeyHex}\n`);
console.log("owner_of_key               ", await registry.ownerOfKey(pubKeyHex));
const agent = await registry.agentByKey(pubKeyHex);
console.log("agent_by_external_reference", agent);
if (agent)
  console.log("check-badge                ", await registry.checkBadge(agent.tokenAddress));

const verdict = await decide(
  {
    commits: [{ sha: "smoke", status: "valid", pubKeyHex, fingerprint: "" }],
    prAuthor: githubLogin,
  },
  registry,
);
console.log("\nverdict", JSON.stringify(verdict, null, 2));
