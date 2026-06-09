FROM node:22-bookworm-slim AS builder
WORKDIR /app
# Build tools needed to compile better-sqlite3 from source
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
# Copy compiled node_modules (including native better-sqlite3 binary) directly
# from builder — same base image means the binary is compatible, no recompile needed.
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY src ./src
COPY drizzle ./drizzle
COPY drizzle-pg ./drizzle-pg
COPY --from=builder /app/public ./public
COPY config.example.yaml README.md ./
RUN mkdir -p /app/config /app/data
CMD ["npm", "run", "viewer"]
