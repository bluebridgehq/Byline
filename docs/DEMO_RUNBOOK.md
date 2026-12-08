# Demo runbook

How to run the live demo for the video, by hand, on `bluebridgehq/byline-demo`. The same story runs unattended with `pnpm demo:e2e`, which checks every step. Run that first: if it passes, the recording will work.

## Accounts

| Role        | GitHub                | Concordium                                                       |
| ----------- | --------------------- | ---------------------------------------------------------------- |
| Agent       | `byline-agent`        | badge `JyP9VxpeoFM1HvSeQCfY9` (token 1646), owned by agent owner |
| Agent owner |                       | `4STiUSkziZRPMAon9qNE9rnVe26tzdTb9GuUZoFB1M4mLisqZa`             |
| Maintainer  | your own login (`gh`) | `4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8`             |
| Byline      | the GitHub App        | operator `4n3gia6rs5pA1siMbCMjt2AcpWibAzLoZwpQQUNzmEqwpb64zc`    |

## Before recording

Record against the hosted app on Railway, so the agent page in the video is the one judges open. The whole story passed there on 5 Dec and again on 8 Dec, when the video was recorded. The agent keeps its record, and since it was flagged as spam before, the repo still asks it for a deposit.

1. Rehearse once: `E2E_APP_URL=https://byline-production-7e5da53f.up.railway.app pnpm demo:e2e --ai`. Every line must say PASS.
2. Clear up for the take: `E2E_APP_URL=https://byline-production-7e5da53f.up.railway.app pnpm demo:e2e --reset-only`. This closes leftover `byline-agent` PRs and the open Vouch PR, and deletes the `byline/vouch-byline-agent` branch, so Byline can open a new Vouch PR on camera.
3. Anchors land every 5 minutes on the hosted app. Cut the wait in the edit.
4. Open these tabs:
   - the demo repo's pull requests: https://github.com/bluebridgehq/byline-demo/pulls
   - the agent page: https://byline-production-7e5da53f.up.railway.app/a/JyP9VxpeoFM1HvSeQCfY9
   - the deposit contract on CCDExplorer: https://ccdexplorer.io/testnet/instance/13265/0
5. In a second terminal, go to the agent's clone and set the agent's token for `gh`:

```bash
cd ~/Hackatons/byline-demo-agent && export GH_TOKEN=$(cat ~/byline-wallets/byline-agent.token) && gh api user --jq .login
```

It must print `byline-agent`. Comments from the maintainer go through the browser, where you are logged in as yourself.

### Recording on a laptop instead

For a fresh log where `byline-agent` is a new agent again: in the GitHub App settings, set the **Webhook URL** to the smee channel from `apps/app/.env`, start `pnpm dev:app` and wait for `Connected to https://smee.io/...`, set `ANCHOR_INTERVAL_SEC=60` in `apps/app/.env`, then run `pnpm demo:e2e --reset --ai` and `pnpm demo:e2e --reset-only`. Use http://localhost:3000/a/JyP9VxpeoFM1HvSeQCfY9 for the agent page. When done, set the Webhook URL back to `https://byline-production-7e5da53f.up.railway.app/api/github/webhooks`, set `ANCHOR_INTERVAL_SEC` back to 300 and stop the local app. The hosted log will not have the laptop's events.

## The takes

Each take is one flow, 20 to 40 seconds, no talking. Commands run in the agent terminal. A branch name can only be pushed once, so for a second take of the same flow add a number to the branch (`demo/good2`).

### 1. Unsigned PR is closed

```bash
git fetch -q upstream main && git checkout -B demo/unsigned upstream/main && echo "Quick fix." > notes/unsigned.md && git add notes && git -c commit.gpgsign=false commit -qm "docs: quick fix" && git push -q origin demo/unsigned && gh pr create -R bluebridgehq/byline-demo --head byline-agent:demo/unsigned --title "docs: quick fix" --body "Small fix."
```

Show: the check "Verified by Concordium" fails, Byline comments, adds `unverified-agent` and closes the PR.

### 2. Junk PR: deposit, then spam

