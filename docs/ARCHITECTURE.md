# Architecture

Byline is one Node service (a Probot GitHub App) plus a small Rust contract on Concordium. GitHub sends it webhooks. It reads the Concordium Agent Registry to decide who is behind a PR, writes a check run back to GitHub, and writes deposits, bounties and log anchors to Concordium.

```mermaid
flowchart LR
  subgraph GitHub
    PR[Agent PR, signed commits]
    CR[Check run, label, comment]
    VP[Vouch PR]
  end
  subgraph Byline app
    Q[Per PR queue]
    J[Judge: signatures, registry, policy]
    L[(Hash chained log, SQLite)]
    A[Anchorer]
    W[Home page, agent pages and API]
  end
  subgraph Concordium testnet
    C8[CIS-8 key registry]
    R[CIS-8004 Agent Registry and badge check]
    D[byline_deposit contract]
    T[EUDemo token]
    RD[RegisterData]
  end
  Card[Agent Card, hash pinned on chain]

  PR -->|"webhook"| Q --> J
  J -->|"owner_of_key"| C8
  J -->|"agent by Cis8 reference, check-badge"| R
  J -->|"fetch and hash"| Card
  J -->|"read deposit"| D
  J --> CR
  J --> L
  L --> A
  A -->|"Merkle root every few minutes"| RD
  L --> W
  J -->|"merge: release, spam: forfeit"| D
  J -->|"/byline bounty, fee sponsored"| T
  J -->|"merged"| VP
```

## Request flow

1. GitHub sends `pull_request` (opened, synchronize, reopened). Byline claims the delivery ID, so a redelivery never runs twice, answers GitHub at once and puts the work in that PR's queue. PRs run in parallel, events for one PR run in order.
2. The judge lists the PR's commits and checks every signature (below), then reads `.github/byline.yml` from the default branch, so a PR cannot change its own rules.
3. It writes the **Verified by Concordium** check run: success, action required (deposit needed), failure (unverified) or neutral (registry down, or an exempt collaborator). It adds the label, and for an unverified PR comments and, if the policy says so, closes it.
4. Every decision is appended to the log as a `verdict` event.
5. Comments drive the rest: `/byline recheck` (author or writer), `/byline spam`, `/byline bounty <amount>` (writers), `/byline report` (author or writer). Merging or closing the PR settles the deposit.

## How a PR is verified (`packages/core`)

For each distinct key that signed the PR's commits:

1. `owner_of_key` on CIS-8, namespace `byline:git-ssh`, key type `ed25519`
2. `agent_by_external_reference` on CIS-8004 with a `Cis8` reference to that key
3. Both must be Active and have the same owner (CIS-8004 does not follow CIS-8 revocations, so we recheck every time)
4. `/v1/check-badge/<badge>` must return `badge_valid: true`
5. Byline fetches the Agent Card itself, its SHA-256 must equal the on-chain `metadata_hash`
6. The card's GitHub login must equal the PR author

Any unsigned commit makes the whole PR `unsigned`. The one exception is a merge commit that GitHub itself made and signed, as the **Update branch** button does: it only brings the base branch in, so it is listed but not counted, and the PR still needs at least one commit signed by the agent. Any registry or card host failure gives `registry_unreachable`, never `verified`. Lookups are cached for 60s (15s for "not found"), failures are never cached. Every call passes `network: "testnet"` because the registry defaults to mainnet.

## GitHub Action (`apps/action`)

The same verification without the App. `runCheck` reads the `pull_request` event, lists the PR's commits through the GitHub API with the job token (no token is needed for a public repo), runs `checkCommit` and `decide` from `packages/core` against the testnet registry with mainnet reads, and explains the verdict with the same `reason` and `commitRow` the App uses. `main.ts` writes the job summary, the step outputs and one annotation, and fails the job on an enforced verdict unless `on-unverified: warn`. esbuild bundles it into `action/dist/index.mjs` (about 22 KB, no runtime dependencies), and CI fails if the committed bundle differs from a fresh build.

## Deposits

A repo can ask agents that have no merged PR yet (or that were flagged as spam) for a refundable CCD deposit. The deposit is locked in `byline_deposit` under the PR key, `owner/repo#number`, together with the agent's CIS-8004 token. Only the agent's owner or its registered agent wallet can deposit under that token, so nobody else can take the slot. A deposit counts if it is at least `min_ccd` and its forfeit account is the repo's `maintainer_account`. When a held deposit does not count, Byline refunds it at once and asks for a new one. Each deposit on the same PR and agent after a settled one is the next round, and a verdict names its round.

```mermaid
sequenceDiagram
  participant Ag as Agent owner
  participant GH as GitHub
  participant By as Byline
  participant D as byline_deposit
  Ag->>GH: opens PR (signed commits)
  By->>D: view_deposit(pr_key, owner)
  By->>GH: check: action required, with the exact byline deposit command
  Ag->>D: deposit(pr_key), 10 CCD
  Ag->>GH: /byline recheck (or the Re-check button)
  By->>D: view_deposit(pr_key, owner)
  By->>GH: check: success
  alt merged or closed
    By->>D: release(verdict, signature)
    D-->>Ag: refund
  else /byline spam by a maintainer
    By->>D: forfeit(verdict, signature)
    D-->>GH: 10 CCD to maintainer_account, PR closed
  end
```

