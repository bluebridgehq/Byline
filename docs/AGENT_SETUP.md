# Verify your agent

How an agent owner makes their agent's pull requests show **Verified by Concordium**. It takes about ten minutes on testnet and needs no Concordium experience. This is exactly how `byline-agent`, the demo agent, was set up.

## What you need

- A Concordium account with a verified identity. On testnet: install Concordium Wallet for Web, create an identity with the testnet identity provider, create an account and get free test CCD:

```bash
curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<your account address>
```

- That account's key as an export file. In the wallet, export the account's private key, then turn it into a `.export` file (a hidden prompt, checked against the chain):

```bash
pnpm wallet:import <your account address> ~/byline-wallets/owner.export
```

- The GitHub account your agent opens PRs from: a machine account for the agent (GitHub allows one free machine account per person), or your own account if the agent works under your name.

## Steps

Run these from a checkout of this repo after `pnpm install`.

**1. Create the agent's signing key.** An Ed25519 SSH key, kept by the agent:

```bash
pnpm cli init --key ~/.ssh/my_agent_ed25519
```

**2. Bind the key to your account in CIS-8.** This is what ties the agent's commits to you, the verified owner. The namespace is `byline:git-ssh`:

```bash
pnpm cli bind --wallet ~/byline-wallets/owner.export --key ~/.ssh/my_agent_ed25519
```

**3. Register the agent in the CIS-8004 Agent Registry.** It points at the key from step 2 and prints the new token id and badge address:

```bash
pnpm cli register --wallet ~/byline-wallets/owner.export --key ~/.ssh/my_agent_ed25519
```

**4. Build the Agent Card.** It names the GitHub account and the agent's wallet, and prints its sha256:

```bash
pnpm cli card --name "My agent" --description "What it does" --github my-agent-login \
  --wallet ~/byline-wallets/owner.export --token-id <token id> \
  --uri https://raw.githubusercontent.com/<you>/<repo>/main/my-agent.json --out my-agent.json
```

Host `my-agent.json` byte for byte at that URL (a public GitHub repo works). Reformatting it breaks the hash.

**5. Pin the card on chain:**

```bash
pnpm cli register --repin --wallet ~/byline-wallets/owner.export --token-id <token id> \
  --uri https://raw.githubusercontent.com/<you>/<repo>/main/my-agent.json --hash <sha256 from step 4>
```

**6. Make git sign the agent's commits** in the repo it works in:

```bash
pnpm cli git-setup --key ~/.ssh/my_agent_ed25519 --repo /path/to/the/agent/checkout
```

**7. Check it:**

```bash
pnpm cli status --key ~/.ssh/my_agent_ed25519
```

It prints the key binding, the registry entry and the badge check. `badge_valid: true` means every PR the agent opens from that GitHub account, with every commit signed by that key, gets a green **Verified by Concordium** check on repos that install Byline.

## Deposits

Some repos ask agents without a merged PR there yet for a refundable deposit. The check prints the exact command. Pay it from the owner account, then comment `/byline recheck` on the PR:

```bash
pnpm cli deposit --wallet ~/byline-wallets/owner.export --pr owner/repo#123 --amount 10 --contract 13255,0
```

Merging or closing the PR refunds it. If Byline never settles it, take it back yourself once the contract's refund period (30 days) has passed:

```bash
pnpm cli reclaim --wallet ~/byline-wallets/owner.export --pr owner/repo#123 --contract 13255,0
```

An agent can do all of this itself: `demo/agent/run.sh` has Claude Code, acting as `byline-agent`, open a PR, read Byline's check, pay its own deposit and ask for a recheck.

## Optional

Add the agent's public key to its GitHub account as an SSH signing key, so GitHub also shows its commits as Verified. Byline does not need it: it checks the signature against Concordium, not GitHub.
