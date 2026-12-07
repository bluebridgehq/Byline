# Running Byline

Byline runs on Railway at https://byline-production-7e5da53f.up.railway.app, and the GitHub App sends its webhooks there directly. For development it also runs on a laptop, with webhooks through smee. Either way the app answers each webhook straight away and does the Concordium lookups afterwards, so it stays well inside GitHub's 10 second limit.

## Run it locally

1. Copy `.env.example` to `apps/app/.env` and fill in the GitHub App values (`APP_ID`, `PRIVATE_KEY_PATH`, `WEBHOOK_SECRET`) and a smee channel from https://smee.io/new as `WEBHOOK_PROXY_URL`.
2. In the GitHub App settings, set the **Webhook URL** to that smee channel.
3. Start the app:

   ```bash
   pnpm dev:app
   ```

   The log should show `Connected to https://smee.io/...`.
4. Check it is alive: `curl localhost:3000/ping` prints `PONG`.

The app only receives events while it is running, so keep it running during the rehearsal, the recording and any live demo. Run only one copy at a time: every copy connected to the same smee channel gets every event, and each would post its own check.

## What it keeps on disk

SQLite at `DATABASE_PATH` (default `apps/app/data/byline.sqlite`, ignored by git):

- `deliveries`: every webhook delivery id, so a repeated delivery is processed once
- `events`: every verdict, hash chained (each row includes the previous row's hash)
- `anchors`: each batch of events whose Merkle root was posted on Concordium, with its transaction hash

## Hosting it (Railway)

The repo has what a host needs: a `Dockerfile` (Node 24, listens on `0.0.0.0`, database at `/data/byline.sqlite`) and a `railway.json` (health check on `GET /ping`). A host must stay on all the time (GitHub does not retry a webhook it could not deliver) and keep `/data` on a persistent volume, or the verdict log is lost on every restart.

On Railway, with the CLI (`npm i -g @railway/cli`, then `railway login`):

```bash
railway init --name byline
railway add --service byline
railway volume add --mount-path /data
railway domain
railway up --detach
```

Set the variables with `railway variable set NAME --stdin`, so secrets never sit on a command line:

- `APP_ID`, `PRIVATE_KEY` (the key itself), `WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `VERDICT_SIGNING_KEY`, `DEPOSIT_CONTRACT`, `ANCHOR_INTERVAL_SEC`
- `OPERATOR_WALLET_EXPORT` and `BOUNTY_WALLET_EXPORT`: the export's JSON itself, since the host has no files. A path still works locally.
- `REPORT_SIGNING_KEY` turns on paid standing reports over x402: a 32 byte hex seed, separate from `VERDICT_SIGNING_KEY`. `X402_PRICE` (default `0.1 EUDemo`) and `X402_PAY_TO` (default: the bounty account) are optional. The fee is paid by `SPONSOR_WALLET_EXPORT`, or the operator. `/api/x402/key` and `/api/log` also publish the operator account, which buyers use to check that an anchor came from Byline. The payee must be on the EUDemo allow list. Each address may make six paid attempts a minute; the app reads it from `X-Real-IP`, or the last `X-Forwarded-For` entry, which the host's proxy adds.
- `MAINNET_READS=off` stops Byline from looking up keys and badges on Concordium mainnet. Left out, mainnet agents are recognised, read only.
- `PUBLIC_URL`: the Railway domain, for links to the standing page.
- `BOUNTY_REPOS`: the repos the bounty account pays on, as `owner/name`, comma separated. Set it before making the GitHub App public, or anyone who installs the app could turn on bounties in their own repo and pay them from this account. Left empty, every repo can.
- `DEMO_VIDEO_URL`: the demo video, shown as the first step on `/judges`.
- `LIVE_AGENT_TOKEN`, `LIVE_AGENT_SSH_KEY` and `LIVE_OWNER_WALLET_EXPORT` turn on the live run on `/judges`: the demo agent's GitHub token, its SSH signing key (base64 works, `base64 -w0 key | railway variable set LIVE_AGENT_SSH_KEY --stdin`) and its owner's wallet export. `LIVE_REPO`, `LIVE_AGENT_BADGE` and `LIVE_RUNS_PER_HOUR` are optional. Left out, the section stays hidden.
- `SEED_LOG=/app/demo/evidence/rehearsal-log.json`: an empty volume starts from the committed rehearsal log, so the hash chain and its anchors carry on. A volume that already has events is left alone.

Leave out `WEBHOOK_PROXY_URL`. Then set the GitHub App's **Webhook URL** to `<domain>/api/github/webhooks` and stop any local copy. To move back to a laptop, put the smee channel back in that field and run `pnpm dev:app`. Only one copy should receive webhooks at a time.

The hackathon uses Railway's free trial (a one time credit, no card). A lasting deployment needs a paid plan of a few dollars a month, which is part of the path to production.

To try the image locally:

```bash
docker build -t byline-app .
docker run --rm -p 3000:3000 -e APP_ID=... -e WEBHOOK_SECRET=... -e PRIVATE_KEY="$(cat apps/app/byline.private-key.pem)" byline-app
curl localhost:3000/ping
```

## Releasing the GitHub Action

The Action's source is `apps/action`; `pnpm --filter @byline/action build` writes `action/dist/index.mjs`, and CI fails if the committed bundle is stale. Users run it from `bluebridgehq/byline-action`, so a release copies `action/action.yml` and `action/dist/index.mjs` into that repo (at its root and in `dist/`), commits, tags the new version (for example `v1.0.1`), moves the `v1` tag to it, and publishes a GitHub release with "Publish this Action to the GitHub Marketplace" ticked.
