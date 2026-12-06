package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"testing"

	_ "github.com/lib/pq"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

func TestQueryHandoffTargetParity(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PostgreSQL handoff query test")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	defer db.Close()
	orm, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatalf("open gorm: %v", err)
	}

	ctx := context.Background()
	var wantTarget json.RawMessage
	var wantUnsettled int64
	if err := db.QueryRowContext(ctx, viewer.ApprovedStoreQuery).Scan(&wantTarget, &wantUnsettled); err != nil {
		t.Fatalf("query ApprovedStoreQuery: %v", err)
	}
	gotTarget, gotUnsettled, err := queryHandoffTarget(ctx, orm)
	if err != nil {
		t.Fatalf("queryHandoffTarget: %v", err)
	}
	if !bytes.Equal(wantTarget, gotTarget) || wantUnsettled != gotUnsettled {
		t.Fatalf("handoff query mismatch:\nwant=%s unsettled=%d\ngot =%s unsettled=%d", wantTarget, wantUnsettled, gotTarget, gotUnsettled)
	}
}
