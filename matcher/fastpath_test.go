package main

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"weibogroup/internal/models"
)

func TestSortRulesByPriority(t *testing.T) {
	rules := []rule{
		{ID: 10, MatchType: "regex", Keywords: []string{"foo.*bar"}},
		{ID: 9, MatchType: "contains", Keywords: []string{"hello"}},
		{ID: 8, MatchType: "contains", MessageTypes: []string{"red_envelope"}},
		{ID: 7, MatchType: "regex", Keywords: []string{"baz.*"}},
		{ID: 6, MatchType: "contains", Keywords: []string{"world"}},
		{ID: 5, MatchType: "regex", MessageTypes: []string{"red_envelope"}, Keywords: []string{"恭喜"}},
		{ID: 4, MatchType: "contains", MessageTypes: []string{"red_envelope"}},
	}
	for i := range rules {
		rules[i].prepare()
	}
	sortRulesByPriority(rules)

	got := make([]int, len(rules))
	for i, r := range rules {
		got[i] = r.ID
	}
	// Tier 0: non-regex red_envelope (8, 4)
	// Tier 1: regex red_envelope (5)
	// Tier 2: non-regex general (9, 6)
	// Tier 3: regex general (10, 7)
	want := []int{8, 4, 5, 9, 6, 10, 7}
	if !slices.Equal(got, want) {
		t.Fatalf("sorted rule IDs = %v, want %v", got, want)
	}
}

func TestPushJobPriority(t *testing.T) {
	redRule := rule{ID: 1, MessageTypes: []string{"red_envelope"}}
	redRule.prepare()
	kwRule := rule{ID: 2, MatchType: "contains", Keywords: []string{"红包"}}
	kwRule.prepare()

	if got := pushJobPriority([]string{"red_envelope"}, kwRule); got != models.PriorityUrgent {
		t.Fatalf("red_envelope message with keyword rule: got %d, want %d", got, models.PriorityUrgent)
	}
	if got := pushJobPriority([]string{"text"}, redRule); got != models.PriorityUrgent {
		t.Fatalf("red_envelope rule: got %d, want %d", got, models.PriorityUrgent)
	}
	if got := pushJobPriority([]string{"text"}, kwRule); got != models.PriorityNormal {
		t.Fatalf("normal text + keyword rule: got %d, want %d", got, models.PriorityNormal)
	}
	if got := pushJobPriority([]string{"image"}, kwRule); got != models.PriorityNormal {
		t.Fatalf("image + keyword rule: got %d, want %d", got, models.PriorityNormal)
	}
}

func TestOrderClaimsForBatch(t *testing.T) {
	claims := []claim{
		{ID: 10, Priority: models.PriorityBackfill, MessageTypes: pq.StringArray{"text"}},
		{ID: 2, Priority: models.PriorityNormal, MessageTypes: pq.StringArray{"text"}},
		{ID: 5, Priority: models.PriorityNormal, MessageTypes: pq.StringArray{"red_envelope"}},
		{ID: 8, Priority: models.PriorityUrgent, MessageTypes: pq.StringArray{"red_envelope"}},
		{ID: 1, Priority: models.PriorityNormal, MessageTypes: pq.StringArray{"text"}},
		{ID: 3, Priority: models.PriorityUrgent, MessageTypes: pq.StringArray{"red_envelope"}},
		{ID: 4, Priority: models.PriorityBackfill, MessageTypes: pq.StringArray{"text"}},
	}
	orderClaimsForBatch(claims)
	got := make([]int, len(claims))
	for i, c := range claims {
		got[i] = c.ID
	}
	// Urgent priority (100): 3, 8; red_envelope type at priority 0: 5; normal (0): 1, 2; backfill (-10): 4, 10.
	want := []int{3, 8, 5, 1, 2, 4, 10}
	if !slices.Equal(got, want) {
		t.Fatalf("ordered claim IDs = %v, want %v", got, want)
	}
}

