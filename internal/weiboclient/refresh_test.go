package weiboclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func boolPtr(b bool) *bool { return &b }

func TestRefreshPeriodicRotatesAndBrowses(t *testing.T) {
	var shownIDs []string
	var sawChat, sawHot bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			if c, err := r.Cookie("SUB"); err != nil || c.Value != "sub-live" {
				http.Error(w, "missing SUB", 401)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name: "WBPSESS", Value: "wbp-rotated",
				Path: "/", MaxAge: 86400, Secure: true, HttpOnly: true,
			})
			http.SetCookie(w, &http.Cookie{
				Name: "XSRF-TOKEN", Value: "xsrf-new",
				Path: "/", Secure: true,
			})
			// Include a JS config string containing "captcha" to mirror real weibo.com SPA HTML.
			w.Write([]byte(`<html><script>window.$CONFIG={captcha:"optional"};</script></html>`))
		case r.Host == "weibo.com" && r.URL.Path == "/ajax/feed/hottimeline":
			sawHot = true
			if r.Header.Get("X-Requested-With") != "XMLHttpRequest" {
				t.Error("expected X-Requested-With on ajax hottimeline")
			}
			json.NewEncoder(w).Encode(Obj{
				"statuses": []Obj{
					{"mblogid": "AbCd1234"},
					{"mblogid": "bad!id"},
					{"mblogid": "EfGh5678"},
					{"mblogid": "IjKl9012"},
				},
			})
		case r.Host == "weibo.com" && r.URL.Path == "/ajax/statuses/show":
			shownIDs = append(shownIDs, r.URL.Query().Get("id"))
			json.NewEncoder(w).Encode(Obj{"ok": 1})
		case r.Host == "api.weibo.com" && r.URL.Path == "/chat":
			sawChat = true
			w.Write([]byte("<html>chat</html>"))
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "8014516591"}})
		default:
			t.Errorf("unexpected route: %s %s", r.Host, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	future := float64(time.Now().Add(2 * time.Hour).Unix())
	s := NewSession(localRoundTripper{addr}, []StoredCookie{
		{Name: "SUB", Value: "sub-live", Domain: ".weibo.com", Path: "/", Expires: -1, Secure: true, HTTPOnly: true},
		{Name: "SUBP", Value: "subp-live", Domain: ".weibo.com", Path: "/", Expires: -1, Secure: true},
		{Name: "WBPSESS", Value: "wbp-old", Domain: "weibo.com", Path: "/", Expires: future, Secure: true, HTTPOnly: true},
	})
	s.SetUID("8014516591")

	res, err := s.Refresh(context.Background(), RefreshOptions{
		Mode:        RefreshPeriodic,
		BrowsePosts: boolPtr(true),
		NoPause:     true,
	})
	if err != nil {
		t.Fatalf("Refresh failed: %v", err)
	}
	if !res.Refreshed || !sawHot || !sawChat {
		t.Fatalf("unexpected refresh flags: refreshed=%v hot=%v chat=%v", res.Refreshed, sawHot, sawChat)
	}
	if res.BrowsedPosts != 2 || strings.Join(shownIDs, ",") != "AbCd1234,EfGh5678" {
		t.Fatalf("unexpected browsed posts: count=%d ids=%v", res.BrowsedPosts, shownIDs)
	}
	if len(res.CookieDiff.Added) != 1 || res.CookieDiff.Added[0] != "XSRF-TOKEN@weibo.com" {
		t.Fatalf("expected XSRF-TOKEN added diff, got %+v", res.CookieDiff)
	}
	if len(res.CookieDiff.Changed) != 1 || res.CookieDiff.Changed[0] != "WBPSESS@weibo.com" {
		t.Fatalf("expected WBPSESS changed diff, got %+v", res.CookieDiff)
	}
	if res.WbpsessExpiresAt <= time.Now().Add(20*time.Hour).Unix() {
		t.Fatalf("expected extended WBPSESS expiry, got %d", res.WbpsessExpiresAt)
	}
	rev, snap := s.Jar().Snapshot()
	if rev != 1 {
		t.Fatalf("expected single revision increment, got %d", rev)
	}
	foundNew := false
	for _, c := range snap {
		if c.Name == "WBPSESS" && c.Value == "wbp-rotated" {
			foundNew = true
		}
	}
	if !foundNew {
		t.Fatal("live jar did not receive rotated WBPSESS")
	}
}

