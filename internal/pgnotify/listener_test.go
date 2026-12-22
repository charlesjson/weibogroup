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
	Notify(context.Background(), nil, ChannelMonitorRules)
}

func TestListenWithStatusEmptyDSN(t *testing.T) {
	wake, isConnected, closeFn := ListenWithStatus(context.Background(), "", "matcher", ChannelAlertEvents)
	defer closeFn()
	if wake == nil {
		t.Fatal("expected non-nil wake channel")
	}
	if isConnected() {
		t.Fatal("expected disconnected status for empty DSN")
	}
}

func TestWaitOrNotifyAdaptive(t *testing.T) {
	// Immediate wakeup even when connected with long healthy fallback.
	wake := make(chan struct{}, 1)
	signalWake(wake)
	start := time.Now()
	if !WaitOrNotifyAdaptive(context.Background(), wake, func() bool { return true }, 2*time.Second, 20*time.Millisecond) {
		t.Fatal("expected true on wake")
	}
	if time.Since(start) > 250*time.Millisecond {
		t.Fatalf("expected immediate wakeup, took %v", time.Since(start))
	}

	// Disconnected uses the shorter disconnectedFallback.
	empty := make(chan struct{}, 1)
	start = time.Now()
	if !WaitOrNotifyAdaptive(context.Background(), empty, func() bool { return false }, 2*time.Second, 25*time.Millisecond) {
		t.Fatal("expected true on disconnected fallback")
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("expected disconnected fallback (~25ms), took %v", elapsed)
	}

	// Connected uses healthyFallback (not disconnectedFallback).
	start = time.Now()
	if !WaitOrNotifyAdaptive(context.Background(), empty, func() bool { return true }, 60*time.Millisecond, 5*time.Millisecond) {
		t.Fatal("expected true on healthy fallback")
	}
	if elapsed := time.Since(start); elapsed < 45*time.Millisecond {
		t.Fatalf("expected healthy fallback (~60ms), returned too early in %v", elapsed)
	}

	// Nil isConnected defaults to disconnectedFallback.
	start = time.Now()
	if !WaitOrNotifyAdaptive(context.Background(), empty, nil, 2*time.Second, 20*time.Millisecond) {
		t.Fatal("expected true on nil isConnected fallback")
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("expected disconnected fallback for nil isConnected, took %v", elapsed)
	}

	// Cancelled context returns false immediately.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if WaitOrNotifyAdaptive(ctx, empty, func() bool { return true }, time.Second, time.Second) {
		t.Fatal("expected false on cancelled context")
	}
}
