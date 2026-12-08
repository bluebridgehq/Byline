# Demo

`e2e/run.ts`: the end to end rehearsal. It opens real PRs on `bluebridgehq/byline-demo` as the `byline-agent` machine account, pays deposits from the agent owner's wallet, comments as the maintainer, and checks every result on GitHub, in the app and on Concordium testnet. Run it with `pnpm demo:e2e` (add `--reset` for a fresh log, `--ai` to have Claude Code write and pay for the good PR). The paths and accounts it uses are at the top of the file.

`agent/run.sh`: Claude Code acting as `byline-agent`. It writes a small docs change, opens a signed PR, reads Byline's check, pays its own deposit and asks Byline to recheck. Its instructions are in `agent/task.md`. It may only use git, `gh` and Byline's MCP tools (`byline mcp`): the MCP server holds the owner's wallet with a 10 CCD cap, so the agent never sees it, and identifies the agent by its signing key (`~/.ssh/byline_agent_1646_ed25519`, or `E2E_AGENT_KEY`).

`evidence/rehearsal-log.json`: the exported log of a full run. Check it against Concordium with `pnpm verify:anchors --log demo/evidence/rehearsal-log.json`, no app or keys needed.

The demo agent is `byline-agent`, CIS-8004 token 1646, with its Agent Card in `bluebridgehq/byline-agents`. Recording the demo by hand: `docs/DEMO_RUNBOOK.md`. Setting up your own agent: `docs/AGENT_SETUP.md`.