func TestRefreshAbortsOnLoginRedirectWithoutWipingSUB(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			http.Redirect(w, r, "https://weibo.com/login.php?url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "weibo.com" && r.URL.Path == "/login.php":
			// Real Weibo emits deletion cookies on /login.php — staged jar must isolate this!
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "deleted", Domain: ".weibo.com", Path: "/", MaxAge: -1})
			http.SetCookie(w, &http.Cookie{Name: "SUBP", Value: "deleted", Domain: ".weibo.com", Path: "/", MaxAge: -1})
			http.Redirect(w, r, "https://passport.weibo.com/sso/signin?entry=miniblog", 302)
		default:
			t.Errorf("should not reach %s%s after /login.php abort", r.Host, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "SUB", Value: "sub-must-survive", Domain: ".weibo.com", Path: "/", Expires: -1, Secure: true, HTTPOnly: true},
		{Name: "SUBP", Value: "subp-must-survive", Domain: ".weibo.com", Path: "/", Expires: -1, Secure: true},
	})
	s.SetUID("8014516591")

	_, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshPeriodic})
	if err != ErrAuth {
		t.Fatalf("expected ErrAuth, got %v", err)
	}
	rev, snap := s.Jar().Snapshot()
	if rev != 0 {
		t.Fatalf("expected live jar revision 0, got %d", rev)
	}
	if len(snap) != 2 || snap[0].Value != "sub-must-survive" || snap[1].Value != "subp-must-survive" {
		t.Fatalf("live SUB/SUBP mutated on failed refresh: %+v", snap)
	}
}

func TestRefreshAbortsOnVisitorRiskRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://passport.weibo.com/visitor/visitor?entry=miniblog", 302)
	}))
	defer srv.Close()

	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "SUB", Value: "keep", Domain: ".weibo.com", Path: "/", Expires: -1},
	})
	s.SetUID("8014516591")

	_, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != ErrRisk {
		t.Fatalf("expected ErrRisk, got %v", err)
	}
	rev, snap := s.Jar().Snapshot()
	if rev != 0 || len(snap) != 1 || snap[0].Value != "keep" {
		t.Fatalf("live jar mutated after risk redirect: rev=%d snap=%+v", rev, snap)
	}
}

func TestRefreshRecoverySkipsTimelineAndChecksUID(t *testing.T) {
	var hitTimeline atomic.Bool
	returnUID := "9999999"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			http.SetCookie(w, &http.Cookie{Name: "WBPSESS", Value: "staged-only", Domain: "weibo.com", Path: "/", MaxAge: 3600})
			w.Write([]byte("<html>ok</html>"))
		case r.URL.Path == "/ajax/feed/hottimeline":
			hitTimeline.Store(true)
			w.WriteHeader(500)
		case r.Host == "api.weibo.com" && r.URL.Path == "/chat":
			w.Write([]byte("<html>chat</html>"))
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": returnUID}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "WBPSESS", Value: "orig", Domain: "weibo.com", Path: "/", Expires: float64(time.Now().Add(time.Hour).Unix())},
	})
	s.SetUID("8014516591")

	// UID mismatch must discard staged WBPSESS!
	_, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != ErrAuth {
		t.Fatalf("expected ErrAuth on UID mismatch, got %v", err)
	}
	if hitTimeline.Load() {
		t.Fatal("recovery mode should not browse hottimeline")
	}
	rev, snap := s.Jar().Snapshot()
	if rev != 0 || snap[0].Value != "orig" {
		t.Fatalf("UID mismatch leaked staged cookie: rev=%d snap=%+v", rev, snap)
	}

	// Matching UID commits staged WBPSESS.
	returnUID = "8014516591"
	res, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != nil || !res.Refreshed || res.Mode != "recovery" {
		t.Fatalf("expected recovery refresh to succeed, got res=%+v err=%v", res, err)
	}
}