func TestCanFastRejectClaim(t *testing.T) {
	engine := newRegexEngine()
	defer engine.close()

	owner := "user-1"
	rules := []rule{
		{ID: 1, MatchType: "contains", MessageTypes: []string{"red_envelope"}, IngestSources: []string{"realtime"}},
		{ID: 2, MatchType: "contains", Keywords: []string{"重要"}, IngestSources: []string{"realtime"}},
	}
	for i := range rules {
		rules[i].prepare()
	}

	base := claim{
		ID:           100,
		AccountID:    "acc-1",
		GroupID:      "grp-1",
		MessageID:    "msg-1",
		Source:       "realtime",
		PayloadJSON:  `{"content":"普通聊天消息","senderUid":"123","senderName":"Alice"}`,
		OwnerUserID:  &owner,
		HasMessage:   true,
		MessageTypes: pq.StringArray{"text"},
	}

	// Unmatched normal message can be fast-rejected in batch.
	if !canFastRejectClaim(base, rules, engine) {
		t.Fatal("expected unmatched normal claim to be fast-rejected")
	}

	// Matching keyword message must NOT be fast-rejected.
	matchedKw := base
	matchedKw.PayloadJSON = `{"content":"这是一条重要消息"}`
	if canFastRejectClaim(matchedKw, rules, engine) {
		t.Fatal("expected keyword-matching claim not to be fast-rejected")
	}

	// Matching red_envelope message must NOT be fast-rejected.
	matchedRed := base
	matchedRed.PayloadJSON = `{"content":""}`
	matchedRed.MessageTypes = pq.StringArray{"red_envelope"}
	if canFastRejectClaim(matchedRed, rules, engine) {
		t.Fatal("expected red_envelope-matching claim not to be fast-rejected")
	}

	// Deleted message must go through full process (suppressed-deleted).
	deleted := base
	deleted.IsDeleted = 1
	if canFastRejectClaim(deleted, rules, engine) {
		t.Fatal("expected deleted claim not to be fast-rejected")
	}

	// Recall placeholder must go through full process (dead / invalid alert payload).
	placeholder := base
	placeholder.RecallPlaceholder = 1
	if canFastRejectClaim(placeholder, rules, engine) {
		t.Fatal("expected recall placeholder claim not to be fast-rejected")
	}

	// Missing owner must go through full process (dead).
	noOwner := base
	noOwner.OwnerUserID = nil
	if canFastRejectClaim(noOwner, rules, engine) {
		t.Fatal("expected missing-owner claim not to be fast-rejected")
	}

	// Invalid JSON payload must go through full process (dead).
	badJSON := base
	badJSON.PayloadJSON = `{bad`
	if canFastRejectClaim(badJSON, rules, engine) {
		t.Fatal("expected invalid-json claim not to be fast-rejected")
	}

	// Empty text-only content must go through full process (dead / invalid alert payload).
	emptyText := base
	emptyText.PayloadJSON = `{"content":"   "}`
	if canFastRejectClaim(emptyText, rules, engine) {
		t.Fatal("expected empty text claim not to be fast-rejected")
	}

	// Missing message_types must go through full process (fallback classification).
	emptyTypes := base
	emptyTypes.MessageTypes = nil
	if canFastRejectClaim(emptyTypes, rules, engine) {
		t.Fatal("expected empty message_types claim not to be fast-rejected")
	}

	// Missing joined message row must go through full process.
	noMsg := base
	noMsg.HasMessage = false
	if canFastRejectClaim(noMsg, rules, engine) {
		t.Fatal("expected missing-message claim not to be fast-rejected")
	}
}

func TestRuleCacheTTLAndInvalidation(t *testing.T) {
	wake := make(chan struct{}, 1)
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	rc := newRuleCache(5*time.Second, wake)
	rc.nowFn = func() time.Time { return now }

	r1 := []rule{{ID: 1}}
	r2 := []rule{{ID: 2}}
	rc.set("owner-a", r1)
	rc.set("owner-b", r2)

	if got, ok := rc.get("owner-a"); !ok || len(got) != 1 || got[0].ID != 1 {
		t.Fatalf("expected cache hit for owner-a, got ok=%v rules=%v", ok, got)
	}

	// Invalidate single owner.
	rc.invalidateOwner("owner-a")
	if _, ok := rc.get("owner-a"); ok {
		t.Fatal("expected owner-a to be invalidated")
	}
	if _, ok := rc.get("owner-b"); !ok {
		t.Fatal("expected owner-b to remain cached")
	}

	// Re-populate and test ChannelMonitorRules wake invalidation.
	rc.set("owner-a", r1)
	wake <- struct{}{}
	if _, ok := rc.get("owner-a"); ok {
		t.Fatal("expected wake signal to invalidate owner-a")
	}
	if _, ok := rc.get("owner-b"); ok {
		t.Fatal("expected wake signal to invalidate owner-b")
	}

	// Test TTL expiration.
	rc.set("owner-a", r1)
	now = now.Add(4 * time.Second)
	if _, ok := rc.get("owner-a"); !ok {
		t.Fatal("expected cache hit before TTL expiry")
	}
	now = now.Add(2 * time.Second)
	if _, ok := rc.get("owner-a"); ok {
		t.Fatal("expected cache miss after TTL expiry")
	}
}

