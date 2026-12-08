package collector

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

func TestMaintenanceProbeRecoversViaSSOWhenCookiesPresentAndLatchesOtherwise(t *testing.T) {
	var allowSSO atomic.Bool
	allowSSO.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "api.weibo.com" && r.URL.Path == "/webim/query_primary_info.json":
			c, err := r.Cookie("SUB")
			if err != nil || c.Value != "sub-fresh" {
				json.NewEncoder(w).Encode(map[string]any{"error": "Auth failed", "error_code": 21301})
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"profile": map[string]any{"id": "7464187195"}})
		case r.Host == "weibo.com" && r.URL.Path == "/":
			if c, err := r.Cookie("SUB"); err == nil && c.Value == "sub-fresh" {
				w.Write([]byte("<html>ok</html>"))
				return
			}
			http.Redirect(w, r, "https://login.sina.com.cn/sso/login.php?gateway=1&useticket=1&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "login.sina.com.cn" && r.URL.Path == "/sso/login.php":
			if !allowSSO.Load() {
				w.Write([]byte(`<html><meta http-equiv="refresh" content="0; url=&#39;https://weibo.com/?retcode=6102&#39;"/></html>`))
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "ALC", Value: "alc-fresh", Domain: "login.sina.com.cn", Path: "/", MaxAge: 30 * 86400})
			http.Redirect(w, r, "https://passport.weibo.com/sso/crossdomain?ticket=ST-probe&url=https%3A%2F%2Fweibo.com%2F", 302)
		case r.Host == "passport.weibo.com" && r.URL.Path == "/sso/crossdomain":
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-fresh", Domain: ".weibo.com", Path: "/", MaxAge: 365 * 86400})
			http.Redirect(w, r, "https://weibo.com/", 302)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	store, queries := newRecordedStore(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	future := float64(time.Now().Add(20 * 24 * time.Hour).Unix())
	initCookies := []weiboclient.StoredCookie{
		{Name: "SUB", Value: "sub-expired", Domain: ".weibo.com", Path: "/", Expires: future},
		{Name: "ALC", Value: "alc-old", Domain: "login.sina.com.cn", Path: "/", Expires: future},
	}
	rawJSON, _ := json.Marshal(initCookies)
	prev := string(rawJSON)

	sess := weiboclient.NewSession(localTestRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, initCookies)
	sess.SetUID("7464187195")
	acc := RuntimeAccount{ID: "7464187195", OwnerUserID: "owner-1", ConfigID: "7464187195", SessionGeneration: 1}
	syncer := NewCookieSyncer(store, acc, "7464187195", "test-owner", sess, &prev, nil)

	now := time.Unix(1_700_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode:           GovernorEnforce,
		Burst:          3,
		RefillInterval: 10 * time.Millisecond,
		CooldownBase:   time.Second,
		CooldownMax:    5 * time.Second,
		JitterRatio:    0,
		Now:            func() time.Time { return now },
	})
	gov.SetSessionStatus(AccountStatusActive)

	client := &WeiboClient{Session: sess, Syncer: syncer, Governor: gov}
	scheduler := NewLatestScheduler(store, client, nil, nil, acc.ID, 20, log)
	cfg := workerconfig.Application{PollIntervalMS: 60000, ContactSyncIntervalMS: 900000}
	maint := NewAccountMaintenance(store, client, nil, acc, scheduler, cfg, nil, log)
	defer maint.Stop()

	// Trip breaker with an auth error from Latest, then advance past cooldown so ShouldProbe() is true.
	gov.RecordOutcome(ClassLatest, OutcomeAuth)
	now = now.Add(2 * time.Second)
	if !gov.ShouldProbe() {
		t.Fatal("expected governor probe to be due")
	}

	maint.RunPass(context.Background())

	if gov.SessionStatus() != AccountStatusActive || gov.BreakerState() != BreakerClosed {
		t.Fatalf("expected SSO probe recovery to restore active/closed, got %s/%s", gov.SessionStatus(), gov.BreakerState())
	}
	rotated := false
	for _, q := range *queries {
		if strings.Contains(q.SQL, `UPDATE "accounts" SET "cookies_json"`) {
			rotated = true
			break
		}
	}
	if !rotated {
		t.Fatal("expected CookieSyncer to persist rotated SSO cookies to PostgreSQL")
	}

	// Now verify retcode=6102 latches needs-login.
	allowSSO.Store(false)
	// Simulate expired SUB again by resetting jar to stale SUB + ALC.
	sess2 := weiboclient.NewSession(localTestRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, initCookies)
	sess2.SetUID("7464187195")
	gov2 := NewGovernor(GovernorOptions{
		Mode:           GovernorEnforce,
		Burst:          3,
		RefillInterval: 10 * time.Millisecond,
		CooldownBase:   time.Second,
		CooldownMax:    5 * time.Second,
		JitterRatio:    0,
		Now:            func() time.Time { return now },
	})
	gov2.SetSessionStatus(AccountStatusActive)
	client2 := &WeiboClient{Session: sess2, Governor: gov2}
	maint2 := NewAccountMaintenance(store, client2, nil, acc, NewLatestScheduler(store, client2, nil, nil, acc.ID, 20, log), cfg, nil, log)
	defer maint2.Stop()

	gov2.RecordOutcome(ClassLatest, OutcomeAuth)
	now = now.Add(2 * time.Second)
	maint2.RunPass(context.Background())

	if gov2.SessionStatus() != AccountStatusNeedsLogin {
		t.Fatalf("expected needs-login when SSO returns retcode=6102, got %s", gov2.SessionStatus())
	}
}
