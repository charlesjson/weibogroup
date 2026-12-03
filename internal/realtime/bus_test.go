package realtime

import (
	"context"
	"encoding/json"
	"testing"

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
}
