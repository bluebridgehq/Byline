# Demo

`e2e/run.ts`: the end to end rehearsal. It opens real PRs on `bluebridgehq/byline-demo` as the `byline-agent` machine account, pays deposits from the agent owner's wallet, comments as the maintainer, and checks every result on GitHub, in the app and on Concordium testnet. Run it with `pnpm demo:e2e` (add `--reset` for a fresh log). The paths and accounts it uses are at the top of the file.

The demo agent is `byline-agent`, CIS-8004 token 1646, with its Agent Card in `bluebridgehq/byline-agents`. Recording the demo by hand: `docs/DEMO_RUNBOOK.md`.
