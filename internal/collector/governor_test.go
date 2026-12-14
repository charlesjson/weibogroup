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
)

func TestGovernorBreakerAndRecoveryHandshake(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode:           GovernorEnforce,
		Burst:          2,
		RefillInterval: 100 * time.Millisecond,
		LatestHeadroom: 0,
		CooldownBase:   time.Second,
		CooldownMax:    5 * time.Second,
		JitterRatio:    0,
		Now:            func() time.Time { return now },
	})
	gov.SetSessionStatus(AccountStatusActive)

	// Trip breaker on auth outcome from background job -> moves open then half-open after cooldown.
	gov.RecordOutcome(ClassJob, OutcomeAuth)
	if gov.BreakerState() != BreakerOpen || !gov.ShouldPauseBackgroundWork() {
		t.Fatalf("expected breaker open & paused, got state=%s paused=%v", gov.BreakerState(), gov.ShouldPauseBackgroundWork())
	}
	now = now.Add(time.Second)
	if !gov.ShouldProbe() || gov.BreakerState() != BreakerHalfOpen {
		t.Fatalf("expected half-open probe ready, got %s", gov.BreakerState())
	}

	// Probe returns malformed -> reserve recovery token -> complete recovery.
	_ = gov.ExecuteProbe(context.Background(), func() error { return weiboclient.ErrMalformed })
	tok := gov.BeginSessionRecovery()
	if tok == nil {
		t.Fatal("expected recovery token at half-open boundary")
	}
	if gov.BeginSessionRecovery() != nil {
		t.Fatal("expected duplicate BeginSessionRecovery to return nil")
	}
	if !gov.RecoverSession(tok) {
		t.Fatal("expected RecoverSession to succeed")
	}
	if gov.SessionStatus() != AccountStatusActive || gov.BreakerState() != BreakerClosed {
		t.Fatalf("expected active/closed after recovery, got %s/%s", gov.SessionStatus(), gov.BreakerState())
	}

	// Probe error with explicit ErrAuth latches needs-login.
	gov.RecordOutcome(ClassJob, OutcomeAuth)
	now = now.Add(2 * time.Second)
	_ = gov.ExecuteProbe(context.Background(), func() error { return weiboclient.ErrAuth })
	if gov.SessionStatus() != AccountStatusNeedsLogin {
		t.Fatalf("expected needs-login after auth probe failure, got %s", gov.SessionStatus())
	}
}

func TestGovernorRecordExternalRequestsPrunesOldEntries(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode: GovernorObserve,
		Now:  func() time.Time { return now },
	})
	gov.RecordExternalRequests(5)
	now = now.Add(2 * time.Minute)
	gov.RecordExternalRequests(2)

	gov.mu.Lock()
	n := len(gov.requestTimes)
	gov.mu.Unlock()
	if n != 2 {
		t.Fatalf("expected old requestTimes pruned to 2, got %d", n)
	}
	if snap := gov.Snapshot(); snap.RequestsLastMin != 2 {
		t.Fatalf("expected RequestsLastMin=2, got %d", snap.RequestsLastMin)
	}
}

func TestAccountSupervisorReconcileRestartsCanceledDrainingWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var enabled atomic.Bool
	enabled.Store(true)
	var starts atomic.Int32
	unblockFirst := make(chan struct{})
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})

	sup := NewAccountSupervisor(
		ctx,
		func(context.Context) ([]RuntimeAccount, error) {
			if !enabled.Load() {
				return nil, nil
			}
			return []RuntimeAccount{{ID: "acc-1", ConfigID: "acc-1", SessionGeneration: 1}}, nil
		},
		func(wctx context.Context, _ RuntimeAccount) (AccountRunOutcome, error) {
			n := starts.Add(1)
			if n == 1 {
				close(firstStarted)
				<-wctx.Done()
				<-unblockFirst
				return OutcomeInterrupted, nil
			}
			close(secondStarted)
			<-wctx.Done()
			return OutcomeInterrupted, nil
		},
		10*time.Millisecond,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	defer sup.StopAll()

	sup.Reconcile(ctx)
	<-firstStarted

	// Disable -> cancels first worker, which remains draining on unblockFirst.
	enabled.Store(false)
	sup.Reconcile(ctx)

	// Re-enable with same SessionGeneration while first worker is still draining.
	enabled.Store(true)
	reconciled := make(chan struct{})
	go func() {
		sup.Reconcile(ctx)
		close(reconciled)
	}()
	time.Sleep(20 * time.Millisecond)
	close(unblockFirst)
	<-reconciled

	select {
	case <-secondStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected Reconcile to restart re-enabled worker after canceled worker finished draining")
	}
}

