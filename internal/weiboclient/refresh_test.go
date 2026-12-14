package weiboclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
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

func TestRefreshFollowsSinaSSORenewalChain(t *testing.T) {
	var subValid atomic.Bool
	var sawCrossdomainCom, sawCrossdomainCn atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			if subValid.Load() {
				w.Write([]byte("<html>ok</html>"))
				return
			}
			http.Redirect(w, r, "https://login.sina.com.cn/sso/login.php?url=https%3A%2F%2Fweibo.com%2F&gateway=1&service=miniblog&entry=miniblog&useticket=1&returntype=META", 302)
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			alc, err := r.Cookie("ALC")
			if err != nil || alc.Value != "alc-old" {
				w.Write([]byte(`<html><meta http-equiv="refresh" content="0; url=&#39;https://weibo.com/?retcode=6102&#39;"/></html>`))
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "alc-rotated", Domain: "login.sina.com.cn", Path: "/", MaxAge: 30 * 86400, Secure: true, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-sina-new", Domain: ".sina.com.cn", Path: "/", MaxAge: 365 * 86400, Secure: true, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: "SUBP", Value: "subp-sina-new", Domain: ".sina.com.cn", Path: "/", MaxAge: 7 * 86400, Secure: true})
			http.Redirect(w, r, "https://passport.weibo.com/sso/crossdomain?entry=miniblog&action=login&ticket=ST-test-1&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "passport.weibo.com" && r.URL.Path == "/sso/crossdomain":
			sawCrossdomainCom.Store(true)
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-weibo-new", Domain: ".weibo.com", Path: "/", MaxAge: 365 * 86400, Secure: true, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: "SUBP", Value: "subp-weibo-new", Domain: ".weibo.com", Path: "/", MaxAge: 365 * 86400, Secure: true})
			http.SetCookie(w, &http.Cookie{Name: "ALF", Value: "alf-new", Domain: ".weibo.com", Path: "/", MaxAge: 30 * 86400, Secure: true})
			http.Redirect(w, r, "https://passport.weibo.cn/sso/crossdomain?entry=miniblog&action=login&ticket=ST-test-2&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "passport.weibo.cn" && r.URL.Path == "/sso/crossdomain":
			sawCrossdomainCn.Store(true)
			subValid.Store(true)
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-cn-new", Domain: ".weibo.cn", Path: "/", MaxAge: 365 * 86400, Secure: true, HttpOnly: true})
			http.Redirect(w, r, "https://weibo.com/", 302)
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			c, err := r.Cookie("SUB")
			if err != nil || c.Value != "sub-weibo-new" {
				json.NewEncoder(w).Encode(Obj{"error": "Auth failed", "error_code": 21301})
				return
			}
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "7464187195"}})
		default:
			t.Errorf("unexpected route: %s%s", r.Host, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	future := float64(time.Now().Add(20 * 24 * time.Hour).Unix())
	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "SUB", Value: "sub-expired", Domain: ".weibo.com", Path: "/", Expires: future, Secure: true, HTTPOnly: true},
		{Name: "ALC", Value: "alc-old", Domain: "login.sina.com.cn", Path: "/", Expires: future, Secure: true, HTTPOnly: true},
	})
	s.SetUID("7464187195")

	res, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != nil {
		t.Fatalf("Refresh failed: %v", err)
	}
	if !res.Refreshed || !sawCrossdomainCom.Load() || !sawCrossdomainCn.Load() {
		t.Fatalf("expected full crossdomain renewal, refreshed=%v com=%v cn=%v", res.Refreshed, sawCrossdomainCom.Load(), sawCrossdomainCn.Load())
	}
	_, snap := s.Jar().Snapshot()
	got := map[string]string{}
	for _, c := range snap {
		got[c.Name+"@"+c.Domain] = c.Value
	}
	if got["ALC@.login.sina.com.cn"] != "alc-rotated" || got["SUB@.weibo.com"] != "sub-weibo-new" || got["SUBP@.sina.com.cn"] != "subp-sina-new" {
		t.Fatalf("expected rotated SSO cookies in live jar, got %+v", got)
	}
}

