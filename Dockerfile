# Attesta API (REST + MCP + x402). In live mode the worker is a separate service from this same image
# (start command: node src/worker-main.ts, config: railway.worker.toml). Node 24 runs the TypeScript
# sources directly (type stripping), so there is no build step. Storage is Postgres (DATABASE_URL);
# the SQLite file below is the deprecated volume path, kept only until it is migrated.
FROM node:24.22.2-bookworm-slim

ENV NODE_ENV=production \
    TZ=UTC \
    PORT=8787 \
    DB_PATH=/app/data/attesta.db

WORKDIR /app

# production dependencies only (no TypeScript compiler, no solc)
COPY package.json package-lock.json ./
# the onchain verifier SDK, vendored from zyan90/attesta-verifier (package.json file: dependencies)
COPY vendor ./vendor
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
# lets `railway run npm run preflight` check the live configuration from inside the service
COPY scripts/preflight.ts ./scripts/preflight.ts
COPY scripts/railway-services.ts ./scripts/railway-services.ts
# one-shot copy of the deprecated SQLite volume into Postgres (run inside the service: railway ssh)
COPY scripts/migrate-sqlite.ts ./scripts/migrate-sqlite.ts
# the verifier seat service (same image, start command: node daemons/verifier.ts)
COPY daemons/verifier.ts ./daemons/verifier.ts

# DEPRECATED SQLite directory (old Railway volume mount); unused once DATABASE_URL is set.
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 8787
CMD ["node", "src/main.ts"]
