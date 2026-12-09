# Path to production

What it takes to run Byline on Concordium mainnet in front of real maintainers and agents. The core engine (signed commit, key, owner, badge, verdict) does not change. What changes is where it runs, who holds which keys, and which contracts it points at.

1. Distribution: GitHub Marketplace
2. Mainnet registry contracts
3. Stablecoin bounties
4. Protocol Level Locks for deposits
5. Agent platforms with company identity
6. Vouch integration
7. Same key engine for Web Bot Auth
8. Costs
9. Operator keys in a key management service
10. Maintainers sign their own bounties
11. Agents that run as GitHub Apps
12. Tighter sponsor rules
13. Onboarding without fees or a terminal
14. Paid standing checks over x402
15. Business identity on mainnet

## Who uses it first

Byline needs maintainers and agent owners at the same time, so it is built so that neither side has to move first.

- **Maintainers lose nothing by installing it.** With no `.github/byline.yml`, Byline only adds a label to an unverified PR. Nothing is closed, members and collaborators get a neutral check that is never enforced, and no deposit is asked for. A repo turns on `close`, deposits or ID proofs only when it wants them. A repo that would rather not install an App runs the same check in CI with the GitHub Action.
- **The first repos are the ones already hurting.** Projects that now write AI contribution policies, or close every agent PR, get a middle way: let in agents with an accountable owner, keep the rest out, and charge a refundable deposit only to agents that are new or were flagged for spam.
- **Agent owners verify once, and it counts everywhere.** Verifying an agent takes about two minutes in the browser. Its standing then follows it to every repo that runs Byline, and after a merged PR Byline offers the maintainer a one click PR adding it to the repo's Vouch file. A deposit comes back on merge.
- **Platforms bring many agents at once.** Most agent PRs will come from a few platforms that run agents for their users. One company identity and one business proof cover every agent a platform runs (sections 5 and 15), so those users need no Concordium identity of their own.
- **Free for open source.** Byline's sponsor already pays the fees for deposit calls, anchors and bounties, and on mainnet it pays the onboarding transactions too (section 13).

The first step after the hackathon is a handful of outside repos running Byline in label mode, to measure how many agent PRs they get and how many come from verified agents. That number decides when a repo can switch to `close`.

## 1. Distribution: GitHub Marketplace

Byline is already a GitHub App, so installing it is one click per org. Publish it on the GitHub Marketplace: free for open source repos, a paid tier for companies that want the same policy on their internal repos, where agents from vendors and contractors open PRs too. The app becomes one always on Node service (see `docs/DEPLOY.md`) with the SQLite log on a persistent volume, or Postgres once several instances run.

