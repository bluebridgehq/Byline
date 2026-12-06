// Agent owner onboarding, in the order an owner runs them. Each step is built in PLAN.md section 7.
export const COMMANDS = {
  setup: "Do every step below in one go, skipping what is already done (start here)",
  init: "Create an Ed25519 SSH signing key for the agent",
  bind: "Bind the key to your Concordium account in CIS-8 (namespace byline:git-ssh)",
  card: "Build the Agent Card (includes the agent's GitHub login) and print its sha256",
  register: "Register the agent in the CIS-8004 Agent Registry with a Cis8 external reference",
  "git-setup": "Configure git to sign commits with the agent key",
  deposit: "Pay the refundable deposit for a pull request",
  reclaim: "Take back a deposit nobody settled, once the contract's refund period has passed",
  waive: "As the repo's maintainer account, hand a held deposit back to the account that paid it",
  status: "Show the agent's key binding, registry entry and badge check",
  standing: "Buy an agent's signed standing from Byline over x402 and check it",
  "verify-report":
    "Check a saved standing report: signature, log hashes, Merkle proof (--chain: the anchor)",
  mcp: "Serve the agent's side of Byline as MCP tools for Claude Code, Cursor or any MCP client",
} as const;

export type Command = keyof typeof COMMANDS;

export const isCommand = (s: string | undefined): s is Command =>
  s !== undefined && Object.hasOwn(COMMANDS, s);

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length));
  const rows = Object.entries(COMMANDS).map(([c, d]) => `  ${c.padEnd(width)}  ${d}`);
  return ["Usage: byline <command> [options]", "", "Commands:", ...rows].join("\n");
}