func TestRegexEngineTimeoutAndRecovery(t *testing.T) {
	engine := newRegexEngineWithTimeout(40 * time.Millisecond)
	defer engine.close()

	// Catastrophic backtracking input (would take seconds/minutes without interrupt).
	evilPattern := `^(a+)+$`
	evilInput := strings.Repeat("a", 32) + "!"

	start := time.Now()
	matched := engine.matches(evilPattern, evilInput)
	elapsed := time.Since(start)
	if matched {
		t.Fatal("expected catastrophic regex not to match")
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("regex timeout did not abort promptly: took %v", elapsed)
	}

	// Subsequent valid regex evaluations on the same runtime must still work cleanly.
	if !engine.matches(`(?<=价格)(\d+)\1`, " 价格1212 ") {
		t.Fatal("expected valid regex to succeed after prior timeout")
	}
	if engine.matches(`(?<=价格)(\d+)\1`, " 价格1234 ") {
		t.Fatal("expected non-matching regex to return false after prior timeout")
	}
}

func TestPeriodicBackfillInitialDelayCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	called := false
	done := make(chan struct{})
	go func() {
		defer close(done)
		periodicBackfill(ctx, 2*time.Second, 50*time.Millisecond, 5*time.Second, 60*time.Second, func(context.Context) (bool, error) {
			called = true
			return false, nil
		})
	}()
	time.Sleep(20 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("periodicBackfill did not stop promptly on context cancel during initialDelay")
	}
	if called {
		t.Fatal("backfill step should not run when cancelled during initialDelay")
	}
}

type dryRunConnPool struct{}

func (dryRunConnPool) PrepareContext(context.Context, string) (*sql.Stmt, error) { return nil, nil }
func (dryRunConnPool) ExecContext(context.Context, string, ...any) (sql.Result, error) {
	return nil, nil
}
func (dryRunConnPool) QueryContext(context.Context, string, ...any) (*sql.Rows, error) {
	return nil, nil
}
func (dryRunConnPool) QueryRowContext(context.Context, string, ...any) *sql.Row { return nil }

func TestMarkFastRejectedDoneSQL(t *testing.T) {
	dryDB, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 dryRunConnPool{},
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}

	buildSQL := func(rejected []claim) (string, []any) {
		stmt := fastRejectDoneQuery(dryDB.Session(&gorm.Session{DryRun: true}), rejected).Statement
		return stmt.SQL.String(), stmt.Vars
	}

	// Single tuple case
	sql1, vars1 := buildSQL([]claim{{ID: 11, At: 1700000001}})
	if !strings.Contains(sql1, "(id, claimed_at) IN (($") {
		t.Fatalf("len==1: unexpected tuple IN SQL: %s", sql1)
	}
	if !strings.Contains(sql1, `UPDATE "alert_events"`) || !strings.Contains(sql1, "extract(epoch from now())::int") {
		t.Fatalf("len==1: unexpected UPDATE SQL: %s", sql1)
	}
	if len(vars1) != 5 {
		t.Fatalf("len==1: expected 5 bind vars (error, status, where status, id, claimed_at), got %d: %#v", len(vars1), vars1)
	}

	// Multi tuple case
	sql2, vars2 := buildSQL([]claim{{ID: 11, At: 1700000001}, {ID: 12, At: 1700000001}})
	if !strings.Contains(sql2, "(id, claimed_at) IN (($") || strings.Count(sql2, "),(") != 1 {
		t.Fatalf("len==2: expected 2 tuples in SQL, got: %s", sql2)
	}
	if len(vars2) != 7 {
		t.Fatalf("len==2: expected 7 bind vars, got %d: %#v", len(vars2), vars2)
	}
}

