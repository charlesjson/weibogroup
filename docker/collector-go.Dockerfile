FROM golang:1.26-alpine AS builder
WORKDIR /build
ARG GOPROXY
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/weibogroup-collector ./cmd/weibogroup-collector
COPY internal ./internal
COPY rpc/*.go ./rpc/
COPY src/weibo/certs ./src/weibo/certs
COPY drizzle-pg/embed.go drizzle-pg/*.sql ./drizzle-pg/
COPY drizzle-pg/meta/_journal.json ./drizzle-pg/meta/
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /weibogroup-collector ./cmd/weibogroup-collector

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
RUN addgroup -g 1000 -S weibogroup && adduser -u 1000 -S -G weibogroup weibogroup && \
    mkdir -p /app/bin /app/config /app/data /app/logs /app/profiles && \
    chown -R 1000:1000 /app
COPY --from=builder /weibogroup-collector /app/bin/weibogroup-collector
ENV TZ=Asia/Shanghai
USER 1000:1000
CMD ["/app/bin/weibogroup-collector"]
