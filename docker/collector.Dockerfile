FROM mcr.microsoft.com/playwright:v1.60.0-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY drizzle-pg ./drizzle-pg
COPY config.example.yaml README.md ./

RUN mkdir -p /app/config /app/data /app/profiles /app/logs && \
    chown -R ubuntu:ubuntu /app

# ubuntu 用户 uid=1000，与宿主机 chnut 一致，文件权限自然对齐
USER ubuntu

CMD ["node", "--import", "tsx", "src/app/collector.ts", "--no-history"]
