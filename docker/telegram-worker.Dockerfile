FROM golang:1.26-alpine AS builder
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY internal/workerconfig ./internal/workerconfig
COPY rpc/*.go ./rpc/
COPY telegramworker ./telegramworker
COPY drizzle-pg/embed.go drizzle-pg/*.sql ./drizzle-pg/
COPY drizzle-pg/meta/_journal.json ./drizzle-pg/meta/
RUN CGO_ENABLED=0 go test ./telegramworker && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /weibogroup-telegram-worker ./telegramworker

FROM scratch
COPY --from=builder /weibogroup-telegram-worker /
USER 1000:1000
ENTRYPOINT ["/weibogroup-telegram-worker"]
