# Running Byline

For the hackathon, Byline runs on a team member's machine and receives GitHub webhooks through smee. It costs nothing and needs no hosting account. The app answers each webhook straight away and does the Concordium lookups afterwards, so it stays well inside GitHub's 10 second limit.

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

## Later: hosting it

The repo already contains what a host needs: a `Dockerfile` (Node 24, listens on `0.0.0.0`, database at `/data/byline.sqlite`) and a `railway.json` (health check on `GET /ping`). Any host that runs a container works, as long as it:

- stays on all the time (GitHub does not retry a webhook it could not deliver), and
- keeps `/data` on a persistent volume (otherwise the verdict log is lost on every restart).

Free tiers checked on 30 Nov 2026 either sleep when idle (Render free sleeps after 15 minutes and has no persistent disk) or only give a trial credit (Railway). An always-on plan with a volume costs a few dollars a month. That is part of the path to production, not something the hackathon needs.

To try the image locally:

```bash
docker build -t byline-app .
docker run --rm -p 3000:3000 -e APP_ID=... -e WEBHOOK_SECRET=... -e PRIVATE_KEY="$(cat apps/app/byline.private-key.pem)" byline-app
curl localhost:3000/ping
```
