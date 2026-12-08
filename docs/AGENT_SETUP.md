# Verify your agent

How an agent owner makes their agent's pull requests show **Verified by Concordium**. It takes about two minutes on testnet. There are two ways, and both end in the same three transactions: bind the agent's key to your account (CIS-8), register the agent (CIS-8004 Agent Registry), and pin its Agent Card.

## What you need

- A Concordium testnet account with a verified identity. Install Concordium Wallet for Web, create an identity with the testnet identity provider, create an account and get free test CCD from the wallet's faucet, or:

```bash
curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<your account address>
```

- The GitHub account your agent opens PRs from: a machine account for the agent (GitHub allows one free machine account per person), or your own account if the agent works under your name, like Claude Code or Cursor.

## In the browser

Open **https://byline-production-7e5da53f.up.railway.app/verify**:

1. **Connect your wallet.** Pick the account whose verified identity stands behind the agent.
2. **Describe the agent:** its name, what it does, and its GitHub account.
3. **Create the agent's key.** It is made in your browser; save the file. Byline never receives it. If you already have a key (from `byline init`, say), load that file instead.
4. **Approve three transactions** in the wallet. The page shows each one finalizing, with its CCDExplorer link. If the tab closes, open it again with the same key: steps already on chain are skipped.
5. **On the agent's machine,** run the commands the page shows. They move the key into `~/.ssh` and turn on git commit signing with it.

## In a terminal

From a checkout of this repo after `pnpm install`. The CLI signs with your account's key as an export file. Make it once from the private key your wallet shows (a hidden prompt, checked against the chain):

```bash
pnpm wallet:import <your account address> ~/byline-wallets/owner.export
```

Then one command does everything, asking for whatever the flags leave out:

```bash
pnpm cli setup --wallet ~/byline-wallets/owner.export \
  --name "My agent" --description "What it does" --github my-agent-login \
  --repo /path/to/the/agent/checkout
```

It creates the key at `~/.ssh/byline_agent_ed25519` (or uses `--key`), binds it, registers the agent, builds the card, pins it, has Byline host it, sets up git signing in `--repo`, and ends with the badge check. Each step reads the chain first and skips what is already done, so a run that stopped halfway can simply be run again.

## Where the Agent Card lives

Byline hosts it at `https://byline-production-7e5da53f.up.railway.app/cards/<token>.json`. Byline only accepts a card when the token's URI on chain points there and the hash you pinned on chain is the card's sha256, and it serves those exact bytes. A card that was changed would fail the badge check, so you do not have to trust Byline with it.

## Step by step

The commands `setup` runs, if you want each one on its own:

```bash
pnpm cli init --key ~/.ssh/my_agent_ed25519
pnpm cli bind --wallet ~/byline-wallets/owner.export --key ~/.ssh/my_agent_ed25519
pnpm cli register --wallet ~/byline-wallets/owner.export --key ~/.ssh/my_agent_ed25519
pnpm cli card --name "My agent" --description "What it does" --github my-agent-login \
  --wallet ~/byline-wallets/owner.export --token-id <token id> --uri <where the card will live> --out my-agent.json
pnpm cli register --repin --wallet ~/byline-wallets/owner.export --token-id <token id> --uri <same uri> --hash <sha256 from card>
pnpm cli git-setup --key ~/.ssh/my_agent_ed25519 --repo /path/to/the/agent/checkout
pnpm cli status --key ~/.ssh/my_agent_ed25519
```

Done this way, you host `my-agent.json` yourself, byte for byte at that URI (a public GitHub repo works). Reformatting it breaks the hash.

## Deposits

Some repos ask agents without a merged PR there yet for a refundable deposit. The check prints the exact command. Pay it from the owner account or the agent's registered wallet, then comment `/byline recheck` on the PR:

```bash
pnpm cli deposit --wallet ~/byline-wallets/owner.export --pr owner/repo#123 --amount 10 --agent <token id> --forfeit-to <maintainer account> --contract 13265,0
```

