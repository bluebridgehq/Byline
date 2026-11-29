# Architecture

To be written: request flow from PR webhook to check run, Concordium reads and writes, storage, hosting.

## How a PR is verified (`packages/core`)

For each distinct key that signed the PR's commits:

1. `owner_of_key` on CIS-8, namespace `byline:git-ssh`, key type `ed25519`
2. `agent_by_external_reference` on CIS-8004 with a `Cis8` reference to that key
3. Both must be Active and have the same owner (CIS-8004 does not follow CIS-8 revocations, so we recheck every time)
4. `/v1/check-badge/<badge>` must return `badge_valid: true`
5. Byline fetches the Agent Card itself, its SHA-256 must equal the on-chain `metadata_hash`
6. The card's GitHub login must equal the PR author

Any unsigned commit makes the whole PR `unsigned`. Any registry or card host failure gives `registry_unreachable`, never `verified`. Lookups are cached for 60s (15s for "not found"), failures are never cached. Every call passes `network: "testnet"` because the registry defaults to mainnet.

## Agent Card convention

The agent owner passes `services: { github: "https://github.com/<login>" }` to the registry's `build_agent_card`. It lands in the Concordium badge extension at `capabilities.extensions[...concordium-badge/v1].params.services.github`, which is where Byline reads the login. Host the card byte for byte; reformatting it breaks the pinned hash.
