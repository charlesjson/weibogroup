FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts package.yml ./
COPY scripts ./scripts
COPY frontend ./frontend
COPY src ./src
RUN npm run build:all
RUN npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
# Build-time tools are pruned before the runtime copy; ownership is assigned at
# copy time so no full-tree chown layer duplicates node_modules and dist.
COPY rpc/analysis.proto ./rpc/analysis.proto
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node drizzle-pg/*.sql ./drizzle-pg/
COPY --chown=node:node drizzle-pg/meta/_journal.json ./drizzle-pg/meta/_journal.json
COPY --chown=node:node src/weibo/certs/*.pem ./src/weibo/certs/
# Only the viewer entry point is executed in this image; source maps and other
# service bundles stay in the builder stage.
COPY --from=builder --chown=node:node /app/dist/app/viewer.js ./dist/app/viewer.js
COPY --from=builder --chown=node:node /app/dist/exports/*.js ./dist/exports/
COPY --from=builder --chown=node:node /app/public ./public
COPY --chown=node:node config.example.yaml README.md ./
RUN apt-get update \
    && apt-get install --no-install-recommends -y ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /app/config /app/data /app/logs && \
    chown node:node /app/config /app/data /app/logs

USER node

CMD ["node", "dist/app/viewer.js"]
