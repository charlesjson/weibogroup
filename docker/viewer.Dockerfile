FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install
COPY tsconfig.json vite.config.ts ./
COPY frontend ./frontend
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=optional
COPY tsconfig.json ./
COPY src ./src
COPY --from=builder /app/public ./public
COPY config.example.json README.md ./
RUN mkdir -p /app/config /app/data
CMD ["npm", "run", "viewer"]
