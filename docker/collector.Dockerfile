FROM golang:1.26-alpine AS collector-api
WORKDIR /build
COPY go.mod go.sum ./
ARG GOPROXY
COPY collectorapi ./collectorapi
COPY internal/weiboclient ./internal/weiboclient
COPY src/weibo/certs ./src/weibo/certs
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' -o /collector-api ./collectorapi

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
# Go uses the operating system trust store for Passport, REST and WebIM.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

# The builder has already produced the bundle and pruned dev-only packages, so
# the runtime avoids a second network-dependent npm install and does not carry
# tsx/esbuild/vite.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./

COPY --from=collector-api /collector-api /app/dist/bin/weibogroup-collector-api

COPY --chown=node:node drizzle-pg/*.sql ./drizzle-pg/
COPY --chown=node:node drizzle-pg/meta/_journal.json ./drizzle-pg/meta/_journal.json
COPY --chown=node:node src/weibo/certs/*.pem ./src/weibo/certs/
# The collector image only executes this entry point; the builder also emits
# viewer/worker/tool bundles, which are not needed in this runtime image.
COPY --from=builder --chown=node:node /app/dist/app/collector.js ./dist/app/collector.js
COPY --chown=node:node config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs && \
    chown node:node /app/config /app/data /app/profiles /app/logs

USER node

CMD ["node", "dist/app/collector.js", "--no-history"]