func TestRefreshProactiveSSORenewalBeforeSubpExpiry(t *testing.T) {
	var hitSinaLogin atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			hitSinaLogin.Store(true)
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "alc-fresh", Domain: "login.sina.com.cn", Path: "/", MaxAge: 30 * 86400, Secure: true, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: "SUBP", Value: "subp-fresh", Domain: ".sina.com.cn", Path: "/", MaxAge: 7 * 86400, Secure: true})
			http.Redirect(w, r, "https://passport.weibo.com/sso/crossdomain?ticket=ST-proactive&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "passport.weibo.com" && r.URL.Path == "/sso/crossdomain":
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-fresh", Domain: ".weibo.com", Path: "/", MaxAge: 365 * 86400, Secure: true, HttpOnly: true})
			http.Redirect(w, r, "https://weibo.com/", 302)
		case r.Host == "weibo.com" && r.URL.Path == "/":
			w.Write([]byte("<html>ok</html>"))
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "7464187195"}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	soon := float64(time.Now().Add(6 * time.Hour).Unix())
	later := float64(time.Now().Add(20 * 24 * time.Hour).Unix())
	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "ALC", Value: "alc-old", Domain: "login.sina.com.cn", Path: "/", Expires: later, Secure: true, HTTPOnly: true},
		{Name: "SUBP", Value: "subp-old", Domain: ".sina.com.cn", Path: "/", Expires: soon, Secure: true},
		{Name: "SUB", Value: "sub-old", Domain: ".weibo.com", Path: "/", Expires: later, Secure: true, HTTPOnly: true},
	})
	s.SetUID("7464187195")

	res, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshPeriodic, NoPause: true})
	if err != nil {
		t.Fatalf("proactive Refresh failed: %v", err)
	}
	if !hitSinaLogin.Load() || !res.Refreshed {
		t.Fatalf("expected proactive Sina SSO renewal, hitSinaLogin=%v refreshed=%v", hitSinaLogin.Load(), res.Refreshed)
	}
}

func TestRefreshSinaSSORetcode6102ReturnsAuthWithoutWipingLiveJar(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			http.Redirect(w, r, "https://login.sina.com.cn/sso/login.php?url=https%3A%2F%2Fweibo.com%2F&gateway=1&useticket=1", 302)
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "deleted", Domain: "login.sina.com.cn", Path: "/", MaxAge: -1})
			w.Write([]byte(`<html><head><meta http-equiv="refresh" content="0; url=&#39;https://weibo.com/?sudaref=weibo.com&display=0&retcode=6102&#39;"/></head></html>`))
		default:
			t.Errorf("unexpected route: %s%s", r.Host, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	future := float64(time.Now().Add(20 * 24 * time.Hour).Unix())
	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "ALC", Value: "alc-keep", Domain: "login.sina.com.cn", Path: "/", Expires: future},
		{Name: "SUB", Value: "sub-keep", Domain: ".weibo.com", Path: "/", Expires: future},
	})
	s.SetUID("7464187195")

	_, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != ErrAuth {
		t.Fatalf("expected ErrAuth on retcode=6102, got %v", err)
	}
	rev, snap := s.Jar().Snapshot()
	if rev != 0 || len(snap) != 2 {
		t.Fatalf("live jar mutated on retcode=6102: rev=%d snap=%+v", rev, snap)
	}
}

func TestRestoreRecoversExpiredSubViaSinaSSO(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			c, err := r.Cookie("SUB")
			if err != nil || c.Value != "sub-fresh" {
				json.NewEncoder(w).Encode(Obj{"error": "Auth failed", "error_code": 21301})
				return
			}
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "7464187195", "screen_name": "Recovered"}})
		case r.Host == "weibo.com" && r.URL.Path == "/":
			if c, err := r.Cookie("SUB"); err == nil && c.Value == "sub-fresh" {
				w.Write([]byte("<html>ok</html>"))
				return
			}
			http.Redirect(w, r, "https://login.sina.com.cn/sso/login.php?gateway=1&useticket=1&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "alc-new", Domain: "login.sina.com.cn", Path: "/", MaxAge: 30 * 86400})
			http.Redirect(w, r, "https://passport.weibo.com/sso/crossdomain?ticket=ST-restore&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "passport.weibo.com" && r.URL.Path == "/sso/crossdomain":
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-fresh", Domain: ".weibo.com", Path: "/", MaxAge: 365 * 86400})
			http.Redirect(w, r, "https://weibo.com/", 302)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	future := float64(time.Now().Add(20 * 24 * time.Hour).Unix())
	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, nil)
	primary, err := s.Restore(context.Background(), "7464187195", []StoredCookie{
		{Name: "SUB", Value: "sub-expired", Domain: ".weibo.com", Path: "/", Expires: future},
		{Name: "ALC", Value: "alc-old", Domain: "login.sina.com.cn", Path: "/", Expires: future},
	})
	if err != nil {
		t.Fatalf("Restore failed: %v", err)
	}
	if AsID(Object(Object(primary)["profile"])["id"]) != "7464187195" {
		t.Fatalf("unexpected primary profile: %+v", primary)
	}
	if rev, _ := s.Jar().Snapshot(); rev == 0 {
		t.Fatal("expected Restore SSO recovery to advance jar revision for CookieSyncer")
	}
}

