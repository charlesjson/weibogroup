package collector

import (
	"context"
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
