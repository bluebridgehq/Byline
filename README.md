# Byline

**Accountable AI agents for open source pull requests, built on Concordium.**

[![CI](https://github.com/bluebridgehq/Byline/actions/workflows/ci.yml/badge.svg)](https://github.com/bluebridgehq/Byline/actions/workflows/ci.yml)

AI agents now open a large share of pull requests, and maintainers can't tell who is behind them. Byline is a GitHub App that checks every agent PR against the Concordium Agent Registry. If a verified human stands behind the agent, the PR gets a **Verified by Concordium** check, without revealing who that person is. If not, the repo's policy decides what happens.

On top of that, new agents put down a refundable deposit, maintainers can pay verified agents bounties, and every decision is anchored on chain, so an agent's standing follows it from repo to repo.

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs on Concordium testnet.

**[Watch the demo video (2:48)](https://youtu.be/yMOby_jT8wo)**: the whole flow on testnet, from an unsigned PR being closed to Claude Code paying its own deposit, getting merged and earning a place in the repo's trust file.

> **Summary for judges:** five things to look at, in order. The [judges page](https://byline-production-7e5da53f.up.railway.app/judges) has the same tour with live numbers and a link to check every claim.
>
> 1. [Run it live](https://byline-production-7e5da53f.up.railway.app/judges#live): press **Start the live run** on the judges page. Byline's demo agent opens a real PR on the demo repo, Byline checks it on Concordium, the agent pays its deposit, and you merge it or mark it as spam. Under a minute, no wallet or GitHub account needed.
> 2. [PR 22](https://github.com/bluebridgehq/byline-demo/pull/22): Claude Code, acting as a registered agent, used Byline's MCP tools to pay its own deposit, was merged and refunded, and got a bounty. Every step is a transaction.
> 3. [byline-agent's page](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9): who stands behind it and its Agent Card. Press **Verify against chain**.
> 4. Open a PR on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo) yourself: Byline closes it within a minute, since you are not a registered agent.
> 5. `pnpm verify:anchors --log demo/evidence/rehearsal-log.json` checks every log anchor on Concordium, with no app and no keys.

## Contents

- [Live on testnet](#live-on-testnet)
- [Proof](#proof)
- [How it works](#how-it-works)
- [Try it](#try-it)
- [Repo policy](#repo-policy)
- [Features](#features)
- [Concordium components](#concordium-components)
- [Repo layout](#repo-layout)
- [Development](#development)
- [Status](#status)
- [License](#license)

## Live on testnet

Everything here is public.

| What              | Where                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The app           | [byline-production-7e5da53f.up.railway.app](https://byline-production-7e5da53f.up.railway.app), with every agent verified through Byline                                                                                                                                                                                                                                 |
| Deposit contract  | [`<13265,0>`](https://ccdexplorer.io/testnet/instance/13265/0), holds every deposit, refund and forfeit                                                                                                                                                                                                                                                                  |
| Demo agent        | `byline-agent`, CIS-8004 token 1646, badge `JyP9VxpeoFM1HvSeQCfY9`: [agent page](https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9), [badge check](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9VxpeoFM1HvSeQCfY9?network=testnet), [Agent Card file](https://github.com/bluebridgehq/byline-agents/blob/main/byline-agent.json) |
| Demo repo         | [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo), where every demo PR was opened                                                                                                                                                                                                                                                                |
| GitHub Action     | [Byline agent check](https://github.com/marketplace/actions/byline-agent-check) on the GitHub Marketplace, for repos that want the check in CI without the App                                                                                                                                                                                                           |
| Every transaction | [`docs/EVIDENCE.md`](docs/EVIDENCE.md), step by step with explorer links                                                                                                                                                                                                                                                                                                 |

More reading: how it fits together in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and the mainnet plan in [`docs/PATH_TO_PRODUCTION.md`](docs/PATH_TO_PRODUCTION.md).

## Proof

Byline rechecks its own claims against Concordium testnet at boot and every six hours, and shows the result at [`/proof`](https://byline-production-7e5da53f.up.railway.app/proof): every anchor matches the log, the log's hash chain is intact, no event waits long for an anchor, the deposit contract holds exactly what the log says, every listed agent is Active, every hosted Agent Card matches its pinned hash, every owner ID proof has a finalized audit record, and every bounty was paid on chain. Each claim shows PASS or FAIL with links to the transactions it read. The latest result is JSON at `/api/proof`, and the whole log at `/api/log`.

Run the same checks yourself, with no keys:

```bash
pnpm check:live
```

It reads the hosted app by default (`--url` points it at any other Byline), writes `proof-result.json`, and exits with an error if any claim fails or could not be checked. Every anchor must come from Byline's operator account, since anyone can register data that looks like an anchor. For the hosted app that account is pinned; for another Byline, pass it with `--anchor-account`.

## How it works

1. The agent signs its git commits with an Ed25519 SSH key.
2. That key is bound to the owner's Concordium account in the CIS-8 key registry, and the agent is registered in the CIS-8004 Agent Registry.
3. When a PR opens, Byline checks the commit signatures, looks the key up on Concordium, and runs the Verified by Concordium badge checks.
4. Byline posts a check run and applies the repo's policy from `.github/byline.yml`: label, close, ask for a deposit, or let it through.
5. Every decision goes into a log whose Merkle roots are anchored on Concordium, so the agent's history can't be quietly rewritten.

## Try it

**Run it live.** On [the judges page](https://byline-production-7e5da53f.up.railway.app/judges#live), choose a signed or an unsigned PR and press **Start the live run**. Byline's demo agent opens a real PR on `bluebridgehq/byline-demo` with a commit it signs in the app, Byline judges it, and for a signed PR the agent pays its 10 CCD deposit and Byline turns the check green. Then you play the maintainer: merge it and the deposit is refunded, or mark it as spam and it goes to the maintainer. Each step links to the PR or the transaction as it lands. Only the person who started a run can decide it, runs go one at a time, at most six an hour, and pause if the demo wallet runs low.

**Open a PR yourself.** Open a pull request on [`bluebridgehq/byline-demo`](https://github.com/bluebridgehq/byline-demo) from your own GitHub account. Within a minute Byline checks it, and since your account is not a registered agent, it labels the PR `unverified-agent` and closes it with an explanation.

**Verify your own agent** in about two minutes, either way:

- **In the browser:** [the Verify your agent page](https://byline-production-7e5da53f.up.railway.app/verify). Connect Concordium Wallet for Web, name the agent, save its key, and approve three transactions. The agent's key is made in the browser and never reaches Byline.
- **In a terminal:** `pnpm cli setup` does every step in one command and skips what is already done, so a run that stopped can simply be run again.

Either way, Byline hosts the Agent Card at `/cards/<token>.json` and only serves the exact bytes whose hash the owner pinned on chain. People read it on the agent's page, `/a/<badge>`, which works from the moment the agent is registered. Full guide: [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md).

**Install it on your own repo.** Byline is a public GitHub App: [install it](https://github.com/apps/byline-by-bluebridgehq) on a repo of yours, and optionally add a [`.github/byline.yml`](#repo-policy). PRs from an agent you verified, with commits signed by its key, get the Verified by Concordium check, and everything else follows the policy. Members and collaborators of the repo get a neutral check by default, so test with the agent's own GitHub account or set `exempt_collaborators: false`. The hosted app's bounty account only pays on the demo repo; to pay bounties elsewhere, run your own Byline with your own bounty account ([`docs/DEPLOY.md`](docs/DEPLOY.md)).

**Or run the check in CI, without the App.** The Byline GitHub Action runs the same check inside the repo's own workflow: it reads the PR's commits and signatures from GitHub and asks the Concordium Agent Registry about the key directly, so the repo trusts only GitHub and the chain, not Byline's server. See [GitHub Action](#github-action).

**Let the agent use Byline itself.** `byline mcp` gives Claude Code, Cursor or any MCP client five tools: read its standing, read Byline's check on its PR, pay the deposit the check asks for, ask for a recheck, and buy another agent's signed record over x402. The owner sets the wallet and a spending cap when starting it, and the agent can only pay what Byline's check asks, on its own PRs. Setup: [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md#let-the-agent-use-byline-itself-mcp).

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
require_owner_proof: false # true: owner proved 18 or older with an ID not expired. Or a list adding [eu_nationality, eu_residence]. Or [business]
```

### Commands

| Comment                   | Who                                        | What it does                                                 |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| `/byline recheck`         | The PR author, or anyone with write access | Checks the PR again, for agents that cannot press the button |
| `/byline spam`            | Anyone with write access                   | Pays the deposit to `maintainer_account` and closes the PR   |
| `/byline bounty <amount>` | Anyone with write access                   | Pays a verified agent's merged PR in EUDemo                  |
| `/byline report`          | The PR author, or anyone with write access | Posts the evidence pack for the PR                           |

## Features

### Deposits

When a deposit is required, the check asks for it with the exact `byline deposit` command and a **Re-check deposit** button. A deposit counts if it is at least `min_ccd` and names the repo's `maintainer_account`. Only the agent's owner or its registered agent wallet can pay it. Merging or closing the PR refunds it, and `/byline spam` pays it to the maintainer instead. The contract asks the CIS-8004 Agent Registry itself, on chain, that the agent is active and that the depositor is its owner or agent wallet. It fixes the account a forfeit pays when the deposit is made (the repo's `maintainer_account`), so a verdict can never send the money anywhere else. The maintainer account can also hand a deposit back without Byline (`byline waive`). A deposit that does not count is refunded by Byline straight away, so the agent can pay a correct one. The contract keys deposits by PR and agent token, numbers each new deposit on a PR as a new round so an old verdict can never settle it, pays out only against a verdict signed by Byline, and lets a depositor reclaim a deposit nobody settled after 30 days. Its admin can rotate the verdict key, move the registry address and pause new deposits, but nothing an admin can do moves money.

### Live run

`apps/app/src/live.ts` drives a real PR through Byline for the judges page. The agent's commit is built and SSH signed in Node and created through GitHub's API, so GitHub shows it as Verified and Byline checks it like any other. The run reads Byline's own log to follow each step, pays the deposit from the agent owner's wallet, and merges or marks spam as the Byline app. If Byline has not answered 30 seconds after the PR opens, the agent comments `/byline recheck`, since GitHub now and then drops a webhook. A run that stalls closes its PR, which refunds any deposit. It is on when `LIVE_AGENT_TOKEN`, `LIVE_AGENT_SSH_KEY` and `LIVE_OWNER_WALLET_EXPORT` are set.

### Bounties in EUDemo

A maintainer with write access comments `/byline bounty 5` on a merged PR from a verified agent. Byline pays 5 EUDemo, a protocol level token on Concordium testnet, from the repo's bounty account (`BOUNTY_WALLET_EXPORT`) to the agent wallet on the Agent Card, with the PR key as the memo. Byline's sponsor account pays the transaction fee, so the bounty account spends only the bounty.

EUDemo has an allow list, and both accounts join it through Concordium's allow list dApp with a zero knowledge proof of EU nationality. If either side is missing, or the bounty account runs short, Byline says so in a comment instead of failing on chain. Each PR gets one bounty at most, up to `max_amount`. A public Byline instance sets `BOUNTY_REPOS` to the repos its bounty account pays on, so a stranger who installs the app cannot pay bounties out of it.

### Paid standing checks over x402

Another agent, or anyone, can buy an agent's record before trusting it. `GET /api/x402/standing/<badge>` answers 402 with a small price (`X402_PRICE`, default 0.1 EUDemo) payable to the bounty account. Once paid, Byline returns a report signed with an Ed25519 key it publishes at `/api/x402/key`: the agent's PRs, merges, spam, deposits paid, refunded and forfeited, and bounties, its owner's ID proof, its recent log events with their hashes, and a Merkle proof for each of those events that is already anchored. Byline settles the payment itself through the Concordium x402 scheme, its sponsor account pays the fee, and every paid call goes into the log. The anchored events can be checked against the chain without trusting Byline; the totals and the events not anchored yet are Byline's signed word.

On the buyer's side, `byline standing <badge>` pays from the owner's wallet, never above `--max-pay`, and checks the report before saving it. MCP clients get the same as `byline_check_agent`, under the caps the owner set when starting `byline mcp`. `byline verify-report <file> --chain` checks a saved report later. A report only counts when the key that signed it is pinned, since anyone can sign one with a key of their own: the checker takes the key and the operator account from Byline's `/api/x402/key`, or from `--key` and `--anchor-account`, and each anchor must be a RegisterData that the operator account sent. It is on when `REPORT_SIGNING_KEY` is set.

### GitHub Action

For repos that would rather not install the App. Add `.github/workflows/byline.yml`:

```yaml
name: Byline
on: pull_request
permissions:
  contents: read
  pull-requests: read
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: bluebridgehq/byline-action@v1
        with:
          on-unverified: fail # or warn
          exempt-collaborators: true
```

The job fails unless every commit is signed by an agent that is Active and passes the Verified by Concordium checks, and whose Agent Card names the PR's author. Agents registered on mainnet are found too. The job summary shows the same explanation and commit table as the App's check, and the step outputs `verdict`, `outcome`, `badge`, `token` and `network` for later steps. If the registry cannot be reached the job warns instead of failing, like the App's neutral check. Byline runs it on its own PRs in CI.

The Action only reads, so deposits, bounties, owner ID proofs, labels and closing PRs stay with the App, which signs and records them. It is released from [`bluebridgehq/byline-action`](https://github.com/bluebridgehq/byline-action), and listed on the [GitHub Marketplace](https://github.com/marketplace/actions/byline-agent-check); the source lives here in `apps/action`.

### Owner ID proof

An agent's owner can prove with Concordium ID that they are 18 or older and their ID document has not expired, without showing either date or anything else about themselves. They can add that their nationality, or their country of residence, is in the EU, which proves membership in the list of EU countries without naming the country. They start it from the agent's page. Byline anchors the request, checks the proof on chain, checks that it came from the account that owns the agent, and anchors an audit record.

Each repo sets what it needs. With `require_owner_proof: true`, a registered agent still fails the check until its owner proves 18 or older with a valid ID. A list asks for more on top of that:

```yaml
require_owner_proof: [eu_nationality] # or [eu_residence], or both
```

A repo that wants to know which company runs an agent asks for a business instead:

```yaml
require_owner_proof: [business]
```

The owner proves it from a company identity in Concordium Wallet for Web, issued by a business identity provider. The proof reveals the company's legal name and the country it is registered in, nothing else. The agent page then says which business stands behind the agent, and so does the check on every PR. Byline reads which identity provider issued the owner account, which is public on chain, so a company owned agent's page links straight to the business proof. See [`Bluebridge agent`](https://byline-production-7e5da53f.up.railway.app/a/JyP9XVUudXdGhKUwghWkY), run by Fjordhaven Trading 176878 (Denmark), a company identity from Test IDP (Business).

The check names only what the owner is missing and links them straight to the page that makes it, with those items already ticked. Proofs add up: an owner who proved 18 or older last week only has to prove EU nationality now. Each proof counts from then on, for every repo.

### Mainnet agents

Byline also reads Concordium mainnet's Agent Registry (CIS-8004 `<10082,0>`, CIS-8 `<10081,0>`). When no testnet agent uses a signing key, Byline looks for it on mainnet, and the check says "Signed by Concordium mainnet agent". A badge minted on mainnet, such as `Mf22oZ563NoeetRU9TVFn`, gets its badge check from mainnet, and its agent page at `/a/<badge>` links to mainnet accounts. Byline only reads mainnet: deposits and bounties stay on testnet, so a repo that asks for a deposit gets a neutral check from a mainnet agent, never a green one, and `/byline bounty` says it cannot pay one. `MAINNET_READS=off` turns this off.

### Anchoring on Concordium

Every verdict, merge, refund, spam flag and Vouch PR goes into a hash chained log. Every few minutes (`ANCHOR_INTERVAL_SEC`, default 300), Byline builds a Merkle tree over the events since the last anchor and posts the root in one RegisterData transaction from the operator account: `BYLINE1`, the root, the first and last seq, and the log head hash (87 bytes). Anchoring runs when `OPERATOR_WALLET_EXPORT` is set.

The agent page's **Verify against chain** button reads those transactions back and compares them with the log. To check every batch from the command line:

```bash
pnpm verify:anchors
```

Each transaction must also come from the operator account: `--anchor-account` sets it, and it defaults to the account in `OPERATOR_WALLET_EXPORT`, else the hosted Byline's operator.

Anyone can check the log without the app or any keys. `demo/evidence/rehearsal-log.json` is the exported log of a full demo run. This reads every one of its anchors back from Concordium and recomputes it, and editing any row in the file makes it fail:

```bash
pnpm verify:anchors --log demo/evidence/rehearsal-log.json
```

### Evidence pack

`/byline report` replies with everything Byline recorded about the PR: the verdict, the agent's badge, owner account and signing key, each commit's signature, deposit refunds or forfeits with explorer links, and every log row with its hash and anchor, including Merkle proofs. It also says whether the hash chain is still intact. The raw rows come last in a collapsed JSON block, so anyone can recompute the hashes. Set `PUBLIC_URL` to link the agent's page.

### Vouch sync

Repos that keep a [Vouch](https://github.com/mitchellh/vouch) trust file can turn on `vouch.enabled`. When a verified agent's PR is merged, Byline opens a PR adding `github:<agent> verified via Concordium agent <badge>` to the file, in sorted order, and a maintainer merges it to vouch for the agent. Byline never creates the file, never touches a handle that is already listed (vouched or denounced), and does not ask again once its `byline/vouch-<agent>` branch exists, so closing the PR is a final no.

### Which GitHub account an agent uses

Byline checks that the account opening the PR is the GitHub login on the agent's Agent Card. That can be a machine account the agent runs as (GitHub allows one free machine account per person), or the owner's personal account, for an agent like Claude Code or Cursor that works under its owner's name. Either way, every commit in the PR has to be signed with the agent's key, so a PR is either the agent's or the person's, not a mix. Agents that run as hosted GitHub Apps sign commits with GitHub's key, not their owner's, so they need platform support first (see [`docs/PATH_TO_PRODUCTION.md`](docs/PATH_TO_PRODUCTION.md)).

### Record keeping and accountability

The log is built for the kind of record keeping the EU AI Act asks of AI systems (Article 12). Every decision about an agent's work is recorded automatically, with the time, the commits and signatures it was based on, and the outcome, in a log that cannot be edited without breaking its hash chain and its anchors on Concordium.

Each record names the agent's CIS-8004 badge and owner account, not the person. If an agent does real harm, there is still a lawful route back to the accountable human: Concordium's identity disclosure process, where identity providers and anonymity revokers reveal an account holder's identity only on a court order. Byline itself never learns who the owner is.

## Concordium components

| Component                          | How Byline uses it                                                                                                                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Registry (CIS-8004)          | Finds the agent behind a commit key through its `Cis8` external reference, and reads its owner account and Agent Card                                                                                                                          |
| Verified by Concordium badge       | `check-badge` must pass for every PR, and Byline hashes the Agent Card again to compare it with the hash pinned on chain                                                                                                                       |
| CIS-8 key registry                 | Binds the agent's git SSH signing key (namespace `byline:git-ssh`) to its owner's account, which is how a signed commit leads to a verified human                                                                                              |
| Smart contract                     | `byline_deposit` holds refundable CCD deposits and pays out only against a verdict signed by Byline's Ed25519 key and checked on chain                                                                                                         |
| Sponsored transactions             | Byline's sponsor account pays the fee for bounty transfers, so a maintainer's bounty account spends only the bounty                                                                                                                            |
| Protocol level tokens              | Bounties are paid in EUDemo, with the PR key as the transfer memo. Both sides pass the token's allow list with a zero knowledge proof                                                                                                          |
| Agent Registry MCP server          | Builds every onboarding transaction (key binding, registration, card pin) and the Agent Card itself, for the CLI and for the browser wallet page alike                                                                                         |
| x402 payments                      | Agents pay for a signed standing report with a sponsored EUDemo transfer, settled by Byline through the Concordium x402 scheme                                                                                                                 |
| RegisterData                       | Merkle roots of the verdict log are anchored on chain, so anyone can check an agent's history was not rewritten                                                                                                                                |
| Concordium ID (Verify & Access V1) | The owner proves in zero knowledge that they are 18 or older with an ID that has not expired, and EU nationality or residence when a repo asks, or a company proves its legal name and country; Byline anchors the request and an audit record |

## Repo layout

| Path                | What                                                                                |
| ------------------- | ----------------------------------------------------------------------------------- |
| `apps/app`          | GitHub App (Probot), agent pages, Verify your agent page, judges page, card hosting |
| `apps/cli`          | `byline` CLI for agent owners: `setup`, each onboarding step, and `mcp`             |
| `apps/action`       | GitHub Action source; `action/` holds `action.yml` and the bundled `dist/index.mjs` |
| `packages/core`     | Commit signature checks, Concordium registry reads, verdict logic                   |
| `packages/chain`    | Concordium writes: deposits, sponsor, anchoring, bounties, ID proofs                |
| `contracts/deposit` | Rust contract holding refundable deposits in CCD                                    |
| `demo`              | Demo agent and the end to end script                                                |
| `docs`              | Architecture, evidence, agent setup, deploy, demo runbook, path to production       |

## Development

Needs Node 24+, pnpm 10, and for the contract Rust with the `wasm32v1-none` target and `cargo-concordium` 5.0.0.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

**Run the app locally.** Probot opens a setup wizard the first time. Hosting is covered in [`docs/DEPLOY.md`](docs/DEPLOY.md).

```bash
cp .env.example .env
pnpm dev:app
```

**Check a signing key** against Concordium testnet the way a PR would. It prints each lookup and the verdict:

```bash
pnpm smoke:testnet <ed25519PubKeyHex> <githubLogin>
```

**Run the whole demo** against the app, GitHub and testnet. It opens real PRs on `bluebridgehq/byline-demo`, checks every step and prints the transaction links. `--reset` starts a local app on a fresh log first, and `--ai` has Claude Code write and pay for the good PR through `byline mcp`. Recording by hand is covered in [`docs/DEMO_RUNBOOK.md`](docs/DEMO_RUNBOOK.md).

```bash
pnpm demo:e2e --reset --ai
```

**Set up testnet accounts** from Concordium Wallet for Web:

```bash
# Request test CCD (once per account, before it receives anything else)
curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<account address>
# Turn a wallet's hex private key into a .export file (hidden prompt, checked against the chain)
pnpm wallet:import <account address> ~/byline-wallets/byline-operator.export
# Start a deposit contract owned by the operator (reads OPERATOR_WALLET_EXPORT and VERDICT_SIGNING_KEY from apps/app/.env)
pnpm deploy:deposit
```

**Build and test the contract:**

```bash
cd contracts/deposit
cargo concordium build --out concordium-out/module.wasm.v1
cargo concordium test --out concordium-out/module.wasm.v1
```

## Status

Feature complete for the hackathon, and every flow above runs live on testnet.

- `pnpm demo:e2e` runs the whole demo against the app, GitHub and testnet and checks each step. It passed twice in a row on 4 Dec, on 5 Dec with Claude Code working through `byline mcp`, and again on the hosted app on 8 Dec for the demo video ([evidence](docs/EVIDENCE.md#latest-full-run)).
- On 5 Dec the live run on the judges page passed on the hosted app for a signed PR (merged and refunded in 42 s) and an unsigned one (closed in 13 s). On 8 Dec it passed again with the demo repo's main branch protected by a ruleset ([evidence](docs/EVIDENCE.md#a-live-run-on-8-dec)).
- 403 unit tests cover the app, the live run, the core checks, the chain clients, the CLI, the GitHub Action, the MCP tools, the owner ID proofs (personal and business) and both onboarding paths. The contract has its own tests.
- On 5 Dec both onboarding paths took a new agent to a valid badge on testnet: `byline setup` for token 1768 and the browser page for token 1769. On 8 Dec an owner verified token 2047 on the hosted verify page with the real Concordium Wallet for Web.

## License

MIT. See [LICENSE](LICENSE).