func TestSetCookiesParsesSinaFullWeekdayExpiresAndALFValueFallback(t *testing.T) {
	gmt := time.FixedZone("GMT", 0)
	subpExp := time.Now().In(gmt).Add(7 * 24 * time.Hour).Truncate(time.Second)
	rawExpires := subpExp.Format("Monday, 02-Jan-2006 15:04:05 MST")

	resp := &http.Response{
		Header: http.Header{
			"Set-Cookie": []string{
				"SUBP=subp-sina; expires=" + rawExpires + "; path=/; domain=.sina.com.cn; secure; SameSite=None",
			},
		},
	}
	parsed := resp.Cookies()
	if len(parsed) != 1 || !parsed[0].Expires.IsZero() || parsed[0].RawExpires != rawExpires {
		t.Fatalf("expected Go http.Response.Cookies to leave RawExpires=%q, got %+v", rawExpires, parsed)
	}

	jar := NewJar([]StoredCookie{
		{Name: "ALC", Value: "alc-live", Domain: ".login.sina.com.cn", Path: "/", Expires: -1},
	})
	u, _ := url.Parse("https://login.sina.com.cn/sso/login.php")
	jar.SetCookies(u, parsed)

	if got := jar.SinaSubpExpiresAt(); got != subpExp.Unix() {
		t.Fatalf("expected SinaSubpExpiresAt=%d, got %d", subpExp.Unix(), got)
	}

	// Also verify ALF numeric value fallback when ALF is stored as a session cookie (-1)
	// and SUBP is absent: ALF <= 24d remaining should trigger ShouldProactivelyRenewSSO.
	alfExp := time.Now().Add(23 * 24 * time.Hour).Unix()
	jar2 := NewJar([]StoredCookie{
		{Name: "ALC", Value: "alc-live", Domain: ".login.sina.com.cn", Path: "/", Expires: -1},
		{Name: "ALF", Value: strconv.FormatInt(alfExp, 10), Domain: ".weibo.com", Path: "/", Expires: -1},
	})
	if got := jar2.WeiboAlfExpiresAt(); got != alfExp {
		t.Fatalf("expected WeiboAlfExpiresAt=%d via value fallback, got %d", alfExp, got)
	}
	if !jar2.ShouldProactivelyRenewSSO(time.Now()) {
		t.Fatal("expected ShouldProactivelyRenewSSO=true when ALF has <= 24d remaining")
	}
}

func TestRefreshRecoveryFallsBackToSinaSSOOnLoginRedirect(t *testing.T) {
	var subRenewed atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "weibo.com" && r.URL.Path == "/":
			if subRenewed.Load() {
				w.Write([]byte("<html>ok</html>"))
				return
			}
			http.Redirect(w, r, "https://weibo.com/login.php", 302)
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			subRenewed.Store(true)
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "alc-rotated", Domain: ".login.sina.com.cn", Path: "/", MaxAge: 86400})
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-fresh", Domain: ".weibo.com", Path: "/", MaxAge: 86400})
			w.Write([]byte(`<script>location.replace("https://weibo.com/")</script>`))
		case r.Host == "api.weibo.com" && r.URL.Path == "/chat":
			w.Write([]byte("<html>chat</html>"))
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			if !subRenewed.Load() {
				w.WriteHeader(401)
				return
			}
			_ = json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "8014516591"}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	future := float64(time.Now().Add(7 * 24 * time.Hour).Unix())
	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, []StoredCookie{
		{Name: "SUB", Value: "sub-expired", Domain: ".weibo.com", Path: "/", Expires: future},
		{Name: "ALC", Value: "alc-old", Domain: ".login.sina.com.cn", Path: "/", Expires: future},
	})
	s.SetUID("8014516591")

	res, err := s.Refresh(context.Background(), RefreshOptions{Mode: RefreshRecovery})
	if err != nil || res == nil || !res.Refreshed {
		t.Fatalf("expected RefreshRecovery to fall back to Sina SSO on /login.php redirect, got res=%+v err=%v", res, err)
	}
}