type fakeBackfillStore struct {
	state           models.MatcherBackfillState
	saveCount       int
	recentCalls     []int64
	historicalCalls []*backfillKey
	historicalPages []historicalScanResult
	recentResults   []recentScanResult
	inserted        []backfillKey
}

func (f *fakeBackfillStore) LoadState(context.Context, string) (models.MatcherBackfillState, error) {
	return f.state, nil
}

func (f *fakeBackfillStore) SaveState(_ context.Context, st models.MatcherBackfillState) error {
	f.state = st
	f.saveCount++
	return nil
}

func (f *fakeBackfillStore) ScanRecentWindow(_ context.Context, windowStart int64, _ int) (recentScanResult, error) {
	f.recentCalls = append(f.recentCalls, windowStart)
	if len(f.recentResults) > 0 {
		res := f.recentResults[0]
		f.recentResults = f.recentResults[1:]
		return res, nil
	}
	return recentScanResult{}, nil
}

func (f *fakeBackfillStore) ScanHistoricalChunk(_ context.Context, cursor *backfillKey, _ int) (historicalScanResult, error) {
	var cp *backfillKey
	if cursor != nil {
		c := *cursor
		cp = &c
	}
	f.historicalCalls = append(f.historicalCalls, cp)
	if len(f.historicalPages) > 0 {
		res := f.historicalPages[0]
		f.historicalPages = f.historicalPages[1:]
		return res, nil
	}
	return historicalScanResult{}, nil
}

func (f *fakeBackfillStore) InsertMissingEvents(_ context.Context, missing []backfillKey) (bool, error) {
	f.inserted = append(f.inserted, missing...)
	return len(missing) > 0, nil
}

