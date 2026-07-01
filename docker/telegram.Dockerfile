FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
# TelegramConfig imports the dependency-free Telegram target resolver shared
# with the backend, so the frontend build needs the source tree as well.
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY src ./src
COPY drizzle-pg ./drizzle-pg
COPY --from=builder /app/public ./public
COPY config.example.yaml README.md ./
RUN mkdir -p /app/config /app/data /app/logs && \
    chown -R node:node /app

# node 用户 uid=1000，与宿主机 chnut 一致
USER node

CMD ["node", "--import", "tsx", "src/app/telegram-worker.ts"]