type localRT struct{ addr string }

func (l localRT) RoundTrip(r *http.Request) (*http.Response, error) {
	rr := r.Clone(r.Context())
	rr.Host = r.URL.Host
	rr.URL.Host = l.addr
	rr.URL.Scheme = "http"
	return http.DefaultTransport.RoundTrip(rr)
}

func TestReadLivePostWithoutGovernor(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ajax/statuses/show" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":        "5555",
				"idstr":     "5555",
				"text_raw":  "hello without governor",
				"user":      map[string]any{"screen_name": "Tester"},
				"isLongText": false,
			})
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	sess := weiboclient.NewSession(localRT{strings.TrimPrefix(srv.URL, "http://")}, nil)
	res, code := readLivePost(context.Background(), &WeiboClient{Session: sess}, "https://weibo.com/detail/5555")
	if code != "" || res == nil || res.Post.Text != "hello without governor" {
		t.Fatalf("readLivePost failed without governor: res=%+v code=%q", res, code)
	}
}

func TestRecordProbeErrorBackoffAndBuildPostBodyDeletedNumber(t *testing.T) {
	now := time.Unix(2_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode:           GovernorEnforce,
		Burst:          2,
		RefillInterval: 100 * time.Millisecond,
		CooldownBase:   time.Second,
		CooldownMax:    10 * time.Second,
		JitterRatio:    0,
		Now:            func() time.Time { return now },
	})
	gov.SetSessionStatus(AccountStatusActive)

	gov.RecordProbeError(weiboclient.ErrRateLimit)
	if gov.BreakerState() != BreakerOpen || gov.ShouldProbe() {
		t.Fatalf("expected ErrRateLimit probe failure to trip breaker, got state=%s", gov.BreakerState())
	}
	now = now.Add(2 * time.Second)
	gov.RecordProbeError(weiboclient.ErrNetwork)
	if gov.BreakerState() != BreakerOpen || gov.ShouldProbe() {
		t.Fatalf("expected ErrNetwork probe failure to trip breaker, got state=%s", gov.BreakerState())
	}
	gov.RecordProbeError(weiboclient.ErrMalformed)
	if gov.BreakerState() != BreakerHalfOpen {
		t.Fatalf("expected ErrMalformed probe failure to stay half-open for recovery, got state=%s", gov.BreakerState())
	}

	body := buildPostBody(map[string]any{
		"idstr":    "98765",
		"text_raw": "intact post",
		"deleted":  json.Number("0"),
		"user":     map[string]any{"screen_name": "Author"},
	}, "98765", 0)
	if body == nil || !body.Complete {
		t.Fatalf("expected json.Number(\"0\") deleted flag to produce Complete=true, got %+v", body)
	}

	if got := historyIngestSource("initial-backfill"); got != "startup" {
		t.Fatalf("initial-backfill mapped to %q, want startup", got)
	}
	if got := historyIngestSource("backfill"); got != "backfill" {
		t.Fatalf("backfill mapped to %q, want backfill", got)
	}
	if got := historyIngestSource("catchup"); got != "catchup" {
		t.Fatalf("catchup mapped to %q, want catchup", got)
	}
	if got := historyIngestSource("manual"); got != "manual-history" {
		t.Fatalf("default mapped to %q, want manual-history", got)
	}
}
