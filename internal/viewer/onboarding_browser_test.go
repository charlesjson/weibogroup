package viewer

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"weibogroup/internal/weiboclient"
)

func TestHasWeiboSUBCookie(t *testing.T) {
	cases := []struct {
		name    string
		cookies []weiboclient.StoredCookie
		want    bool
	}{
		{name: "empty", cookies: nil, want: false},
		{
			name: "non-weibo domain",
			cookies: []weiboclient.StoredCookie{
				{Name: "SUB", Value: "abc", Domain: ".sina.com.cn"},
			},
			want: false,
		},
		{
			name: "empty SUB value",
			cookies: []weiboclient.StoredCookie{
				{Name: "SUB", Value: "  ", Domain: ".weibo.com"},
			},
			want: false,
		},
		{
			name: "valid weibo SUB",
			cookies: []weiboclient.StoredCookie{
				{Name: "SUBP", Value: "xyz", Domain: ".weibo.com"},
				{Name: "SUB", Value: "token123", Domain: ".weibo.com"},
			},
			want: true,
		},
		{
			name: "valid subdomain weibo SUB",
			cookies: []weiboclient.StoredCookie{
				{Name: "SUB", Value: "token123", Domain: "passport.weibo.com"},
			},
			want: true,
		},
	}

	for _, tc := range cases {
		if got := hasWeiboSUBCookie(tc.cookies); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestBrowserLoginManagerLifecycle(t *testing.T) {
	mgr := newBrowserLoginManager(nil)

	ctx1, cancel1 := context.WithCancel(context.Background())
	e1, err := mgr.acquire(1, "owner-a", cancel1)
	if err != nil {
		t.Fatalf("acquire e1 failed: %v", err)
	}

	ctx2, cancel2 := context.WithCancel(context.Background())
	e2, err := mgr.acquire(2, "owner-b", cancel2)
	if err != nil {
		t.Fatalf("acquire e2 failed: %v", err)
	}

	// Global cap is 2; third distinct owner is rejected.
	_, cancel3 := context.WithCancel(context.Background())
	if _, err := mgr.acquire(3, "owner-c", cancel3); !errors.Is(err, errBrowserManagerBusy) {
		t.Fatalf("expected errBrowserManagerBusy, got %v", err)
	}
	cancel3()

	// Acquiring a new session for owner-a cancels e1 and replaces its slot once e1 releases.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-ctx1.Done()
		mgr.release(e1)
	}()

	ctx4, cancel4 := context.WithCancel(context.Background())
	e4, err := mgr.acquire(4, "owner-a", cancel4)
	if err != nil {
		t.Fatalf("owner-a replacement acquire failed: %v", err)
	}
	wg.Wait()

	// Close stops both e2 and e4 cleanly.
	go func() {
		<-ctx2.Done()
		mgr.release(e2)
	}()
	go func() {
		<-ctx4.Done()
		mgr.release(e4)
	}()

	done := make(chan struct{})
	go func() {
		mgr.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Close blocked")
	}
}
