package viewer

import (
	"fmt"
	"github.com/gorilla/websocket"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestWebsocketOriginUsesTrustedDynamicPort(t *testing.T) {
	s := &Server{}
	s.ingress, _ = parseIngress("127.0.0.1")
	for _, tc := range []struct {
		origin, remote, host, forwarded, port string
		ok                                    bool
	}{
		{"https://archive.test:34567", "127.0.0.1:1234", "archive.test:34567", "https", "34567", true},
		{"https://archive.test:34567", "127.0.0.1:1234", "archive.test", "https", "34567", true},
		{"https://archive.test", "127.0.0.1:1234", "archive.test:34567", "https", "34567", false},
		{"https://archive.test:34567", "192.0.2.1:1234", "archive.test:34567", "https", "34567", false},
		{"", "127.0.0.1:1234", "archive.test", "https", "443", false},
		{"https://archive.test:443", "127.0.0.1:1234", "archive.test", "https", "443", true},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+"/ws", nil)
		r.RemoteAddr = tc.remote
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("X-Forwarded-Proto", tc.forwarded)
		r.Header.Set("X-Forwarded-Port", tc.port)
		if got := s.websocketOrigin(r); got != tc.ok {
			t.Errorf("origin %q remote %q: %v", tc.origin, tc.remote, got)
		}
	}
}

func TestSlowRealtimeConsumerReleasesWriter(t *testing.T) {
	done := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			done <- err
			return
		}
		defer ws.Close()
		peer := &realtimePeer{socket: ws}
		for i := 0; i < 128; i++ {
			if err := peer.send(object{"window": strings.Repeat("x", 256*1024)}); err != nil {
				done <- nil
				return
			}
		}
		done <- fmt.Errorf("slow peer accepted all buffered frames")
	}))
	defer server.Close()
	client, _, err := websocket.DefaultDialer.Dial(strings.Replace(server.URL, "http:", "ws:", 1), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	// Deliberately do not read after the successful upgrade.
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("slow consumer retained writer")
	}
}

func TestAITaskStageFingerprintAndEventPayload(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	i64Ptr := func(v int64) *int64 { return &v }

	if st := computeAITaskStage("running", 1, 3, nil, nil); st != "mapping" {
		t.Fatalf("expected mapping stage, got %q", st)
	}
	if st := computeAITaskStage("running", 3, 3, strPtr("thinking..."), nil); st != "thinking" {
		t.Fatalf("expected thinking stage, got %q", st)
	}
	if st := computeAITaskStage("running", 1, 1, nil, nil); st != "thinking" {
		t.Fatalf("expected running without content to be thinking stage, got %q", st)
	}
	if st := computeAITaskStage("running", 3, 3, strPtr("thinking..."), strPtr("Hello")); st != "answering" {
		t.Fatalf("expected answering stage once content arrives, got %q", st)
	}
	if st := computeAITaskStage("queued", 0, 0, nil, nil); st != "" {
		t.Fatalf("expected empty stage for queued job without output, got %q", st)
	}

	row1 := aiTaskRow{
		ID:                 "job-1",
		AccountID:          "acc1",
		GroupID:            "grp1",
		Status:             "running",
		ProcessedChunks:    1,
		TotalChunks:        1,
		ReasoningContent:   strPtr("step 1"),
		Content:            nil,
		ThinkingDurationMS: i64Ptr(500),
	}
	fp1 := aiTaskFingerprint(row1, "thinking")
	if fp1 != aiTaskFingerprint(row1, "thinking") {
		t.Fatal("identical row produced different fingerprint")
	}

	row2 := row1
	row2.ReasoningContent = strPtr("step 1 -> step 2")
	if fp2 := aiTaskFingerprint(row2, "thinking"); fp2 == fp1 {
		t.Fatal("reasoning update must change fingerprint")
	}

	row3 := row1
	row3.Content = strPtr("Answer starts")
	fp3 := aiTaskFingerprint(row3, "answering")
	if fp3 == fp1 {
		t.Fatal("content/stage update must change fingerprint")
	}

	ev := buildAITaskEvent(row3, "answering")
	if ev["type"] != "task-updated" || ev["task"] != "ai" || ev["stage"] != "answering" ||
		ev["reasoningContent"] != "step 1" || ev["content"] != "Answer starts" || ev["thinkingDurationMs"] != int64(500) {
		t.Fatalf("unexpected task-updated event payload: %+v", ev)
	}
}
