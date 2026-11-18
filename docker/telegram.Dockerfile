FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build:server
RUN npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
# The worker images execute bundled server entry points only; frontend assets
# belong to the viewer image and are not copied into matcher/bot workers.
COPY rpc/analysis.proto ./rpc/analysis.proto
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node drizzle-pg/*.sql ./drizzle-pg/
COPY --chown=node:node drizzle-pg/meta/_journal.json ./drizzle-pg/meta/_journal.json
COPY --chown=node:node src/weibo/certs ./src/weibo/certs
# This shared worker image is used by matcher, Telegram, and Discord. Keep
# just those three entry bundles; viewer/collector/tool bundles are unrelated.
COPY --from=builder --chown=node:node /app/dist/app/analysis-worker.js ./dist/app/analysis-worker.js
COPY --from=builder --chown=node:node /app/dist/app/discord-worker.js ./dist/app/discord-worker.js
COPY --chown=node:node config.example.yaml README.md ./
RUN mkdir -p /app/run/analysis /app/config /app/data /app/logs && \
    chown node:node /app/run/analysis /app/config /app/data /app/logs

USER node

CMD ["node", "dist/app/discord-worker.js"]