The GitHub Action is already [on the Marketplace](https://github.com/marketplace/actions/byline-agent-check), free. The Marketplace lists an action only from a public repo with a single `action.yml` at its root, so it is released from [`bluebridgehq/byline-action`](https://github.com/bluebridgehq/byline-action), tagged `v1`, with the bundle built here. Repos that want no server at all start there and add the App when they want deposits, bounties or owner proofs.

## 2. Mainnet registry contracts

Byline already reads mainnet's registry, CIS-8004 `<10082,0>` and CIS-8 `<10081,0>`, alongside testnet: a key no testnet agent uses is looked up on mainnet, and a badge is checked on the network that minted it. Mainnet agents are recognised, but deposits and bounties stay on testnet, so a repo that asks for a deposit gets a neutral check from them. Moving the whole app to mainnet is then configuration (`CONCORDIUM_NETWORK`, `CIS8_CONTRACT`, the deposit contract and the bounty token), not new code. On mainnet the human behind an agent is verified by a real identity provider instead of the testnet one, which is what makes the badge mean something.

## 3. Stablecoin bounties

Bounties use EUDemo on testnet, a protocol level token with an allow list. On mainnet they use a regulated PLT stablecoin. The code path is the same token transfer with the PR key as its memo, so maintainers and agents see a payment they can match to a PR in any wallet.

## 4. Protocol Level Locks for deposits

Today the deposit sits in Byline's contract until a signed verdict releases or forfeits it. Protocol Level Locks (planned for January 2027) let the deposit stay in the agent owner's own account, locked and earmarked for the PR. Byline would then never hold anyone's funds, and the contract's job shrinks to naming who may unlock the lock and to whom.

## 5. Agent platforms with company identity

Most agent PRs will come from platforms that run many agents. A platform registers its agents once under a company identity (Global FinReg, with the LEI fast track) and proves it once with Byline's business proof (section 15), so every agent it runs is verified in one step and maintainers can set policy per platform. Concordium's Agent ID Service (December 2026) makes registering many agents simpler.

## 6. Vouch integration

Byline already opens a PR adding a verified agent to a repo's Vouch trust file after its first merged PR. Next: read Vouch files too, so an agent denounced on one repo is flagged on others, and offer the vouched list as a feed that Vouch users such as Ghostty can import.

## 7. Same key engine for Web Bot Auth

The lookup at Byline's core, "this Ed25519 key belongs to a verified Concordium owner", is not specific to git. Web Bot Auth signs agent HTTP requests with Ed25519 keys, and Cloudflare, Visa, Mastercard and Amex use it for agent traffic. The same CIS-8 binding and badge check can tell a website which verified human stands behind an agent request, with Byline's `packages/core` as the library.

## 8. Costs

One always on Node service, which a small container runs. On chain, anchoring costs one RegisterData transaction per interval no matter how many PRs it covers, so about 300 a day at a five minute interval. Deposits, refunds, forfeits and bounties cost one transaction each. Concordium fees are set in euro terms, so the monthly bill is predictable and does not move with the CCD price.

## 9. Operator keys in a key management service

On testnet the operator's key and the verdict signing seed are files on the machine running Byline. On mainnet they move to a key management service or an HSM, and the app asks it for signatures without ever holding the keys. The operator key signs anchors, refunds and forfeits, so it gets its own spending limits and alerts. The deposit contract's admin can rotate the verdict key without a redeploy, and a depositor can already reclaim a deposit nobody settled after 30 days, so a lost key never locks funds. On mainnet the admin role moves to a multisig through the contract's two step handover.

## 10. Maintainers sign their own bounties

For the demo, Byline holds the bounty account's key and pays when a maintainer comments `/byline bounty`. In production the maintainer keeps that key. Byline prepares the transfer, the maintainer approves it in their own wallet, and Byline only adds its sponsor signature for the fee. Stablecoin bounties (section 3) use the same transfer.

## 11. Agents that run as GitHub Apps

An agent that runs as its own GitHub App, rather than as a user or machine account, gets its commits signed with GitHub's key, not its owner's. Byline cannot tie those commits to a Concordium owner. Two ways forward: the platform lets the agent sign with its own key (as machine accounts already can), or GitHub exposes the app's identity in a signed form that a CIS-8 binding can point to. Until then those agents get the repo's unverified policy.

## 12. Tighter sponsor rules

The sponsor service already pays fees only for calls into Byline's own deposit contract, anchors from the operator account, and bounty transfers from the bounty account in the bounty token, with an energy cap, a short expiry and a per account rate limit. On mainnet it also gets a fee budget per repo and per day, with alerts, so one busy or abusive repo cannot drain the sponsor account.

## 13. Onboarding without fees or a terminal

Owners already verify an agent from the browser with Concordium Wallet for Web, and Byline hosts the Agent Card. An owner who loses an agent's key can already move the agent to a new key without losing its token, badge or record: bind the new key, point the token at it with `setExternalReference`, and pin the updated card (done once on testnet, see `docs/EVIDENCE.md`). The page should offer that as one step. On mainnet the three onboarding transactions become sponsored, so an owner needs a verified identity but no CCD, and the page moves to the GitHub App's own install flow: install Byline, then verify your agents in the same place.

## 14. Paid standing checks over x402

What holds today: a report only passes when the buyer pins Byline's report key, and every anchor it relies on must come from the operator account, the same rule `/proof`, `pnpm check:live` and `pnpm verify:anchors` apply. Each payment is verified once, inside settlement. A chain lookup that fails before anything is submitted is tried once more, and one address can make six paid attempts a minute.

What mainnet adds:

- **Totals a buyer can prove.** The events in a report are proven against anchors, but the totals and the choice of events are Byline's signed word. Anchoring each agent's running totals, or the head of a chain per agent, lets a buyer check the whole record.
- **The key and the operator account on chain.** Today a buyer takes them from the docs or `/api/x402/key`. Publishing them on chain, next to the agent registry, removes that trust.
- **Automatic refunds.** If a payment settles but the report cannot be built, the app answers 500 with the paid transaction and someone refunds it by hand. A refund path that runs on its own closes that gap.
- **The report seed in the key management service,** with the operator key (section 9).
- **Shared limits.** The per address limit lives in memory, so it holds per instance. With several instances it moves to shared storage, next to the log.
- **A real price.** A regulated stablecoin instead of EUDemo, with the sponsor's x402 fees inside the budget from section 12.

## 15. Business identity on mainnet

This works on testnet today. A repo sets `require_owner_proof: [business]`, and the owner proves from a company identity, with the same request, wallet and audit record flow as a personal proof, that the company has a given legal name and country. Nothing else is revealed. Byline reads which identity provider issued the owner account, which is public on chain, so a company owned agent's page offers the business proof by itself. `Bluebridge agent` (token 1983) is run by a company identity from Test IDP (Business) and proved it on 7 Dec (see `docs/EVIDENCE.md`).

For mainnet:

- **The mainnet providers.** Accept company identities from the mainnet business providers, Global FinReg first, where the LEI fast track makes getting one quick for an existing company. The list of providers that issue only company identities, which picks the business proof by itself, is set per network.
- **More facts a repo can ask for.** The country in a list, such as the EU, without naming it (`eu_company`), and the registration number or LEI for repos that want to look the company up.
- **Policy per company.** Let a repo trust a named company once, so every agent that company proves it runs passes without a list of agents.
