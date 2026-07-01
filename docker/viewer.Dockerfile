FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
# The admin frontend imports shared, dependency-free modules from src/ (e.g. the
# Telegram target resolver), so src/ must be present for the Vite build to resolve them.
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

CMD ["node", "--import", "tsx", "src/app/viewer.ts"]
