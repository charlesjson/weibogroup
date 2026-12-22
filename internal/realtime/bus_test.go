package realtime

import (
	"context"
	"encoding/json"
	"net"
	"testing"
	"time"

	"weibogroup/internal/workerconfig"
)

func TestEventWireTypes(t *testing.T) {
	for _, body := range []string{
		`{"type":"group-updated","accountId":"a","groupId":"g","newestMessageId":9007199254740993}`,
		`{"type":"history-job-updated","accountId":"a","groupId":"g","status":"running","id":"7"}`,
		`{"type":"account-status","accountId":"a","online":0}`,
		`{"type":"account-status","accountId":"a"}`,
		`{"type":"unknown","accountId":"a","groupId":"g"}`,
	} {
		var e Event
		if err := json.Unmarshal([]byte(body), &e); err == nil && e.valid() {
			t.Fatalf("accepted invalid event %s", body)
		}
	}
}

func TestDisabledBus(t *testing.T) {
	b, err := New(workerconfig.Application{})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := b.Publish(context.Background(), Event{Type: GroupUpdated, AccountID: "a", GroupID: "g"}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Subscribe(context.Background()); err == nil {
		t.Fatal("unexpected subscription without Redis")
	}
	// PublishAsync on disabled bus must be a safe no-op.
	b.PublishAsync(Event{Type: GroupUpdated, AccountID: "a", GroupID: "g"})
}

func TestPublishAsyncNonBlockingWhenRedisStalls(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	// Accept TCP connections and stall without sending any RESP reply.
	stopAccept := make(chan struct{})
	defer close(stopAccept)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				<-stopAccept
			}(conn)
		}
	}()

	b, err := New(workerconfig.Application{
		RedisURL:              "redis://" + ln.Addr().String(),
		RedisChannel:          workerconfig.DefaultRedisChannel,
		RedisConnectTimeoutMS: 2000,
	})
	if err != nil {
		t.Fatalf("New bus: %v", err)
	}

	start := time.Now()
	for i := 0; i < asyncPublishQueueCap+50; i++ {
		b.PublishAsync(Event{Type: GroupUpdated, AccountID: "a", GroupID: "g"})
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("PublishAsync blocked caller for %v against stalled Redis", elapsed)
	}

	closeStart := time.Now()
	if err := b.Close(); err != nil {
		t.Fatalf("Close bus: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 500*time.Millisecond {
		t.Fatalf("Close took too long (%v) to cancel stalled async publisher", elapsed)
	}
}
