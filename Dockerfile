# Byline GitHub App container. Runs on Railway for judging (docs/DEPLOY.md).
FROM node:24-slim

WORKDIR /app
RUN corepack enable

# Install dependencies first so code changes do not invalidate the install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/app/package.json apps/app/
COPY apps/cli/package.json apps/cli/
COPY packages/core/package.json packages/core/
COPY packages/chain/package.json packages/chain/
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
# The run 3 log, so a fresh volume starts from it (SEED_LOG).
COPY demo/evidence/rehearsal-log.json ./demo/evidence/

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/byline.sqlite
EXPOSE 3000
CMD ["pnpm", "--filter", "@byline/app", "start"]
