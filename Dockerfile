# Attesta API: one Node process (REST + MCP + x402 + worker loop). Node 24 runs the TypeScript
# sources directly (type stripping) and ships SQLite, so there is no build step.
FROM node:24.22.2-bookworm-slim

ENV NODE_ENV=production \
    TZ=UTC \
    PORT=8787 \
    DB_PATH=/app/data/attesta.db

WORKDIR /app

# production dependencies only (no TypeScript compiler, no solc)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
# lets `railway run npm run preflight` check the live configuration from inside the service
COPY scripts/preflight.ts ./scripts/preflight.ts

# SQLite directory; mount the Railway volume here. Owned by the unprivileged runtime user.
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 8787
CMD ["node", "src/main.ts"]