func TestBackfillRunnerChunkedResumeAndPermanentDone(t *testing.T) {
	now := time.Unix(1797900000, 0)
	store := &fakeBackfillStore{
		state: models.MatcherBackfillState{
			StateKey:      backfillStateKey,
			FullSweepDone: false,
		},
		recentResults: []recentScanResult{
			{
				Missing:       []backfillKey{{AccountID: "a1", GroupID: "g1", MessageID: "live1"}},
				ScannedCount:  1,
				MaxInsertedAt: now.Unix() - 5,
			},
		},
		historicalPages: []historicalScanResult{
			// Chunk 1: full page (pageSize=2), advances cursor to m2
			{
				Missing:      []backfillKey{{AccountID: "a1", GroupID: "g1", MessageID: "m1"}},
				ScannedCount: 2,
				LastKey:      &backfillKey{AccountID: "a1", GroupID: "g1", MessageID: "m2"},
			},
			// Chunk 2 (after simulated restart): partial page (1 < 2), completes sweep permanently
			{
				Missing:      []backfillKey{{AccountID: "a1", GroupID: "g1", MessageID: "m3"}},
				ScannedCount: 1,
				LastKey:      &backfillKey{AccountID: "a1", GroupID: "g1", MessageID: "m3"},
			},
		},
	}

	// First process run: checks recent window first, then scans chunk 1 and persists cursor.
	runner1 := newBackfillRunner(store, 2)
	runner1.nowFn = func() time.Time { return now }
	more, err := runner1.step(context.Background())
	if err != nil {
		t.Fatalf("step 1 error: %v", err)
	}
	if !more {
		t.Fatal("expected more=true after full historical chunk 1")
	}
	if len(store.recentCalls) != 1 {
		t.Fatalf("expected recent window checked first, got %d calls", len(store.recentCalls))
	}
	if store.state.FullSweepDone {
		t.Fatal("expected full_sweep_done=false after chunk 1")
	}
	if store.state.CursorMessageID != "m2" || store.state.CursorID != 2 {
		t.Fatalf("unexpected persisted cursor after chunk 1: %+v", store.state)
	}
	if len(store.inserted) != 2 || store.inserted[0].MessageID != "live1" || store.inserted[1].MessageID != "m1" {
		t.Fatalf("expected live1 then m1 inserted, got %+v", store.inserted)
	}

	// Simulate restart: new backfillRunner loads persisted state from store and resumes at m2.
	now = now.Add(5 * time.Second)
	runner2 := newBackfillRunner(store, 2)
	runner2.nowFn = func() time.Time { return now }
	more, err = runner2.step(context.Background())
	if err != nil {
		t.Fatalf("step 2 error: %v", err)
	}
	if more {
		t.Fatal("expected more=false after final partial historical chunk")
	}
	if len(store.historicalCalls) != 2 || store.historicalCalls[0] != nil || store.historicalCalls[1] == nil || store.historicalCalls[1].MessageID != "m2" {
		t.Fatalf("expected chunk 2 to resume after m2, got %+v", store.historicalCalls)
	}
	if !store.state.FullSweepDone || store.state.FullSweepDoneAt == nil || *store.state.FullSweepDoneAt != now.Unix() {
		t.Fatalf("expected full_sweep_done=true persisted, got %+v", store.state)
	}
	if store.state.CursorID != 3 || store.state.CursorMessageID != "" {
		t.Fatalf("expected cursor cleared and CursorID=3, got %+v", store.state)
	}

	// Advance clock by 48 hours AND simulate another restart: must NEVER reset full_sweep_done!
	now = now.Add(48 * time.Hour)
	runner3 := newBackfillRunner(store, 2)
	runner3.nowFn = func() time.Time { return now }
	more, err = runner3.step(context.Background())
	if err != nil {
		t.Fatalf("step 3 error: %v", err)
	}
	if more {
		t.Fatal("expected more=false in steady-state windowed mode")
	}
	if len(store.historicalCalls) != 2 {
		t.Fatalf("historical sweep must NEVER re-run after full_sweep_done=true, got %d calls", len(store.historicalCalls))
	}
	if !store.state.FullSweepDone {
		t.Fatal("full_sweep_done must remain true after 48h")
	}
	// After 48h downtime, windowStart is capped at now-3600; next tick uses last_window_at-600.
	lastRecentStart := store.recentCalls[len(store.recentCalls)-1]
	if lastRecentStart != now.Unix()-backfillWindowLookbackSec {
		t.Fatalf("expected 48h-gap windowStart=%d, got %d", now.Unix()-backfillWindowLookbackSec, lastRecentStart)
	}
	prevWindowAt := *store.state.LastWindowAt
	now = now.Add(60 * time.Second)
	if _, err := runner3.step(context.Background()); err != nil {
		t.Fatalf("step 4 error: %v", err)
	}
	lastRecentStart = store.recentCalls[len(store.recentCalls)-1]
	if lastRecentStart != prevWindowAt-backfillWindowOverlapSec {
		t.Fatalf("expected steady-state overlap windowStart=%d, got %d", prevWindowAt-backfillWindowOverlapSec, lastRecentStart)
	}
}

func TestPeriodicBackfillChunkPacing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	var timestamps []time.Time
	done := make(chan struct{})
	go func() {
		defer close(done)
		periodicBackfill(ctx, 0, 25*time.Millisecond, 200*time.Millisecond, time.Second, func(context.Context) (bool, error) {
			calls++
			timestamps = append(timestamps, time.Now())
			if calls == 1 {
				return true, nil
			}
			cancel()
			return false, nil
		})
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("periodicBackfill did not complete")
	}
	if len(timestamps) != 2 {
		t.Fatalf("expected 2 calls, got %d", len(timestamps))
	}
	gap := timestamps[1].Sub(timestamps[0])
	if gap < 15*time.Millisecond || gap > 150*time.Millisecond {
		t.Fatalf("expected chunkDelay (~25ms) between historical chunks, got %v", gap)
	}
}

