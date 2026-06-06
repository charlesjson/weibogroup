FROM node:22-bookworm-slim AS builder
WORKDIR /app
# Toolchain so better-sqlite3 can compile if no matching prebuilt binary is found.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm install
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=optional
COPY tsconfig.json ./
COPY src ./src
COPY drizzle ./drizzle
COPY --from=builder /app/public ./public
COPY config.example.json README.md ./
RUN mkdir -p /app/config /app/data
CMD ["npm", "run", "viewer"]
