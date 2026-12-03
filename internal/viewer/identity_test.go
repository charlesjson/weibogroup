package viewer

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// The limiter's local fallback shares its fixed window across concurrent requests.
func TestConcurrentAuthenticationWindow(t *testing.T) {
	l := &authLimiter{memory: map[string]authWindow{}}
	ctx := context.Background()
	var wg sync.WaitGroup
	var allowed atomic.Int32
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			retry, err := l.consume(ctx, "session", 5, 900)
			if err != nil {
				t.Error(err)
			} else if retry == 0 {
				allowed.Add(1)
			} else if retry < 1 || retry > 900 {
				t.Errorf("invalid retry %d", retry)
			}
		}()
	}
	wg.Wait()
	if allowed.Load() != 5 {
		t.Fatalf("%d attempts admitted", allowed.Load())
	}
	l.reset(ctx, "session")
	retry, err := l.consume(ctx, "session", 5, 900)
	if retry != 0 || err != nil {
		t.Fatal("reset did not start a new window")
	}
}

func TestCredentialFormatAndLength(t *testing.T) {
	p := randomToken(32)
	encoded, err := passwordHash(p)
	if err != nil {
		t.Fatal(err)
	}
	if !passwordMatches(p, encoded) || !passwordMatches(p, strings.Replace(encoded, "$16384$", "$016384$", 1)) || passwordMatches(p, encoded+"=") || passwordMatches(p+"x", encoded) {
		t.Fatal("scrypt encoding or verification mismatch")
	}
	if !passwordValid(strings.Repeat("😀", 128)) || passwordValid(strings.Repeat("😀", 129)) {
		t.Fatal("password bounds must use UTF-16 units")
	}
}

func TestNativeCookieProtocolUsesConfirmedIngress(t *testing.T) {
	peers, err := parseIngress("127.0.0.4")
	if err != nil {
		t.Fatal(err)
	}
	s := Server{ingress: peers}
	for _, tc := range []struct {
		peer, scheme string
		want         bool
	}{
		{"127.0.0.4:80", "http, https", true}, {"127.0.0.4:80", "https, http", false}, {"127.0.0.5:80", "https", false},
	} {
		r := httptest.NewRequest("GET", "http://app.example.invalid/", nil)
		r.RemoteAddr = tc.peer
		r.Header.Set("X-Forwarded-Proto", tc.scheme)
		if got := s.secure(r); got != tc.want {
			t.Errorf("%s %s: secure=%v", tc.peer, tc.scheme, got)
		}
	}
}
