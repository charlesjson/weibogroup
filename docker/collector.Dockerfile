FROM mcr.microsoft.com/playwright:v1.60.0-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY drizzle-pg ./drizzle-pg
COPY config.example.yaml README.md ./

RUN groupadd -r appuser && useradd -r -g appuser -d /app -s /sbin/nologin appuser \
  && mkdir -p /app/config /app/data /app/profiles \
  && chown -R appuser:appuser /app

USER appuser

CMD ["npm", "run", "collector", "--", "--no-history"]