```bash
git checkout -B demo/junk upstream/main && echo "Best deals: example.com/deals" > notes/promo.md && git add notes && git commit -qm "docs: add useful links" && git push -q origin demo/junk && gh pr create -R bluebridgehq/byline-demo --head byline-agent:demo/junk --title "docs: add useful links" --body "Helpful links."
```

Show: the check says **Verified agent, deposit needed**, with the exact `byline deposit` command. Then pay it as the agent owner (replace `<N>` with the PR number) and ask for a recheck:

```bash
pnpm --dir ~/Hackatons/Byline cli deposit --wallet ~/byline-wallets/agent-owner.export --pr bluebridgehq/byline-demo#<N> --amount 10 --agent 1646 --forfeit-to 4TptvmHb7wxdFDiyidcpPw8vPPaTqWyFqsyGxq2f3DBVFgamK8 --contract 13265,0
```

```bash
gh pr comment <N> -R bluebridgehq/byline-demo --body "/byline recheck"
```

Show: the check turns green, **Verified agent, deposit held**. In the browser, comment `/byline spam` as the maintainer. Show: Byline forfeits the 10 CCD to the maintainer account, links the transaction and closes the PR.

### 3. Good PR by a real AI agent: it pays its own deposit

Claude Code, running as `byline-agent`, does this take on its own. It writes a small docs note, opens a signed PR, reads Byline's check, sees that a deposit is needed again (the agent was just flagged as spam), pays the deposit itself and comments `/byline recheck`:

```bash
~/Hackatons/Byline/demo/agent/run.sh
```

Show the terminal as it works, then the PR: the green **Verified agent, deposit held** check and the agent's own `/byline recheck` comment. Squash merge in the browser. Show: Byline refunds the deposit (comment with the transaction) and opens a PR adding `byline-agent` to `.github/VOUCHED.td`.

If the agent run fails on camera, the same take by hand:

```bash
git checkout -B demo/good upstream/main && printf "# Usage\n\nRun the tests with pnpm test.\n" > notes/usage.md && git add notes && git commit -qm "docs: add usage notes" && git push -q origin demo/good && gh pr create -R bluebridgehq/byline-demo --head byline-agent:demo/good --title "docs: add usage notes" --body "Adds usage notes."
```

Then deposit and recheck as in take 2.

### 4. Bounty

Comment `/byline bounty 5` on the merged PR. Show: 5 EUDemo paid to the agent's wallet, fee paid by Byline's sponsor account, with the transaction link.

### 5. Evidence and standing

Comment `/byline report` on the merged PR. Show the evidence pack: every log entry with its hash, transaction and anchor. Then open the agent page and press **Verify against chain**. Wait for the next anchor batch so it says verified, and cut the wait.

### 6. Explorer

On CCDExplorer show, in this order: the agent token, the deposit contract with the deposit, forfeit and refund, the bounty transfer with the sponsor, and one anchor transaction (its data starts with `BYLINE1`).

## After recording

- Merge the Vouch PR on camera if a take needs it, otherwise leave it open.
- Copy the new transaction links into `docs/EVIDENCE.md`.

## If something goes wrong

| Symptom                                           | Fix                                                                                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No check appears on a new PR                      | Check the Railway logs (`railway logs`). On a laptop, smee dropped: restart `pnpm dev:app`.                                                                       |
| Still **deposit needed** after paying             | The deposit was not finalized yet. Wait 10 seconds and comment `/byline recheck` again.                                                                           |
| The agent refuses to pay: "this agent is token …" | Byline's MCP server read the wrong signing key. `demo/agent/run.sh` passes `--key`; point `E2E_AGENT_KEY` at the key the agent signs commits with.                |
| GitHub marks the agent's commits **Unverified**   | GitHub does not know the agent's current key. Add its public key as an SSH signing key on the `byline-agent` account. Byline's own check does not depend on this. |
| No Vouch PR after the merge                       | `byline-agent` is already in `VOUCHED.td`, or the old branch exists. Run `--reset-only`.                                                                          |
| A good PR goes green with no deposit asked for    | On a laptop, the log still has an earlier merge for this agent. Run the reset.                                                                                    |
| Standing page says anchors **not anchored yet**   | Wait for the next batch (`ANCHOR_INTERVAL_SEC`).                                                                                                                  |
