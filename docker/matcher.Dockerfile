FROM golang:1.26-alpine AS builder
WORKDIR /build
RUN apk add --no-cache build-base
COPY go.mod go.sum ./
RUN go mod download
COPY internal/workerconfig ./internal/workerconfig
COPY matcher ./matcher
COPY drizzle-pg/embed.go drizzle-pg/*.sql ./drizzle-pg/
COPY drizzle-pg/meta/_journal.json ./drizzle-pg/meta/
RUN go test ./matcher && go build -trimpath -buildvcs=false -ldflags='-s -w -linkmode external -extldflags "-static"' -o /weibogroup-matcher ./matcher

FROM scratch
COPY --from=builder /weibogroup-matcher /weibogroup-matcher
USER 1000:1000
ENTRYPOINT ["/weibogroup-matcher"]
