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
