package main

import (
	"context"
	"os"
	"runtime"
	"testing"
	"time"

	"weibogroup/internal/workerconfig"
)

// Invoked by the collector integration test with its own temporary schema.
// A fresh process performs both recovery and one complete consumption pass.
func TestCollectorMatcherPass(t *testing.T) {
	dsn := os.Getenv("COLLECTOR_FIXTURE_SCHEMA_URL")
	if dsn == "" {
		t.Skip("run by collector integration test")
	}
	db, err := workerconfig.OpenDB(dsn, "collector-fixture")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := backfill(gdb)(ctx); err != nil {
		t.Fatal(err)
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	regex := newRegexEngine()
	defer regex.close()
	w := worker{db: gdb, zone: time.UTC, regex: regex}
	for {
		more, err := w.tick(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if !more {
			break
		}
	}
}
