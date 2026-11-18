package main

import (
	"context"
	"database/sql"
	"os"
	"slices"
	"testing"
)

// PostgreSQL UPDATE RETURNING may follow physical row order. In particular,
// reclaiming a stale event must not let a newer event win its throttle slot.
func TestClaimOrderAndLease(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated test PostgreSQL")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `CREATE TEMP TABLE alert_events (id int PRIMARY KEY, status text, claimed_at int);
		INSERT INTO alert_events VALUES (2,'pending',NULL),(3,'processing',extract(epoch from now())::int),(1,'processing',0),(4,'dead',0)`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.QueryContext(ctx, claimSQL)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var ids []int
	for rows.Next() {
		var c claim
		if err = rows.Scan(&c.id, &c.at); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, c.id)
	}
	if err = rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(ids, []int{1, 2}) {
		t.Fatalf("claimed IDs %v", ids)
	}
}