func TestBackfillRunnerWindowedBurstPagination(t *testing.T) {
	now := time.Unix(10000, 0)
	store := &fakeBackfillStore{
		state: models.MatcherBackfillState{
			StateKey:      backfillStateKey,
			FullSweepDone: true,
		},
		recentResults: []recentScanResult{
			// Page 1: >pageSize burst inside [8000, 8100] (within 600s overlap!)
			{
				Missing:       []backfillKey{{AccountID: "a1", GroupID: "g1", MessageID: "b1"}},
				ScannedCount:  2,
				MaxInsertedAt: 8080,
			},
			// Page 2: remaining rows in [8080, 8100]
			{
				Missing:       []backfillKey{{AccountID: "a1", GroupID: "g1", MessageID: "b2"}},
				ScannedCount:  1,
				MaxInsertedAt: 8100,
			},
			// Page 3: steady-state normal check after pagination finished
			{
				ScannedCount:  0,
				MaxInsertedAt: 0,
			},
			// Page 4: same-timestamp burst (MaxInsertedAt == windowStart) must terminate cleanly
			{
				ScannedCount:  2,
				MaxInsertedAt: 10001 - backfillWindowOverlapSec,
			},
		},
	}

	runner := newBackfillRunner(store, 2)
	runner.nowFn = func() time.Time { return now }

	// Step 1: starts at now-3600 = 6400, sees full page up to 8080, returns more=true.
	more, err := runner.step(context.Background())
	if err != nil {
		t.Fatalf("step 1 error: %v", err)
	}
	if !more {
		t.Fatal("expected more=true after full burst page 1")
	}
	if store.recentCalls[0] != 6400 {
		t.Fatalf("step 1 windowStart = %d, want 6400", store.recentCalls[0])
	}
	if runner.recentPageStart != 8080 {
		t.Fatalf("expected recentPageStart=8080, got %d", runner.recentPageStart)
	}

	// Step 2 (1s later): MUST resume at 8080 (NOT 8080-600=7480!), then finish pagination.
	now = now.Add(1 * time.Second)
	more, err = runner.step(context.Background())
	if err != nil {
		t.Fatalf("step 2 error: %v", err)
	}
	if more {
		t.Fatal("expected more=false after final burst page 2")
	}
	if store.recentCalls[1] != 8080 {
		t.Fatalf("step 2 windowStart = %d, want 8080 (must not subtract overlap mid-pagination)", store.recentCalls[1])
	}
	if runner.recentPageStart != 0 {
		t.Fatalf("expected recentPageStart reset to 0, got %d", runner.recentPageStart)
	}
	if store.state.LastWindowAt == nil || *store.state.LastWindowAt != 10001 {
		t.Fatalf("expected LastWindowAt=10001, got %v", store.state.LastWindowAt)
	}

	// Step 3 (60s later): resumes normal overlap window (10001 - 600 = 9401).
	now = now.Add(60 * time.Second)
	more, err = runner.step(context.Background())
	if err != nil {
		t.Fatalf("step 3 error: %v", err)
	}
	if more {
		t.Fatal("expected more=false on empty steady-state page")
	}
	if store.recentCalls[2] != 10001-backfillWindowOverlapSec {
		t.Fatalf("step 3 windowStart = %d, want %d", store.recentCalls[2], 10001-backfillWindowOverlapSec)
	}

	// Step 4: full page whose MaxInsertedAt == windowStart must NOT loop.
	prevLast := *store.state.LastWindowAt
	now = now.Add(10 * time.Second)
	store.recentResults[0].MaxInsertedAt = prevLast - backfillWindowOverlapSec
	more, err = runner.step(context.Background())
	if err != nil {
		t.Fatalf("step 4 error: %v", err)
	}
	if more || runner.recentPageStart != 0 {
		t.Fatalf("expected same-timestamp burst to terminate cleanly, got more=%v recentPageStart=%d", more, runner.recentPageStart)
	}
}

func TestPeriodicWithDelayCancelAndRun(t *testing.T) {
	// Cancel during initialDelay must exit promptly without calling run.
	ctx, cancel := context.WithCancel(context.Background())
	var calls int
	done := make(chan struct{})
	go func() {
		defer close(done)
		periodicWithDelay(ctx, "prune", 5*time.Second, time.Minute, func(context.Context) error {
			calls++
			return nil
		})
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("periodicWithDelay did not exit promptly on cancel during initialDelay")
	}
	if calls != 0 {
		t.Fatalf("expected 0 calls when cancelled during initialDelay, got %d", calls)
	}

	// After initialDelay elapses, run executes cleanly.
	ctx2, cancel2 := context.WithCancel(context.Background())
	ran := make(chan struct{}, 1)
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		periodicWithDelay(ctx2, "prune", 15*time.Millisecond, time.Hour, func(context.Context) error {
			select {
			case ran <- struct{}{}:
			default:
			}
			cancel2()
			return nil
		})
	}()
	select {
	case <-ran:
	case <-time.After(time.Second):
		t.Fatal("periodicWithDelay did not run after initialDelay")
	}
	<-done2
}
