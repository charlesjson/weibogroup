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

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npx playwright install chrome

COPY drizzle-pg ./drizzle-pg
COPY src/weibo/certs ./src/weibo/certs
COPY --from=builder /app/dist ./dist
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs && \
    chown -R ubuntu:ubuntu /app

USER ubuntu

CMD ["node", "dist/app/collector.js", "--no-history"]
