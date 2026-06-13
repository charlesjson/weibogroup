FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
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
RUN groupadd -r appuser && useradd -r -g appuser -d /app -s /sbin/nologin appuser \
  && mkdir -p /app/config /app/data \
  && chown -R appuser:appuser /app

USER appuser

CMD ["npm", "run", "telegram-worker"]
