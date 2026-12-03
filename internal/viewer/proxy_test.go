package viewer

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestLegacyProxyReportsOnlyTheConfirmedClientHop(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port"} {
			w.Header().Set(h, r.Header.Get(h))
		}
	}))
	defer upstream.Close()
	target, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := legacyProxy(target, "127.0.0.4")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ peer, client, host, proto, port string }{
		{"127.0.0.4", "192.0.2.3", "archive.example", "https", "443"},
		{"127.0.0.5", "127.0.0.5", "local.example", "http", ""},
	} {
		req := httptest.NewRequest("GET", "http://local.example/login", nil)
		req.RemoteAddr = tc.peer + ":9000"
		req.Header.Add("X-Forwarded-For", "192.0.2.2")
		req.Header.Add("X-Forwarded-For", "192.0.2.3")
		req.Header.Set("X-Forwarded-Host", "archive.example")
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("X-Forwarded-Port", "443")
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, req)
		for h, want := range map[string]string{"X-Forwarded-For": tc.client, "X-Forwarded-Host": tc.host, "X-Forwarded-Proto": tc.proto, "X-Forwarded-Port": tc.port} {
			if got := w.Header().Get(h); got != want {
				t.Errorf("%s %s = %q, want %q", tc.peer, h, got, want)
			}
		}
	}
}
