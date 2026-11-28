package main

import (
	"context"
	"os"
	"slices"
	"testing"

	"weibogroup/internal/workerconfig"
)

// PostgreSQL UPDATE RETURNING may follow physical row order. In particular,
// reclaiming a stale event must not let a newer event win its throttle slot.
func TestClaimOrderAndLease(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated test PostgreSQL")
	}
	db, err := workerconfig.OpenDB(dsn, "matcher-test")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	ctx := context.Background()
	if _, err = db.ExecContext(ctx, `CREATE TEMP TABLE alert_events (id int PRIMARY KEY, status text, claimed_at int);
		INSERT INTO alert_events VALUES (2,'pending',NULL),(3,'processing',extract(epoch from now())::int),(1,'processing',0),(4,'dead',0)`); err != nil {
		t.Fatal(err)
	}
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatal(err)
	}
	w := worker{db: gdb}
	claims, err := w.claimEvents(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]int, len(claims))
	for i, c := range claims {
		ids[i] = c.ID
	}
	if !slices.Equal(ids, []int{1, 2}) {
		t.Fatalf("claimed IDs %v", ids)
	}
}
