FROM mcr.microsoft.com/playwright:v1.60.0-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY drizzle-pg ./drizzle-pg
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs

CMD ["npm", "run", "collector", "--", "--no-history"]
