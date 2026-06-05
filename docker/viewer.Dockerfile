FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=optional

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY config.example.json README.md ./

RUN mkdir -p /app/config /app/data

CMD ["npm", "run", "viewer"]
