package collector

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestFidBackoffSchedule(t *testing.T) {
	cases := []struct {
		attempts int
		want     time.Duration
	}{
		{0, 10 * time.Minute},
		{1, 10 * time.Minute},
		{2, 30 * time.Minute},
		{3, 2 * time.Hour},
		{4, 12 * time.Hour},
		{5, 24 * time.Hour},
		{9, 24 * time.Hour},
	}
	for _, tc := range cases {
		if got := fidBackoff(tc.attempts); got != tc.want {
			t.Fatalf("attempts=%d: expected %v, got %v", tc.attempts, tc.want, got)
		}
	}
}

func TestFidQueueNegativeCacheSkipsRetriesUntilBackoffExpiresAndClearsOnSuccess(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	var calls atomic.Int32
	var shouldFail atomic.Bool
	shouldFail.Store(true)
	var upserted atomic.Int32

	q := NewFidWorkQueue(nil, nil, nil)
	q.now = func() time.Time { return now }
	q.fetchMeta = func(ctx context.Context, fid string) (any, error) {
		calls.Add(1)
		if shouldFail.Load() {
			return nil, errors.New("temporary 404")
		}
		return map[string]any{"filename": "report.pdf"}, nil
	}
	q.upsertAssets = func(ctx context.Context, assets []StoredAsset) error {
		upserted.Add(int32(len(assets)))
		return nil
	}

	mids := map[string]struct{}{"m1": {}}
	// First attempt fails -> recorded with 10m backoff.
	q.Enqueue("acc1", "grp1", "fid123", mids)
	waitUntil(t, time.Second, func() bool { return calls.Load() == 1 && q.activeCount() == 0 })

	// Immediate re-enqueue inside 10m backoff must be skipped.
	now = now.Add(5 * time.Minute)
	q.Enqueue("acc1", "grp1", "fid123", mids)
	time.Sleep(20 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("expected skipped enqueue during backoff, calls=%d", calls.Load())
	}

	// Past 10m backoff -> runs second attempt and backs off 30m.
	now = now.Add(6 * time.Minute)
	q.Enqueue("acc1", "grp1", "fid123", mids)
	waitUntil(t, time.Second, func() bool { return calls.Load() == 2 && q.activeCount() == 0 })

	// 15m later is still inside 30m backoff -> skipped.
	now = now.Add(15 * time.Minute)
	q.Enqueue("acc1", "grp1", "fid123", mids)
	time.Sleep(20 * time.Millisecond)
	if calls.Load() != 2 {
		t.Fatalf("expected skipped enqueue during 30m backoff, calls=%d", calls.Load())
	}

	// Past 30m backoff -> succeeds and clears negative cache.
	shouldFail.Store(false)
	now = now.Add(20 * time.Minute)
	q.Enqueue("acc1", "grp1", "fid123", mids)
	waitUntil(t, time.Second, func() bool { return calls.Load() == 3 && upserted.Load() == 1 && q.activeCount() == 0 })

	q.mu.Lock()
	_, stillFailed := q.failed["fid123"]
	q.mu.Unlock()
	if stillFailed {
		t.Fatal("expected fid failure entry cleared after success")
	}

	q.Drain(context.Background())
}

func TestFidQueueLivePriorityOverRepairsAndRepairFailureBackoff(t *testing.T) {
	firstRepairStarted := make(chan struct{})
	releaseFirstRepair := make(chan struct{})
	liveDone := make(chan struct{})
	var maxConcurrentRepairs atomic.Int32
	var activeRepairs atomic.Int32

	q := NewFidWorkQueue(nil, nil, nil)
	q.repairBasePace = 10 * time.Millisecond
	q.repairMaxPace = 80 * time.Millisecond
	q.fetchMeta = func(ctx context.Context, fid string) (any, error) {
		if fid == "live-1" {
			close(liveDone)
			return map[string]any{"filename": "live.png"}, nil
		}
		cur := activeRepairs.Add(1)
		for {
			prev := maxConcurrentRepairs.Load()
			if cur <= prev || maxConcurrentRepairs.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer activeRepairs.Add(-1)
		if fid == "repair-1" {
			close(firstRepairStarted)
			<-releaseFirstRepair
		}
		return nil, ErrGovernorPaused
	}

	mids := map[string]struct{}{"m1": {}}
	q.enqueueTask("acc1", "grp1", "repair-1", mids, true)
	<-firstRepairStarted
	// Enqueue a second repair while repair-1 is active -> must stay capped at fidMaxRepairConcurrent (1).
	q.enqueueTask("acc1", "grp1", "repair-2", mids, true)
	// Enqueue a live task -> must immediately run in the second worker slot ahead of repair-2!
	q.Enqueue("acc1", "grp1", "live-1", mids)

	select {
	case <-liveDone:
	case <-time.After(time.Second):
		t.Fatal("expected live FID task to preempt queued repairs and run immediately")
	}
	if got := maxConcurrentRepairs.Load(); got > fidMaxRepairConcurrent {
		t.Fatalf("expected at most %d concurrent repair, got %d", fidMaxRepairConcurrent, got)
	}

	close(releaseFirstRepair)
	q.Drain(context.Background())

	// ErrGovernorPaused must not record negative cache failures.
	q.mu.Lock()
	_, recorded := q.failed["repair-1"]
	q.mu.Unlock()
	if recorded {
		t.Fatal("expected ErrGovernorPaused not to populate failed negative cache")
	}

	// Verify exponential consecutive-failure pacing and reset on success.
	q2 := NewFidWorkQueue(nil, nil, nil)
	q2.repairBasePace = 10 * time.Millisecond
	q2.repairMaxPace = 80 * time.Millisecond
	wantFails := []time.Duration{
		10 * time.Millisecond,
		20 * time.Millisecond,
		40 * time.Millisecond,
		80 * time.Millisecond,
		80 * time.Millisecond,
	}
	for i, want := range wantFails {
		if got := q2.nextRepairDelay(true); got != want {
			t.Fatalf("consec fail #%d: got %v want %v", i+1, got, want)
		}
	}
	if got := q2.nextRepairDelay(false); got != 10*time.Millisecond {
		t.Fatalf("expected reset to base pace 10ms on success, got %v", got)
	}
}

func (q *FidWorkQueue) activeCount() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.active
}

func waitUntil(t *testing.T, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out waiting for condition")
}
