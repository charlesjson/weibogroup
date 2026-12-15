package pgnotify

import (
	"context"
	"net/url"
	"testing"
	"time"
)

func TestNormalizeDSN(t *testing.T) {
	t.Setenv("PGSSLMODE", "")
	got := normalizeDSN("postgres://user:pass@localhost:5432/weibogroup", "matcher")
	u, err := url.Parse(got)
	if err != nil {
		t.Fatalf("parse normalized dsn: %v", err)
	}
	if u.Query().Get("sslmode") != "disable" {
		t.Fatalf("expected sslmode=disable, got %q", u.Query().Get("sslmode"))
	}
	if u.Query().Get("application_name") != "weibogroup-matcher-listen" {
		t.Fatalf("expected application_name=weibogroup-matcher-listen, got %q", u.Query().Get("application_name"))
	}

	explicit := normalizeDSN("postgresql://user:pass@db:5432/app?sslmode=require&application_name=custom", "matcher")
	u2, err := url.Parse(explicit)
	if err != nil {
		t.Fatalf("parse explicit dsn: %v", err)
	}
	if u2.Query().Get("sslmode") != "require" || u2.Query().Get("application_name") != "custom" {
		t.Fatalf("explicit params overwritten: %s", explicit)
	}
}

func TestSignalWakeCoalesces(t *testing.T) {
	wake := make(chan struct{}, 1)
	signalWake(wake)
	signalWake(wake)
	if len(wake) != 1 {
		t.Fatalf("expected coalesced wake length 1, got %d", len(wake))
	}
}

func TestWaitOrNotify(t *testing.T) {
	wake := make(chan struct{}, 1)
	signalWake(wake)
	start := time.Now()
	if !WaitOrNotify(context.Background(), wake, 2*time.Second) {
		t.Fatal("expected true on wake")
	}
	if time.Since(start) > 250*time.Millisecond {
		t.Fatalf("expected immediate wakeup, took %v", time.Since(start))
	}

	empty := make(chan struct{}, 1)
	if !WaitOrNotify(context.Background(), empty, 20*time.Millisecond) {
		t.Fatal("expected true on fallback timeout")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if WaitOrNotify(ctx, empty, time.Second) {
		t.Fatal("expected false on cancelled context")
	}
}

func TestNotifyNilDBSafe(t *testing.T) {
	Notify(context.Background(), nil, ChannelAlertEvents)
}
