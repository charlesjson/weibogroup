FROM mcr.microsoft.com/playwright:v1.60.0-noble

WORKDIR /app

# better-sqlite3 has no prebuilt binary for Node 24; compile from source
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY drizzle ./drizzle
COPY drizzle-pg ./drizzle-pg
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles

CMD ["npm", "run", "collector", "--", "--no-history"]
