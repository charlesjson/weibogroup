FROM mcr.microsoft.com/playwright:v1.60.0-noble AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build:server

FROM mcr.microsoft.com/playwright:v1.60.0-noble
WORKDIR /app

# node_modules from the builder stage to avoid a second network-dependent
# npm ci; the real Google Chrome stable channel is installed below for a
# closer-to-desktop runtime fingerprint.
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
RUN npx playwright install chrome

COPY drizzle-pg ./drizzle-pg
COPY src/weibo/certs ./src/weibo/certs
COPY --from=builder /app/dist ./dist
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs && \
    chown -R ubuntu:ubuntu /app

USER ubuntu

CMD ["node", "dist/app/collector.js", "--no-history"]
