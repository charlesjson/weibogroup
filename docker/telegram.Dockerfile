FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY scripts ./scripts
COPY frontend ./frontend
COPY src ./src
RUN npm run build:all

FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY drizzle-pg ./drizzle-pg
COPY src/weibo/certs ./src/weibo/certs
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY config.example.yaml README.md ./
RUN mkdir -p /app/config /app/data /app/logs && \
    chown -R node:node /app

USER node

CMD ["node", "dist/app/telegram-worker.js"]