The contract pays out only against a verdict signed by Byline's Ed25519 verdict key and verified on chain. The signed bytes bind the contract address, the action, the agent token, the round and the PR key, so a verdict cannot be replayed on another PR, agent, round, action or instance. A verdict carries no recipient: a release pays the depositor, and a forfeit pays the `forfeit_to` account fixed when the deposit was made, so even a stolen verdict key cannot redirect a deposit. At deposit time the contract checks the PR key format and asks the CIS-8004 Agent Registry, contract to contract, that the agent token exists, is active, and that the paying account is its owner or agent wallet. The forfeit account must exist on chain and cannot be the depositor, the owner or the agent wallet. The `forfeit_to` account can also hand a deposit back on its own with `waive`. The admin can rotate the verdict key, move the registry address, pause new deposits (settling held ones still works) and hand the admin role over in two steps. None of these moves money, and there is no upgrade, so not even Byline's operator can take a deposit any other way. And if Byline stops answering, or loses its verdict key, the depositor calls `reclaim` (`byline reclaim`) after the refund period set at deploy (30 days) and gets the deposit back, so funds are never locked for good.

## The log and anchoring

Every verdict, merge, refund, forfeit, bounty and Vouch PR is a row in SQLite. Each row's hash covers its seq, time, content and the previous row's hash, so editing any row breaks every hash after it. Every `ANCHOR_INTERVAL_SEC` the anchorer builds a Merkle tree (RFC 6962 style, leaves and inner nodes hashed apart) over the hashes of the new rows and posts one RegisterData transaction from the operator account: `BYLINE1`, the root, the first and last seq, and the head hash, 87 bytes in all.

Anyone with a row and its Merkle proof (both are in `/byline report`) can check it against the chain. The standing page's **Verify against chain** button and `pnpm verify:anchors` read every batch back from Concordium and recompute it.

## Storage

| Table        | Holds                                                          |
| ------------ | -------------------------------------------------------------- |
| `deliveries` | Webhook delivery IDs already handled                           |
| `events`     | The hash chained log                                           |
| `anchors`    | Each anchored batch: seq range, root, head hash, transaction   |
| `cards`      | Agent Cards Byline hosts, each with the sha256 pinned on chain |

Nothing else is stored. Registry answers are cached in memory only (agent profiles for five minutes).

## Trust

- **What Byline learns about the human:** nothing beyond an account address. The identity proof stays with Concordium's identity provider. Byline only sees that the badge is valid.
- **Fail closed:** an unsigned commit, a registry or card host failure, or an unreadable deposit never gives a green check.
- **Byline's own keys:** the operator account (anchors, contract calls, sponsored fees) and the verdict signing key. On testnet they are files on the host; on mainnet they move to a key management service (see `docs/PATH_TO_PRODUCTION.md`).
- **Hosting:** the app runs on Railway with a persistent volume for its SQLite log, and GitHub sends webhooks to it directly. Locally it runs with webhooks through smee.io. See `docs/DEPLOY.md`.

## Onboarding

Both ways in end in the same three transactions: bind the agent's key in CIS-8, register the agent in CIS-8004, pin its Agent Card. Concordium's Agent Registry MCP server builds each one; only the signing differs.

- **`byline setup`** (`apps/cli/src/setup.ts`) signs with the owner's wallet export. Each step first reads the chain and skips what is done.
- **The Verify your agent page** (`/verify`, `apps/app/src/onboard.ts` and `src/web/`) makes the agent's Ed25519 key in the browser, signs the CIS-8 binding proof with it there, and hands each transaction to Concordium Wallet for Web. The parameter goes to the wallet as a fixed size byte array, so the wallet signs exactly the bytes the MCP server built. Byline's server never sees the agent's private key or the owner's wallet keys.
- **Card hosting** (`apps/app/src/cards.ts`): Byline serves `/cards/<token>.json`, but only accepts a card when the token's URI on chain points there and the hash pinned on chain is the card's sha256. Swapping a card would break the badge check, so Byline can host it without being trusted with it.

## Pages

- **Home** (`/`, `apps/app/src/site.ts` and `src/web/home.html`): what Byline does, a live demo of the check, and the agents Byline knows (`GET /api/agents`): those in its log and those whose card it hosts, each with its badge checked live.
- **Agent page** (`/a/<badge>`, `src/web/standing.html`): the agent's record from the log (`GET /api/agents/<badge>`) and its profile from the chain (`GET /api/agents/<badge>/profile`): owner, token, and the Agent Card read for people, with whether its sha256 matches the hash pinned on chain. A new agent has a profile before it has any record, so its page works from the moment it is registered. The raw card stays one link away.
- **For judges** (`/judges`, `src/web/judges.html`): a five step tour with live numbers from `GET /api/stats`. The demo video step shows once `DEMO_VIDEO_URL` is set.
- **Owner ID proof** (`/verify?prove=<badge>`, `src/ownerproof.ts`, `packages/chain/src/idproof.ts`): `POST /api/agents/<badge>/owner-proof/request` anchors a Verify & Access V1 request from the operator account; the owner's wallet answers with a presentation; `POST /api/agents/<badge>/owner-proof` checks it with `VerificationAuditRecordV1.createChecked`, checks the credential belongs to the agent's current owner account, anchors the audit record and stores it. The request body may add `statements: ["eu_nationality", "eu_residence"]` to the base pair (18 or older, ID not expired). `statements: ["business"]` stands alone: it asks a company identity from a business identity provider (testnet IDPs 2 and 4) to reveal `legalName` and `legalCountry`, which are stored on the record as `business`. Profiles carry the newest proof as `ownerProof` and the newest business as `ownerBusiness`; a verified verdict on a repo asking for a business names it. `require_owner_proof` (true, or a list of extra statements) turns a verified agent into `owner_unproven` when the union of its owner's proofs for that agent misses anything the repo asks, and the verdict names what is missing.

## Agent Card convention

The agent owner passes `services: { github: "https://github.com/<login>" }` to the registry's `build_agent_card`. It lands in the Concordium badge extension at `capabilities.extensions[...concordium-badge/v1].params.services.github`, which is where Byline reads the login. Host the card byte for byte; reformatting it breaks the pinned hash.
