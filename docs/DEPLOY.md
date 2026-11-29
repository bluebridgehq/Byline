# Deploying Byline to Railway

The GitHub App runs as one always-on service on Railway (Hobby plan, about $5 a month). Railway builds the `Dockerfile` at the repo root; `railway.json` sets the health check (`GET /ping`) and restart policy. SQLite lives on a Railway volume mounted at `/data`.

## One time setup

1. Install the CLI and log in:

   ```bash
   npm i -g @railway/cli
   railway login
   ```

2. From the repo root, create the project and service:

   ```bash
   railway init --name byline
   ```

3. Add a volume for the database:

   ```bash
   railway volume add --mount-path /data
   ```

4. Set the secrets (values from the GitHub App settings and your local `.env`):

   ```bash
   railway variables --set "APP_ID=<app id>" --set "WEBHOOK_SECRET=<webhook secret>"
   railway variables --set "PRIVATE_KEY=$(cat apps/app/byline.private-key.pem)"
   ```

   Do not set `WEBHOOK_PROXY_URL` (that is smee, for local development only). `DATABASE_PATH` and `HOST` are already set in the image. The Concordium settings default to testnet.

5. Deploy and give the service a public URL:

   ```bash
   railway up
   railway domain
   ```

6. Check it is alive: `curl https://<domain>/ping` should print `PONG`.

7. In the GitHub App settings, set the **Webhook URL** to `https://<domain>/api/github/webhooks`. From then on GitHub sends events to Railway, not to smee, so a local `pnpm dev:app` stops receiving them.

## Redeploying

`railway up` from the repo root uploads the current checkout. To deploy on every push to `main` instead, connect the service to `bluebridgehq/Byline` in the Railway dashboard (Settings, Source).

## What the service keeps on the volume

- `deliveries`: every webhook delivery id, so a repeated delivery is processed once
- `events`: every verdict, hash chained (each row includes the previous row's hash), ready to be anchored on chain

## Local check of the image

```bash
docker build -t byline-app .
docker run --rm -p 3000:3000 -e APP_ID=... -e WEBHOOK_SECRET=... -e PRIVATE_KEY="$(cat apps/app/byline.private-key.pem)" byline-app
curl localhost:3000/ping
```
