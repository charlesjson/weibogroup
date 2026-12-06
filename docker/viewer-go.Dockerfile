FROM node:22-bookworm-slim AS assets
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts package.yml ./
COPY scripts ./scripts
COPY frontend ./frontend
COPY src ./src
COPY rpc/analysis.proto ./rpc/analysis.proto
RUN mkdir -p internal/viewer && npm run build && node --import tsx scripts/build-viewer-docs.cjs

FROM golang:1.26-alpine AS builder
WORKDIR /build
ARG GOPROXY
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY --from=assets /app/internal/viewer/requests_digest.go ./internal/viewer/requests_digest.go
COPY rpc/*.go ./rpc/
COPY src/weibo/certs ./src/weibo/certs
COPY drizzle-pg/embed.go drizzle-pg/*.sql ./drizzle-pg/
COPY drizzle-pg/meta/_journal.json ./drizzle-pg/meta/
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /weibogroup-viewer ./cmd/weibogroup-viewer && \
    CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /weibogroup-migrate ./cmd/weibogroup-migrate

FROM alpine:3.22
RUN apk add --no-cache ca-certificates ffmpeg tzdata chromium font-noto-cjk
WORKDIR /app
RUN addgroup -g 1000 -S weibogroup && adduser -u 1000 -S -G weibogroup weibogroup && \
    mkdir -p /app/bin /app/config /app/data /app/logs /app/public /app/dist/viewer-docs /app/docker && \
    chown -R 1000:1000 /app
COPY --from=builder /weibogroup-viewer /app/bin/weibogroup-viewer
COPY --from=builder /weibogroup-migrate /app/bin/weibogroup-migrate
COPY --from=assets --chown=1000:1000 /app/public ./public
COPY --from=assets --chown=1000:1000 /app/dist/viewer-docs ./dist/viewer-docs
COPY --chown=1000:1000 docker/weibogroup-init-0090.sql ./docker/weibogroup-init-0090.sql
ENV TZ=Asia/Shanghai \
    WEIBO_BROWSER_BIN=/usr/bin/chromium-browser
USER 1000:1000
HEALTHCHECK --interval=10s --timeout=5s --retries=6 CMD ["/app/bin/weibogroup-viewer", "-healthcheck"]
CMD ["/app/bin/weibogroup-viewer", "-host", "0.0.0.0", "-config", "/app/config/config.yaml", "-public", "/app/public", "-docs", "/app/dist/viewer-docs", "-legacy-export-dir", "/app/data/exports", "-groups", "identity,account-management,read-state,history-control,chat-write,notification-rules,notification-targets,notification-admin,message-management,exports,semantic-search,ai,read-post,realtime,media,health,docs,static,directory,history,messages,unread"]
