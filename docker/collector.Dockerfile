FROM mcr.microsoft.com/playwright:v1.60.0-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci
# Install the real Google Chrome stable channel in addition to Playwright's
# bundled Chrome for Testing. The onboarding browser prefers this executable
# when present so its runtime fingerprint matches a normal desktop Chrome more
# closely.
RUN npx playwright install chrome

COPY tsconfig.json ./
COPY src ./src
COPY drizzle-pg ./drizzle-pg
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs && \
    chown -R ubuntu:ubuntu /app

# ubuntu 用户 uid=1000，与宿主机 chnut 一致，文件权限自然对齐
USER ubuntu

CMD ["node", "--import", "tsx", "src/app/collector.ts", "--no-history"]
