FROM golang:1.26-alpine AS builder
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY internal/workerconfig ./internal/workerconfig
COPY rpc/*.go ./rpc/
COPY analysisworker/*.go analysisworker/catalog.json ./analysisworker/
COPY src/weibo/certs ./src/weibo/certs
COPY drizzle-pg/embed.go drizzle-pg/*.sql ./drizzle-pg/
COPY drizzle-pg/meta/_journal.json ./drizzle-pg/meta/
RUN CGO_ENABLED=0 go test ./analysisworker && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /weibogroup-analysis-worker ./analysisworker

FROM scratch
COPY --from=builder /weibogroup-analysis-worker /
USER 1000:1000
ENTRYPOINT ["/weibogroup-analysis-worker"]
