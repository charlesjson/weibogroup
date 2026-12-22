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
	if _, err = db.ExecContext(ctx, `
		CREATE TEMP TABLE accounts (account_id text PRIMARY KEY, owner_user_id text);
		CREATE TEMP TABLE messages (account_id text, group_id text, message_id text, is_deleted int DEFAULT 0, recall_placeholder int DEFAULT 0, message_types text[] DEFAULT ARRAY['text']::text[]);
		CREATE TEMP TABLE alert_events (
			id int PRIMARY KEY,
			account_id text NOT NULL DEFAULT 'a',
			group_id text NOT NULL DEFAULT 'g',
			message_id text NOT NULL DEFAULT 'm',
			source text NOT NULL DEFAULT 'realtime',
			payload_json text NOT NULL DEFAULT '{}',
			status text NOT NULL,
			priority smallint NOT NULL DEFAULT 0,
			claimed_at int,
			created_at int NOT NULL DEFAULT 0
		);
		INSERT INTO alert_events (id, message_id, status, priority, claimed_at) VALUES
			(2,'m2','pending',0,NULL),
			(3,'m3','processing',0,extract(epoch from now())::int),
			(1,'m1','processing',0,0),
			(4,'m4','dead',0,0),
			(5,'m5','pending',100,NULL),
			(6,'m6','pending',-10,NULL)`); err != nil {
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
	if !slices.Equal(ids, []int{5, 1, 2, 6}) {
		t.Fatalf("claimed IDs %v, want [5 1 2 6]", ids)
	}
}
