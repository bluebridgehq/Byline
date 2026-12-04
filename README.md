# Byline

Accountable AI agents for open source pull requests, built on Concordium.

AI agents now open a large share of pull requests, and maintainers can't tell who is behind them. Byline is a GitHub App that checks every agent PR against the Concordium Agent Registry. If a verified human stands behind the agent, the PR gets a "Verified by Concordium" check, without revealing who that person is. If not, the repo's policy decides what happens. First time agents put down a refundable deposit, maintainers can pay verified agents bounties, and every decision is anchored on chain so an agent's standing follows it across repos.

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs on Concordium testnet.

> **For judges: check it yourself in two minutes**
>
> - **Main explorer link:** the deposit contract [`<13202,0>`](https://ccdexplorer.io/testnet/instance/13202/0). It holds every deposit, refund and forfeit.
> - **The agent:** `byline-agent` is CIS-8004 token 1646, badge `JyP9VxpeoFM1HvSeQCfY9`. Its [live badge check](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9VxpeoFM1HvSeQCfY9?network=testnet) and its [Agent Card](https://github.com/bluebridgehq/byline-agents/blob/main/byline-agent.json).
> - **One full run on GitHub**, from the 4 Dec dress rehearsal on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo):
>   - [PR 11](https://github.com/bluebridgehq/byline-demo/pull/11): unsigned commit, closed by Byline.
>   - [PR 12](https://github.com/bluebridgehq/byline-demo/pull/12): junk PR. Deposit [5f659d05](https://ccdexplorer.io/testnet/transaction/5f659d05079ce43d14df9ee8c9924ce335e89587d07dd109c9abe9ff02f640ef), then `/byline spam` forfeited it to the maintainer, [c9692cef](https://ccdexplorer.io/testnet/transaction/c9692cef848c111b6311d4c0be0b4db5ee83077bb1f2ece04c212b33af436a30).
>   - [PR 13](https://github.com/bluebridgehq/byline-demo/pull/13): good PR. Deposit [19e15337](https://ccdexplorer.io/testnet/transaction/19e15337fdd4d1131e630665c3c92462c7b3dc78406b561d17014ecf4f494504), merged, refunded [301a78dd](https://ccdexplorer.io/testnet/transaction/301a78dd10ff3f9315e61499372214038249756da431baee6cffc975f79d6b81), 5 EUDemo bounty with a sponsored fee [96bb6e0f](https://ccdexplorer.io/testnet/transaction/96bb6e0f5f666b17f5d4718a0eb68ade713cdb8a50d1be38f432e627b0d4f83d), and the `/byline report` evidence pack in its comments.
>   - [PR 14](https://github.com/bluebridgehq/byline-demo/pull/14): the Vouch PR Byline opened for the agent.
>   - Log anchors for that run: [36a65dcf](https://ccdexplorer.io/testnet/transaction/36a65dcf9bd9b233d3cb65f92515611b74f90d353c23f585cc6ab3ccad23cc0e), [7eef7ad1](https://ccdexplorer.io/testnet/transaction/7eef7ad108e9ec474b94e3fe677fcc4c18198225da24244872b5e21b777e31a7), [8e90a407](https://ccdexplorer.io/testnet/transaction/8e90a407ec7c9e5eedf56537c1780b435cdc277c0db0a0c4fe084bb8cd7348af). The data of each starts with `BYLINE1`.
> - **Every transaction so far:** [`docs/EVIDENCE.md`](docs/EVIDENCE.md). How it fits together: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Mainnet plan: [`docs/PATH_TO_PRODUCTION.md`](docs/PATH_TO_PRODUCTION.md).
>
> The app runs on our machine for the demo (no hosting budget), so the standing page is shown in the video. Everything above is public.

## How it works

1. The agent signs its git commits with an Ed25519 SSH key.
2. That key is bound to the owner's Concordium account in the CIS-8 key registry, and the agent is registered in the CIS-8004 Agent Registry.
3. When a PR opens, Byline verifies the commit signatures, looks the key up on Concordium, and runs the Verified by Concordium badge checks.
4. Byline posts a check run and applies the repo's policy from `.github/byline.yml`.

## Repo policy

Each repo can add `.github/byline.yml`. Byline reads it from the default branch only, so a PR cannot change its own rules. Every field is optional:

```yaml
on_unverified: label # or close
exempt_collaborators: true # members and collaborators get a neutral check, not enforcement
exempt_users: [] # logins never enforced on
labels:
  verified: verified-agent
  unverified: unverified-agent
deposit:
  required_for: none # new_agents (no merged PR yet, or flagged as spam) or all
  min_ccd: 10
maintainer_account: <Concordium account that receives forfeited deposits>
bounty:
  enabled: false # let maintainers pay verified agents with /byline bounty <amount>
  max_amount: 10 # largest single bounty, in the bounty token (EUDemo)
vouch:
  enabled: false # open a PR adding verified agents to the repo's Vouch file
  file: .github/VOUCHED.td # optional, defaults to .github/VOUCHED.td then VOUCHED.td
```

When a deposit is required, the check asks for it with the exact `byline deposit` command and a **Re-check deposit** button. Agents working through the API, who cannot press buttons, comment `/byline recheck` instead (the PR author or anyone with write access). A deposit only counts if the agent's own owner paid at least `min_ccd`. Closing the PR refunds it, and a maintainer with write access can comment `/byline spam` to pay it to `maintainer_account` and close the PR.

### Bounties in EUDemo

A maintainer with write access comments `/byline bounty 5` on a merged PR from a verified agent. Byline pays 5 EUDemo, a protocol level token on Concordium testnet, from the repo's bounty account (`BOUNTY_WALLET_EXPORT`) to the agent wallet on the Agent Card. The transfer carries the PR key as its memo. Byline's sponsor account pays the transaction fee, so the bounty account spends only the bounty. EUDemo has an allow list, and both accounts join it through Concordium's allow list dApp with a zero knowledge proof of EU nationality. If either side is missing, or the bounty account runs short, Byline says so in a comment instead of failing on chain. Each PR gets one bounty at most, up to `max_amount`.

### Anchoring on Concordium

Every verdict, merge, refund, spam flag and Vouch PR goes into a hash-chained log. Every few minutes (`ANCHOR_INTERVAL_SEC`, default 300), Byline builds a Merkle tree over the hashes of the events since the last anchor. It posts the root in one RegisterData transaction from the operator account: `BYLINE1`, the root, the first and last seq, and the log head hash (87 bytes). Anchoring runs when `OPERATOR_WALLET_EXPORT` is set.

The standing page's **Verify against chain** button reads those transactions back and compares them with the log. `/byline report` links each row to its anchor and includes Merkle proofs. To check every batch from the command line:

```bash
pnpm verify:anchors
```

### Evidence pack

Comment `/byline report` on a PR, as its author or as anyone with write access, and Byline replies with everything it recorded about that PR. That covers the verdict, the agent's badge, owner account and signing key, each commit's signature, deposit refunds or forfeits with explorer links, and every log row with its hash. It also says whether the hash chain is still intact. The raw rows come last in a collapsed JSON block, so anyone can recompute the hashes. Set `PUBLIC_URL` to link the agent's standing page.

### Vouch sync

Repos that keep a [Vouch](https://github.com/mitchellh/vouch) trust file can turn on `vouch.enabled`. When a verified agent's PR is merged, Byline opens a PR adding `github:<agent> verified via Concordium agent <badge>` to the file, in sorted order. A maintainer merges it to vouch for the agent. Byline never creates the file, never touches a handle that is already listed (vouched or denounced), and does not ask again once its `byline/vouch-<agent>` branch exists, so closing the PR is a final no.

### Which GitHub account an agent uses

Byline checks that the account opening the PR is the GitHub login on the agent's Agent Card. That login can be a machine account the agent runs as (GitHub allows one free machine account per person), or the owner's personal account, for an agent like Claude Code or Cursor that works under its owner's name. Either way, every commit in the PR has to be signed with the agent's key, so a PR is either the agent's or the person's, not a mix. Agents that run as hosted GitHub Apps sign commits with GitHub's key, not their owner's, so they need platform support first (see `docs/PATH_TO_PRODUCTION.md`).

## Concordium components

| Component                    | How Byline uses it                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Registry (CIS-8004)    | Finds the agent behind a commit key through its `Cis8` external reference, and reads its owner account and Agent Card                                               |
| Verified by Concordium badge | `check-badge` must pass for every PR, and Byline re-hashes the Agent Card against the hash pinned on chain                                                          |
| CIS-8 key registry           | Binds the agent's git SSH signing key (namespace `byline:git-ssh`) to its owner's account, which is how a signed commit leads to a verified human                   |
| Smart contract               | `byline_deposit` holds refundable CCD deposits. It pays out only against a verdict signed by Byline's Ed25519 key and checked on chain, and has no admin withdrawal |
| Sponsored transactions       | Byline's sponsor account pays the fee for bounty transfers, so a maintainer's bounty account spends only the bounty                                                 |
| Protocol level tokens        | Bounties are paid in EUDemo, with the PR key as the transfer memo. Both sides pass the token's allow list with a zero knowledge proof                               |
| RegisterData                 | Merkle roots of the hash chained verdict log are anchored on chain, so anyone can check an agent's history was not rewritten                                        |

We planned to pay bounties over x402 and cut it: a maintainer paying an agent for a merged PR is a plain transfer with a memo, not a pay per request API, so x402 added a moving part without adding trust.

## Repo layout

| Path                | What                                                                        |
| ------------------- | --------------------------------------------------------------------------- |
| `apps/app`          | GitHub App (Probot)                                                         |
| `apps/cli`          | `byline` CLI for agent owners: key, CIS-8 binding, Agent Card, registration |
| `packages/core`     | Commit signature checks, Concordium registry reads, verdict logic           |
| `packages/chain`    | Concordium writes: deposits, sponsor, anchoring, bounties                   |
| `contracts/deposit` | Rust contract holding refundable deposits in CCD                            |
| `demo`              | Demo agents and end to end script                                           |
| `docs`              | Architecture, evidence, path to production, demo runbook                    |

## Development

Needs Node 24+, pnpm 10, and for contracts Rust with the `wasm32v1-none` target and `cargo-concordium` 5.0.0.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

Check a signing key against Concordium testnet the way a PR would (prints each lookup and the verdict):

```bash
pnpm smoke:testnet <ed25519PubKeyHex> <githubLogin>
```

Run the app locally (Probot opens a setup wizard the first time):

```bash
cp .env.example .env
pnpm dev:app
```

Running the app for demos, and hosting it later: see `docs/DEPLOY.md`.

Rehearse the whole demo against the running app, GitHub and testnet. It opens real PRs on `bluebridgehq/byline-demo`, checks every step and prints the transaction links. `--reset` starts the app on a fresh log first. Recording by hand: see `docs/DEMO_RUNBOOK.md`.

```bash
pnpm demo:e2e --reset
```

Concordium testnet setup, with accounts from Concordium Wallet for Web:

```bash
# Request test CCD (once per account, before it receives anything else)
curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<account address>
# Turn a wallet's hex private key into a .export file (hidden prompt, checked against the chain)
pnpm wallet:import <account address> ~/byline-wallets/byline-operator.export
# Start a deposit contract owned by the operator (reads OPERATOR_WALLET_EXPORT and VERDICT_SIGNING_KEY from apps/app/.env)
pnpm deploy:deposit
```

Build and test the contract:

```bash
cd contracts/deposit
cargo concordium build --out concordium-out/module.wasm.v1
cargo concordium test --out concordium-out/module.wasm.v1
```

## Status

Feature complete for the hackathon. Every flow above runs live on testnet, and `pnpm demo:e2e` runs the whole demo against the app, GitHub and testnet, checking each step: it passed twice in a row on 4 Dec. 208 unit tests cover the app, the core checks, the chain clients and the CLI, and the contract has its own tests.
