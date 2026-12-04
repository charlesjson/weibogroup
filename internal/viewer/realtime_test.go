package viewer

import (
	"net/http/httptest"
	"testing"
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
