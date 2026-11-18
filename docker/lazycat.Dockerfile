FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts package.yml ./
COPY scripts/build-server.mjs ./scripts/build-server.mjs
COPY frontend ./frontend
COPY src ./src
RUN RELEASE_BUILD=1 npm run build:all
RUN npm prune --omit=dev \
    && rm -rf node_modules/typescript node_modules/tsx node_modules/vite node_modules/esbuild node_modules/@esbuild

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-wqy-zenhei \
    && install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /etc/apt/keyrings/google-chrome.asc \
    && printf '%s\n' 'deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main' > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable \
    && apt-get purge -y --auto-remove curl \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.cache /tmp/*
COPY rpc/analysis.proto ./rpc/analysis.proto
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist/app/*.js ./dist/app/
COPY --from=builder --chown=node:node /app/dist/exports/*.js ./dist/exports/
COPY --from=builder --chown=node:node /app/public ./public
# Only migration SQL and its journal are runtime data, not schema source files
# or the large historical Drizzle schema snapshots.
COPY --chown=node:node drizzle-pg/*.sql ./drizzle-pg/
COPY --chown=node:node drizzle-pg/meta/_journal.json ./drizzle-pg/meta/_journal.json
COPY --chown=node:node src/weibo/certs/*.pem ./resources/certs/
RUN printf '%s\n' '{"type":"commonjs"}' > package.json \
    && mkdir -p /app/config /app/data /app/profiles /app/logs \
    && chown node:node /app/config /app/data /app/profiles /app/logs
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    WEIBO_PROFILES_DIR=/app/profiles \
    WEIBO_CHROME_EXECUTABLE=/usr/bin/google-chrome-stable \
    WEIBO_WEBIM_CA_PATH=/app/resources/certs/geotrust-g2-tls-cn-rsa4096-sha256-2022-ca1.pem
EXPOSE 8787
# The compiled initializer fixes new bind-root ownership then drops to uid 1000.
ENTRYPOINT ["node", "dist/app/lazycat-init.js"]
CMD ["viewer"]
