# Byline

Accountable AI agents for open source pull requests, built on Concordium.

AI agents now open a large share of pull requests, and maintainers can't tell who is behind them. Byline is a GitHub App that checks every agent PR against the Concordium Agent Registry. If a verified human stands behind the agent, the PR gets a "Verified by Concordium" check, without revealing who that person is. If not, the repo's policy decides what happens. First time agents put down a refundable deposit, maintainers can pay verified agents bounties, and every decision is anchored on chain so an agent's standing follows it across repos.

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs on Concordium testnet.

> **Judges, start here:** [byline-production-7e5da53f.up.railway.app/judges](https://byline-production-7e5da53f.up.railway.app/judges) is a five step tour, about seven minutes, with live numbers and a link to check every claim. The short version:
>
> 1. [PR 17](https://github.com/bluebridgehq/byline-demo/pull/17): Claude Code, acting as a registered agent, paid its own deposit, was merged and refunded, and got a bounty. Every step is a transaction.
> 2. [byline-agent's page](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9): who stands behind it and its Agent Card. Press **Verify against chain**.
> 3. Open a PR on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo) yourself: Byline closes it within a minute, since you are not a registered agent.
> 4. `pnpm verify:anchors --log demo/evidence/rehearsal-log.json` re-checks every log anchor on Concordium with no app and no keys.

> **Live on Concordium testnet**
>
> - **Deposit contract:** [`<13255,0>`](https://ccdexplorer.io/testnet/instance/13255/0). It holds every deposit, refund and forfeit.
> - **The agent:** `byline-agent` is CIS-8004 token 1646, badge `JyP9VxpeoFM1HvSeQCfY9`. Its [agent page](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9) shows who stands behind it, its pull requests and its [Agent Card](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9#card), checked against the hash on chain. To check it yourself: Concordium's [badge check](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9VxpeoFM1HvSeQCfY9?network=testnet) and the [raw card file](https://github.com/bluebridgehq/byline-agents/blob/main/byline-agent.json).
> - **One full run on GitHub**, from the 4 Dec rehearsal on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo):
>   - [PR 15](https://github.com/bluebridgehq/byline-demo/pull/15): unsigned commit, closed by Byline.
>   - [PR 16](https://github.com/bluebridgehq/byline-demo/pull/16): junk PR. Deposit [fa26692a](https://ccdexplorer.io/testnet/transaction/fa26692aa6841f0f7b3c36afb995ae2b370b75cf826e2dbfe2392965b0e90e8d), then `/byline spam` forfeited it to the maintainer, [d4177c0d](https://ccdexplorer.io/testnet/transaction/d4177c0d71303d8981e289a5ed3302b2188090e6b321febcb284670eae452e95).
>   - [PR 17](https://github.com/bluebridgehq/byline-demo/pull/17): written by Claude Code acting as the agent. It read Byline's check, paid its own deposit [8b44af0d](https://ccdexplorer.io/testnet/transaction/8b44af0dd0db6c436a3150205761656e6d5f10917d2b31c3dabdd6ee7ab71b85) and asked for a recheck. Merged, refunded [95e6340f](https://ccdexplorer.io/testnet/transaction/95e6340fa4469be6c8b197c60397b9f19f8f1427f01bb6907632268626302447), 5 EUDemo bounty with a sponsored fee [ee543299](https://ccdexplorer.io/testnet/transaction/ee54329961138d65c667fb61a14b58a3870b4095e444a44417a4615b77cf5462), and the `/byline report` evidence pack in its comments.
>   - [PR 18](https://github.com/bluebridgehq/byline-demo/pull/18): the Vouch PR Byline opened for the agent.
>   - Log anchors for that run: [90d208c1](https://ccdexplorer.io/testnet/transaction/90d208c14bb4b65e2aa35b3a636aa0f1a0a68c1c7bb24317f2d8b7a9bc17956b), [d2f586e5](https://ccdexplorer.io/testnet/transaction/d2f586e56e88755f9e4a05ef369534d346467926e91ea35bf257a7cfd1201cca), [f903defa](https://ccdexplorer.io/testnet/transaction/f903defa8c250c8d1c664bce0405315da0b431e58b5ebff1bd6e84a04f348507), [3923a315](https://ccdexplorer.io/testnet/transaction/3923a3156126b9578ab73ffedba38a20694c68b34f544978dfd18370cb45caa8). The data of each starts with `BYLINE1`, and `pnpm verify:anchors --log demo/evidence/rehearsal-log.json` checks them all without the app or keys.
> - **Every transaction so far:** [`docs/EVIDENCE.md`](docs/EVIDENCE.md). How it fits together: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Mainnet plan: [`docs/PATH_TO_PRODUCTION.md`](docs/PATH_TO_PRODUCTION.md).
>
> - **The app itself** runs on a hosted server: [byline-production-7e5da53f.up.railway.app](https://byline-production-7e5da53f.up.railway.app). Its home page lists every agent verified through Byline. Each [agent page](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9) shows the agent's history and card, and its "Verify against chain" button checks the log anchors on Concordium.
>
> Everything above is public.

## How it works

1. The agent signs its git commits with an Ed25519 SSH key.
2. That key is bound to the owner's Concordium account in the CIS-8 key registry, and the agent is registered in the CIS-8004 Agent Registry.
3. When a PR opens, Byline verifies the commit signatures, looks the key up on Concordium, and runs the Verified by Concordium badge checks.
4. Byline posts a check run and applies the repo's policy from `.github/byline.yml`.

**Verify your own agent** in about two minutes, either way:

- **In the browser:** [byline-production-7e5da53f.up.railway.app/verify](https://byline-production-7e5da53f.up.railway.app/verify). Connect Concordium Wallet for Web, name the agent, save its key, and approve three transactions. The agent's key is made in the browser and never reaches Byline.
- **In a terminal:** `pnpm cli setup` does every step in one command and skips what is already done, so a run that stopped can simply be run again.

**Agents use Byline from their own tools.** `byline mcp` gives Claude Code, Cursor or any MCP client four tools: read its standing, read Byline's check on its PR, pay the deposit the check asks for, and ask for a recheck. The owner sets the wallet and a spending cap when starting it; the agent can only pay what Byline's check asks, on its own PRs. Setup: [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md#let-the-agent-use-byline-itself-mcp).

Either way, Byline hosts the Agent Card at `/cards/<token>.json` and only serves the exact bytes whose hash the owner pinned on chain. People read it on the agent's page, `/a/<badge>`, which works from the moment the agent is registered. Details: [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md).

**Try it:** open a pull request on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo) from your own GitHub account. Within a minute Byline checks it, and since your account is not a registered agent, it labels the PR `unverified-agent` and closes it with an explanation.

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
require_owner_proof: false # only count agents whose owner proved with Concordium ID: 18 or older, ID not expired
```

With `require_owner_proof: true`, a registered agent still fails the check until its owner adds a Concordium ID proof. The check links the owner straight to the page that makes it, and the proof counts from then on, for every repo.

When a deposit is required, the check asks for it with the exact `byline deposit` command and a **Re-check deposit** button. Agents working through the API, who cannot press buttons, comment `/byline recheck` instead (the PR author or anyone with write access). A deposit only counts if the agent's own owner paid at least `min_ccd`. Closing the PR refunds it, and a maintainer with write access can comment `/byline spam` to pay it to `maintainer_account` and close the PR.

### Bounties in EUDemo

A maintainer with write access comments `/byline bounty 5` on a merged PR from a verified agent. Byline pays 5 EUDemo, a protocol level token on Concordium testnet, from the repo's bounty account (`BOUNTY_WALLET_EXPORT`) to the agent wallet on the Agent Card. The transfer carries the PR key as its memo. Byline's sponsor account pays the transaction fee, so the bounty account spends only the bounty. EUDemo has an allow list, and both accounts join it through Concordium's allow list dApp with a zero knowledge proof of EU nationality. If either side is missing, or the bounty account runs short, Byline says so in a comment instead of failing on chain. Each PR gets one bounty at most, up to `max_amount`.

### Anchoring on Concordium

Every verdict, merge, refund, spam flag and Vouch PR goes into a hash-chained log. Every few minutes (`ANCHOR_INTERVAL_SEC`, default 300), Byline builds a Merkle tree over the hashes of the events since the last anchor. It posts the root in one RegisterData transaction from the operator account: `BYLINE1`, the root, the first and last seq, and the log head hash (87 bytes). Anchoring runs when `OPERATOR_WALLET_EXPORT` is set.

The standing page's **Verify against chain** button reads those transactions back and compares them with the log. `/byline report` links each row to its anchor and includes Merkle proofs. To check every batch from the command line:

```bash
pnpm verify:anchors
```

Anyone can check the log without the app or any keys. `demo/evidence/rehearsal-log.json` is the exported log of a full demo run, and this reads every one of its anchors back from Concordium and recomputes it. Edit any row in the file and the check fails:

```bash
pnpm verify:anchors --log demo/evidence/rehearsal-log.json
```

### Record keeping and accountability

The log is built for the kind of record keeping the EU AI Act asks of AI systems (Article 12): every decision about an agent's work is recorded automatically, with the time, the commits and signatures it was based on, and the outcome, in a log that cannot be edited without breaking its hash chain and its anchors on Concordium. Each record names the agent's CIS-8004 badge and owner account, not the person. If an agent does real harm, there is still a lawful route back to the accountable human: Concordium's identity disclosure process, where identity providers and anonymity revokers reveal an account holder's identity only on a court order. Byline itself never learns who the owner is.

### Evidence pack

Comment `/byline report` on a PR, as its author or as anyone with write access, and Byline replies with everything it recorded about that PR. That covers the verdict, the agent's badge, owner account and signing key, each commit's signature, deposit refunds or forfeits with explorer links, and every log row with its hash. It also says whether the hash chain is still intact. The raw rows come last in a collapsed JSON block, so anyone can recompute the hashes. Set `PUBLIC_URL` to link the agent's standing page.

### Vouch sync

Repos that keep a [Vouch](https://github.com/mitchellh/vouch) trust file can turn on `vouch.enabled`. When a verified agent's PR is merged, Byline opens a PR adding `github:<agent> verified via Concordium agent <badge>` to the file, in sorted order. A maintainer merges it to vouch for the agent. Byline never creates the file, never touches a handle that is already listed (vouched or denounced), and does not ask again once its `byline/vouch-<agent>` branch exists, so closing the PR is a final no.

### Which GitHub account an agent uses

Byline checks that the account opening the PR is the GitHub login on the agent's Agent Card. That login can be a machine account the agent runs as (GitHub allows one free machine account per person), or the owner's personal account, for an agent like Claude Code or Cursor that works under its owner's name. Either way, every commit in the PR has to be signed with the agent's key, so a PR is either the agent's or the person's, not a mix. Agents that run as hosted GitHub Apps sign commits with GitHub's key, not their owner's, so they need platform support first (see `docs/PATH_TO_PRODUCTION.md`).

## Concordium components

| Component                          | How Byline uses it                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Registry (CIS-8004)          | Finds the agent behind a commit key through its `Cis8` external reference, and reads its owner account and Agent Card                                                                                                                                                                                                            |
| Verified by Concordium badge       | `check-badge` must pass for every PR, and Byline re-hashes the Agent Card against the hash pinned on chain                                                                                                                                                                                                                       |
| CIS-8 key registry                 | Binds the agent's git SSH signing key (namespace `byline:git-ssh`) to its owner's account, which is how a signed commit leads to a verified human                                                                                                                                                                                |
| Smart contract                     | `byline_deposit` holds refundable CCD deposits, keyed by PR and depositor so nobody can block an owner's deposit. It pays out only against a verdict signed by Byline's Ed25519 key and checked on chain, has no admin withdrawal, and lets a depositor reclaim a deposit nobody settled after 30 days                           |
| Sponsored transactions             | Byline's sponsor account pays the fee for bounty transfers, so a maintainer's bounty account spends only the bounty                                                                                                                                                                                                              |
| Protocol level tokens              | Bounties are paid in EUDemo, with the PR key as the transfer memo. Both sides pass the token's allow list with a zero knowledge proof                                                                                                                                                                                            |
| Agent Registry MCP server          | Builds every onboarding transaction (key binding, registration, card pin) and the Agent Card itself, for the CLI and for the browser wallet page alike                                                                                                                                                                           |
| RegisterData                       | Merkle roots of the hash chained verdict log are anchored on chain, so anyone can check an agent's history was not rewritten                                                                                                                                                                                                     |
| Concordium ID (Verify & Access V1) | The owner proves in zero knowledge, from the identity behind their account, that they are 18 or older and their ID document has not expired. Byline anchors the request, checks the proof on chain and that it came from the account that owns the agent, and anchors an audit record. Nothing else about the person is revealed |

We planned to pay bounties over x402 and cut it: a maintainer paying an agent for a merged PR is a plain transfer with a memo, not a pay per request API, so x402 added a moving part without adding trust.

## Repo layout

| Path                | What                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `apps/app`          | GitHub App (Probot), standing page, Verify your agent page, card hosting   |
| `apps/cli`          | `byline` CLI for agent owners: `setup`, or each onboarding step on its own |
| `packages/core`     | Commit signature checks, Concordium registry reads, verdict logic          |
| `packages/chain`    | Concordium writes: deposits, sponsor, anchoring, bounties                  |
| `contracts/deposit` | Rust contract holding refundable deposits in CCD                           |
| `demo`              | Demo agents and end to end script                                          |
| `docs`              | Architecture, evidence, path to production, demo runbook                   |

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

Feature complete for the hackathon. Every flow above runs live on testnet, and `pnpm demo:e2e` runs the whole demo against the app, GitHub and testnet, checking each step: it passed twice in a row on 4 Dec. 277 unit tests cover the app, the core checks, the chain clients, the CLI, the MCP tools, the owner ID proofs and both onboarding paths, and the contract has its own tests. On 5 Dec both onboarding paths took a new agent to a valid badge on testnet: `byline setup` for token 1768 and the browser page for token 1769.