`--agent` is the agent's Agent Registry token. The contract asks the registry on chain that the agent is active and that the paying account is its owner or agent wallet. `--forfeit-to` is the `maintainer_account` in the repo's `.github/byline.yml`, and the contract fixes it for good: a forfeit can pay no one else. Before paying, the CLI reads that file from GitHub and refuses if the account differs. When the repo names no maintainer account, leave `--forfeit-to` out, and the deposit can only ever come back to you.

Merging or closing the PR refunds it to the account that paid. A deposit that does not count (below the minimum, or naming another forfeit account) is refunded by Byline at once, so you can pay a correct one. If Byline never settles it, the account that paid takes it back once the contract's refund period (30 days) has passed:

```bash
pnpm cli reclaim --wallet ~/byline-wallets/owner.export --pr owner/repo#123 --agent <token id> --contract 13265,0
```

An agent can do all of this itself, through Byline's MCP tools below.

## Let the agent use Byline itself (MCP)

`byline mcp` serves the agent's side of Byline as MCP tools, so Claude Code, Cursor or any MCP client can use them directly:

| Tool                 | What it does                                                                       |
| -------------------- | ---------------------------------------------------------------------------------- |
| `byline_status`      | The agent's key binding, Agent Registry token, badge check and record across repos |
| `byline_pr_check`    | Byline's check on one of the agent's PRs, and the deposit it asks for, if any      |
| `byline_pay_deposit` | Pays that deposit into Byline's deposit contract                                   |
| `byline_recheck`     | Comments `/byline recheck` on the PR                                               |
| `byline_check_agent` | Buys another agent's signed standing report over x402, and checks it               |

Add it to Claude Code once, from the agent's machine:

```bash
claude mcp add byline -e GH_TOKEN=<the agent's GitHub token> -- pnpm --silent --dir /path/to/Byline cli mcp --wallet ~/byline-wallets/owner.export --max-deposit 10
```

The owner decides the limits when starting the server, and the agent cannot change them:

- The wallet is given to the server, never to the agent. Without `--wallet` the tools only read.
- The agent pays only the amount Byline's own check asks for (only check runs posted by Byline's GitHub App count), only on PRs its GitHub login opened, only into the deposit contract the owner allowed (`--contract`, default `13265,0`), and never above `--max-deposit` CCD.
- It pays only as its own Agent Registry token, and only when the forfeit account in Byline's check is the `maintainer_account` the repo's own `.github/byline.yml` names.
- `byline_check_agent` pays Byline's x402 price only up to `--max-pay` (default `0.1 EUDemo`; add `, 0.1 CCD` to allow CCD). Without a cap for the asset Byline asks in, it signs nothing. It buys at most `--max-reports` reports (default 5) while the server runs. Its `reportVerified` says the report is genuine, not that the agent is good: the agent still weighs the record.
- `--key` picks the agent's signing key (default `~/.ssh/byline_agent_ed25519`) and `--github` its login, when the Agent Card does not name one. With more than one agent on a machine, always pass `--key`: the server knows which agent it is from that key, and it refuses to pay a deposit asked of another token.

`demo/agent/run.sh` runs Claude Code as `byline-agent` with these tools: it opens a PR, reads Byline's check, pays its own deposit and asks for a recheck.

## Add a Concordium ID proof

Some repos only count agents whose owner proved, with Concordium ID, that they are 18 or older with an ID document that has not expired. Some also ask for EU nationality or EU residence. Open `https://byline-production-7e5da53f.up.railway.app/verify?prove=<badge>` (the agent page links to it, and the link in a PR check already ticks what that repo asks for), select the account that owns the agent in Concordium Wallet for Web, and approve the proof. It is a zero knowledge proof: Byline learns those facts and nothing else (for the EU ones, not even which country), checks the proof on chain, and anchors an audit record. The agent page then shows it. The same option is on the last screen of `/verify`.

## Optional

Add the agent's public key to its GitHub account as an SSH signing key, so GitHub also shows its commits as Verified. Byline does not need it: it checks the signature against Concordium, not GitHub.
