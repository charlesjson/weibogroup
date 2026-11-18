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

# The builder has already produced the bundle and pruned dev-only packages, so
# the runtime avoids a second network-dependent npm install and does not carry
# tsx/esbuild/vite.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./

# Keep the real Chrome stable channel used by the collector, but do not carry
# Playwright's all-browser base image (which is several GB). Install Chrome
# through its apt repository with `--no-install-recommends`; Playwright's
# installer uses apt's default recommendations and pulls a full desktop/tool
# stack into an otherwise slim runtime image.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    install -d -m 0755 /etc/apt/keyrings && \
    curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      -o /etc/apt/keyrings/google-chrome.asc && \
    printf '%s\n' \
      'deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main' \
      > /etc/apt/sources.list.d/google-chrome.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends google-chrome-stable fonts-wqy-zenhei && \
    apt-get purge -y --auto-remove curl && \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.cache /tmp/*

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
