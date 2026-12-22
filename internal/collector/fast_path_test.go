package collector

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

func TestRedEnvelopePushFastPathAndNonRedEnvelopeShare(t *testing.T) {
	// 1. Bare media_type=13 red envelope push without url_objects must pass PushMessage directly (no REST repair).
	bareRedPush := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":         "5380000000000001",
			"gid":        "4761715839862414",
			"time":       1796950001,
			"type":       321,
			"media_type": 13,
			"content":    "收到红包消息，请在手机上查看",
			"from_uid":   "10001",
			"from_user":  map[string]any{"id": 10001, "screen_name": "RedSender"},
		},
	}
	if PushMessage(bareRedPush) == nil {
		t.Fatal("expected bare media_type=13 red envelope push to pass PushMessage without url_objects")
	}
	if needsRESTRepair(bareRedPush) {
		t.Fatal("expected bare red envelope push to bypass REST repair fast-path")
	}

	// 2. media_type=13 red envelope push with is_redenvelope=1 and custom text without url_objects.
	flaggedRedPush := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":             "5380000000000002",
			"gid":            "4761715839862414",
			"time":           1796950002,
			"type":           321,
			"media_type":     13,
			"is_redenvelope": 1,
			"content":        "恭喜发财",
			"from_uid":       "10001",
			"from_user":      map[string]any{"id": 10001, "screen_name": "RedSender"},
		},
	}
	if PushMessage(flaggedRedPush) == nil || needsRESTRepair(flaggedRedPush) {
		t.Fatal("expected is_redenvelope=1 push to pass PushMessage fast-path")
	}

	// 2b. Sender-side red envelope text ("发出红包消息，请在手机上查看") without url_objects must pass fast-path too.
	senderRedPush := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":         "5380000000000022",
			"gid":        "4761715839862414",
			"time":       1796950022,
			"type":       321,
			"media_type": 13,
			"content":    "发出红包消息，请在手机上查看",
			"from_uid":   "10001",
			"from_user":  map[string]any{"id": 10001, "screen_name": "RedSender"},
		},
	}
	if gid, ok := isDirectRedEnvelopeCandidate(senderRedPush); !ok || gid != "4761715839862414" {
		t.Fatalf("expected sender-side red envelope push to be direct fast-path candidate, got gid=%q ok=%v", gid, ok)
	}
	if needsRESTRepair(senderRedPush) {
		t.Fatal("expected sender-side red envelope push to bypass REST repair")
	}

	// 3. Incomplete non-red-envelope media_type=13 push without url_objects must still trigger REST repair.
	incompleteCardPush := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":         "5380000000000003",
			"gid":        "4761715839862414",
			"time":       1796950003,
			"type":       321,
			"media_type": 13,
			"content":    "分享卡片",
			"from_uid":   "10002",
			"from_user":  map[string]any{"id": 10002, "screen_name": "CardSender"},
		},
	}
	if PushMessage(incompleteCardPush) != nil || !needsRESTRepair(incompleteCardPush) {
		t.Fatal("expected incomplete non-red-envelope media_type=13 push to require REST repair")
	}

	// 4. Plain linked share card with url_objects must not be mistaken for a red envelope push.
	plainShare := map[string]any{
		"id":         "5380000000000004",
		"gid":        "4761715839862414",
		"media_type": 13,
		"content":    "http://t.cn/AXwLVOuz",
		"url_objects": []any{
			map[string]any{
				"url_ori": "http://t.cn/AXwLVOuz",
				"info":    map[string]any{"url_long": "https://weibo.com/1/2"},
			},
		},
	}
	if IsRedEnvelopePush(plainShare) {
		t.Fatal("expected plain linked share card NOT to match IsRedEnvelopePush")
	}
}

func TestAlertEventPriorityAndPushOnlySkipsLocksAndRecallRepair(t *testing.T) {
	ctx := context.Background()
	store, queries := newRecordedStore(t)
	group := ResolvedGroup{AccountID: "acc-1", ID: "grp-1", Name: "RedGroup"}

	redMsg := map[string]any{
		"id":         "5380000000000010",
		"gid":        "grp-1",
		"time":       1796950010,
		"type":       321,
		"media_type": 13,
		"content":    "收到红包消息，请在手机上查看",
		"from_uid":   "10001",
		"from_user":  map[string]any{"id": 10001, "screen_name": "RedSender"},
	}
	if _, err := PersistMessagesAtomically(ctx, store, group, []map[string]any{redMsg}, nil, "realtime", nil, IngestOptions{
		PushOnly:   true,
		InsertOnly: true,
	}); err != nil {
		t.Fatalf("PersistMessagesAtomically push-only red packet failed: %v", err)
	}

	var sawUrgentAlert bool
	for _, q := range *queries {
		if strings.Contains(q.SQL, `FROM "groups"`) && strings.Contains(q.SQL, `FOR UPDATE`) {
			t.Fatalf("PushOnly persist must skip LockCoverageGroup FOR UPDATE, got SQL: %s", q.SQL)
		}
		if strings.Contains(q.SQL, `repair_empty_recall_original`) {
			t.Fatalf("fresh non-recalled realtime persist must skip RepairEmptyRecallOriginals, got SQL: %s", q.SQL)
		}
		if strings.Contains(q.SQL, `INSERT INTO "alert_events"`) {
			if !strings.Contains(q.SQL, `"priority"`) {
				t.Fatalf("expected priority column in alert_events INSERT: %s", q.SQL)
			}
			for _, a := range q.Args {
				if v, ok := a.Value.(int64); ok && v == int64(models.PriorityUrgent) {
					sawUrgentAlert = true
				}
			}
		}
	}
	if !sawUrgentAlert {
		t.Fatalf("expected alert_events INSERT with priority=%d for red_envelope message", models.PriorityUrgent)
	}

	// Reset recorded queries and persist a normal message with PushOnly=false -> PriorityNormal + LockCoverageGroup.
	*queries = nil
	normalMsg := map[string]any{
		"id":         "5380000000000011",
		"gid":        "grp-1",
		"time":       1796950011,
		"type":       321,
		"media_type": 0,
		"content":    "普通聊天消息",
		"from_uid":   "10002",
		"from_user":  map[string]any{"id": 10002, "screen_name": "ChatUser"},
	}
	if _, err := PersistMessagesAtomically(ctx, store, group, []map[string]any{normalMsg}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatalf("PersistMessagesAtomically normal failed: %v", err)
	}

	var sawGroupLock, sawNormalAlert bool
	for _, q := range *queries {
		if strings.Contains(q.SQL, `FROM "groups"`) && strings.Contains(q.SQL, `FOR UPDATE`) {
			sawGroupLock = true
		}
		if strings.Contains(q.SQL, `INSERT INTO "alert_events"`) {
			hasUrgent := false
			for _, a := range q.Args {
				if v, ok := a.Value.(int64); ok && v == int64(models.PriorityUrgent) {
					hasUrgent = true
				}
			}
			if !hasUrgent {
				sawNormalAlert = true
			}
		}
	}
	if !sawGroupLock {
		t.Fatal("expected non-PushOnly persist to acquire LockCoverageGroup FOR UPDATE")
	}
	if !sawNormalAlert {
		t.Fatal("expected normal message alert_events INSERT with PriorityNormal")
	}
}

func TestGroupPrioritySortingAndInvalidation(t *testing.T) {
	rules := []monitorRuleRow{
		{
			MessageTypes:   `["red_envelope"]`,
			SourceAccounts: `["acc-1"]`,
			SourceGroups:   `["g-red-1"]`,
		},
		{
			Keywords:       `["抢红包"]`,
			SourceAccounts: `[]`,
			SourceGroups:   `["g-red-2"]`,
		},
		{
			Keywords:       `["公告"]`,
			SourceAccounts: `["acc-1"]`,
			SourceGroups:   `["g-watch"]`,
		},
		{
			MessageTypes:   `["red_envelope"]`,
			SourceAccounts: `["other-acc"]`,
			SourceGroups:   `["g-other-acc"]`,
		},
	}

	snap := compileGroupPrioritySnapshot("acc-1", rules)
	if snap.Rank("g-red-1") != GroupRankExplicitRedPacket || snap.Rank("g-red-2") != GroupRankExplicitRedPacket {
		t.Fatalf("expected explicit red-envelope groups to get rank %d, got %d/%d",
			GroupRankExplicitRedPacket, snap.Rank("g-red-1"), snap.Rank("g-red-2"))
	}
	if snap.Rank("g-watch") != GroupRankExplicitOrWildRed {
		t.Fatalf("expected monitored non-red group rank %d, got %d", GroupRankExplicitOrWildRed, snap.Rank("g-watch"))
	}
	if snap.Rank("g-other-acc") != GroupRankUnmonitored || snap.Rank("g-plain") != GroupRankUnmonitored {
		t.Fatalf("expected unmonitored/other-account groups to get rank 0, got %d/%d",
			snap.Rank("g-other-acc"), snap.Rank("g-plain"))
	}
	if !slices.Equal(snap.urgentIDs, []string{"g-red-1", "g-red-2"}) {
		t.Fatalf("unexpected urgentIDs: %v", snap.urgentIDs)
	}

	// Numeric JSONB IDs must decode cleanly instead of falling back to wildcard scope.
	numRules := []monitorRuleRow{
		{
			MessageTypes:   `["red_envelope"]`,
			SourceAccounts: `[8014516591]`,
			SourceGroups:   `[4761715839862414]`,
		},
	}
	numSnap := compileGroupPrioritySnapshot("8014516591", numRules)
	if numSnap.Rank("4761715839862414") != GroupRankExplicitRedPacket || numSnap.Rank("other-grp") != GroupRankUnmonitored {
		t.Fatalf("expected numeric JSONB IDs to scope rule cleanly, got target=%d other=%d",
			numSnap.Rank("4761715839862414"), numSnap.Rank("other-grp"))
	}
	if !slices.Equal(numSnap.urgentIDs, []string{"4761715839862414"}) {
		t.Fatalf("expected numeric group ID in urgentIDs, got %v", numSnap.urgentIDs)
	}

	var ver atomic.Uint64
	now := time.Unix(1_700_000_000, 0)
	cache := &GroupPriorityCache{
		ownerUserID: "owner-1",
		accountID:   "acc-1",
		version:     &ver,
		ttl:         30 * time.Second,
		now:         func() time.Time { return now },
		loaded:      true,
		loadedAt:    now,
		seenVersion: 0,
		snapshot:    snap,
	}
	store, queries := newRecordedStore(t)
	cache.store = store

	input := []ResolvedGroup{
		{AccountID: "acc-1", ID: "g-plain-1", Name: "Plain 1"},
		{AccountID: "acc-1", ID: "g-watch", Name: "Watch"},
		{AccountID: "acc-1", ID: "g-plain-2", Name: "Plain 2"},
		{AccountID: "acc-1", ID: "g-red-2", Name: "Red 2"},
		{AccountID: "acc-1", ID: "g-red-1", Name: "Red 1"},
	}
	sorted := cache.SortGroups(context.Background(), input)
	gotIDs := []string{sorted[0].ID, sorted[1].ID, sorted[2].ID, sorted[3].ID, sorted[4].ID}
	wantIDs := []string{"g-red-2", "g-red-1", "g-watch", "g-plain-1", "g-plain-2"}
	if !slices.Equal(gotIDs, wantIDs) {
		t.Fatalf("unexpected priority sort order: got %v want %v", gotIDs, wantIDs)
	}
	if len(*queries) != 0 {
		t.Fatalf("expected warm cache hit without DB query, saw %d queries", len(*queries))
	}

	// Bumping atomic version invalidates cache immediately without waiting for TTL.
	ver.Add(1)
	_ = cache.Snapshot(context.Background())
	if len(*queries) == 0 {
		t.Fatal("expected cache reload after atomic rule version bump")
	}
}

func TestGovernorRealtimeStreamNotPausedOnRestBreakerAndHeadroom(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode:           GovernorEnforce,
		Burst:          3,
		RefillInterval: time.Second,
		CooldownBase:   30 * time.Second,
		CooldownMax:    5 * time.Minute,
		JitterRatio:    0,
		Now:            func() time.Time { return now },
	})
	gov.SetSessionStatus(AccountStatusActive)

	// With Burst=3, default LatestHeadroom=2 so ClassJob can take 1 token while reserving 2 for ClassLatest.
	if err := gov.Acquire(context.Background(), ClassJob); err != nil {
		t.Fatalf("expected first ClassJob acquire to succeed: %v", err)
	}
	ctxShort, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := gov.Acquire(ctxShort, ClassJob); err != ErrGovernorAborted {
		t.Fatalf("expected second ClassJob to wait for headroom=2, got %v", err)
	}
	// Meanwhile, ClassLatest can immediately spend the 2 reserved headroom tokens with zero wait.
	if err := gov.Acquire(context.Background(), ClassLatest); err != nil {
		t.Fatalf("expected ClassLatest #1 to use reserved headroom: %v", err)
	}
	if err := gov.Acquire(context.Background(), ClassLatest); err != nil {
		t.Fatalf("expected ClassLatest #2 to use reserved headroom: %v", err)
	}

	// Tripping breaker on REST rate-limit pauses background work, NOT push-only realtime stream!
	gov.RecordError(ClassJob, weiboclient.ErrRateLimit, false)
	if !gov.ShouldPauseBackgroundWork() {
		t.Fatal("expected ShouldPauseBackgroundWork true after rate-limit trip")
	}
	if gov.ShouldPauseRealtimeStream() {
		t.Fatal("expected ShouldPauseRealtimeStream false during REST rate-limit cooldown")
	}

	// Malformed WebIM error with malformedIsTransient=true must NOT trip breaker.
	gov2 := NewGovernor(GovernorOptions{
		Mode: GovernorEnforce,
		Now:  func() time.Time { return now },
	})
	gov2.SetSessionStatus(AccountStatusActive)
	gov2.RecordError(ClassLatest, weiboclient.ErrMalformed, true)
	if gov2.BreakerState() != BreakerClosed {
		t.Fatalf("expected transient malformed WebIM error not to trip breaker, got %s", gov2.BreakerState())
	}

	// Confirmed auth failure MUST pause realtime stream too.
	gov.RecordConfirmedAuthFailure()
	if !gov.ShouldPauseRealtimeStream() {
		t.Fatal("expected ShouldPauseRealtimeStream true when account is needs-login")
	}
}

func TestWaitInboxWakeImmediateAndNextWebIMInboxFilteredSQL(t *testing.T) {
	wake := make(chan struct{}, 1)
	go func() {
		time.Sleep(15 * time.Millisecond)
		signalInboxWake(wake)
	}()
	start := time.Now()
	ok := waitInboxWake(context.Background(), wake, 2*time.Second)
	elapsed := time.Since(start)
	if !ok {
		t.Fatal("expected waitInboxWake to return true")
	}
	if elapsed >= 250*time.Millisecond {
		t.Fatalf("expected immediate wakeup on inbox signal, took %v", elapsed)
	}

	// Verify NextWebIMInboxFiltered adds group priority ordering and excludeIDs filtering cleanly.
	store, queries := newRecordedStore(t)
	if _, err := store.NextWebIMInboxFiltered(context.Background(), "acc-1", []string{"grp-red"}, []int64{101, 102}); err != nil {
		t.Fatalf("NextWebIMInboxFiltered: %v", err)
	}
	var sawFiltered bool
	for _, q := range *queries {
		if strings.Contains(q.SQL, `CROSS JOIN LATERAL`) && strings.Contains(q.SQL, `FROM "webim_inbox"`) {
			if !strings.Contains(q.SQL, `groups.name AS group_name`) {
				t.Fatalf("expected groups.name AS group_name in SQL: %s", q.SQL)
			}
			if !strings.Contains(q.SQL, `id <> ALL($`) || !strings.Contains(q.SQL, `::bigint[])`) {
				t.Fatalf("expected explicit bigint[] excludeInboxIDs filter in SQL: %s", q.SQL)
			}
			if !strings.Contains(q.SQL, `CASE WHEN groups.group_id = ANY($`) || !strings.Contains(q.SQL, `::text[])`) {
				t.Fatalf("expected explicit text[] priorityGroupIDs ordering in SQL: %s", q.SQL)
			}
			sawFiltered = true
		}
	}
	if !sawFiltered {
		t.Fatal("expected filtered NextWebIMInbox query to be recorded")
	}
	_ = driver.NamedValue{}
}

func TestHandleInboxRowDelaysWithoutBurningAttemptsOnGovernorPaused(t *testing.T) {
	ctx := context.Background()
	store, queries := newRecordedStore(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	now := time.Unix(1_700_000_000, 0)
	gov := NewGovernor(GovernorOptions{
		Mode:         GovernorEnforce,
		CooldownBase: 30 * time.Second,
		CooldownMax:  5 * time.Minute,
		JitterRatio:  0,
		Now:          func() time.Time { return now },
	})
	gov.SetSessionStatus(AccountStatusActive)
	gov.RecordError(ClassJob, weiboclient.ErrRateLimit, false)
	if !gov.ShouldPauseBackgroundWork() || gov.ShouldPauseRealtimeStream() {
		t.Fatalf("expected open REST breaker with realtime stream still enabled")
	}
	tripsBefore := gov.Snapshot().Metrics.BreakerTrips

	client := &WeiboClient{Governor: gov}
	account := RuntimeAccount{ID: "acc-1", OwnerUserID: "owner-1"}
	// Incomplete media_type=13 card push (non-red-envelope) forces REST repair -> ErrGovernorPaused.
	row := &WebIMInboxRow{
		ID:        "77",
		GroupID:   "grp-1",
		GroupName: "Group 1",
		Payload: map[string]any{
			"type":     "groupchat",
			"sub_type": 321,
			"info": map[string]any{
				"id":         "5380000000000099",
				"gid":        "grp-1",
				"time":       1796950099,
				"type":       321,
				"media_type": 13,
				"content":    "分享卡片",
				"from_uid":   "10002",
				"from_user":  map[string]any{"id": 10002, "screen_name": "CardSender"},
			},
		},
		Attempts:     2,
		TargetMisses: 0,
	}

	handleInboxRow(ctx, store, client, nil, nil, nil, account, row, time.Now(), log)

	var sawDelayUpdate bool
	for _, q := range *queries {
		if strings.Contains(q.SQL, `UPDATE "webim_inbox"`) {
			if strings.Contains(q.SQL, `"attempts"=`) || strings.Contains(q.SQL, `"target_misses"=`) {
				t.Fatalf("expected ErrGovernorPaused delay NOT to burn attempts/target_misses, got SQL: %s", q.SQL)
			}
			if strings.Contains(q.SQL, `"next_at"=ceil(`) {
				sawDelayUpdate = true
			}
		}
		if strings.Contains(q.SQL, `DELETE FROM "webim_inbox"`) {
			t.Fatalf("must not acknowledge inbox row paused by breaker: %s", q.SQL)
		}
	}
	if !sawDelayUpdate {
		t.Fatal("expected DelayWebIMInbox UPDATE next_at query on ErrGovernorPaused")
	}
	if gotTrips := gov.Snapshot().Metrics.BreakerTrips; gotTrips != tripsBefore {
		t.Fatalf("expected ErrGovernorPaused not to re-trip breaker: before=%d after=%d", tripsBefore, gotTrips)
	}
}

func TestDirectRedEnvelopeFastPathAndInboxTimingLogs(t *testing.T) {
	ctx := context.Background()
	store, queries := newRecordedStore(t)

	var logBuf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	group := ResolvedGroup{AccountID: "acc-1", ID: "4761715839862414", Name: "RedGroup"}
	redEvent := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":         "5380000000000101",
			"gid":        "4761715839862414",
			"time":       1796950101,
			"type":       321,
			"media_type": 13,
			"content":    "发出红包消息，请在手机上查看",
			"from_uid":   "10001",
			"from_user":  map[string]any{"id": 10001, "screen_name": "RedSender"},
		},
	}

	var seenCount atomic.Int32
	inboxWake := make(chan struct{}, 1)
	recvTimes := newInboxRecvTracker()
	recvAt := time.Now().Add(-12 * time.Millisecond)

	ok := runFastPathRedEnvelope(
		ctx, store, nil, &WeiboClient{}, group, nil, "acc-1",
		redEvent, recvAt, func() { seenCount.Add(1) }, inboxWake, recvTimes, log,
	)
	if !ok {
		t.Fatal("expected direct red-envelope fast-path to succeed")
	}
	if seenCount.Load() != 1 {
		t.Fatalf("expected seen() called once on fast-path success, got %d", seenCount.Load())
	}
	for _, q := range *queries {
		if strings.Contains(q.SQL, `"webim_inbox"`) {
			t.Fatalf("direct fast-path must bypass webim_inbox completely, saw SQL: %s", q.SQL)
		}
	}

	var rec map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &rec); err != nil {
		t.Fatalf("expected JSON timing log, got %q: %v", logBuf.String(), err)
	}
	if rec["msg"] != "urgent realtime message persisted" ||
		rec["account_id"] != "acc-1" ||
		rec["group_id"] != "4761715839862414" ||
		rec["message_id"] != "5380000000000101" ||
		rec["fast_path"] != true ||
		rec["priority"] != float64(models.PriorityUrgent) ||
		rec["msg_time"] != float64(1796950101) {
		t.Fatalf("unexpected fast-path timing log fields: %+v", rec)
	}
	if _, hasR := rec["recv_to_persist_ms"]; !hasR {
		t.Fatalf("missing recv_to_persist_ms in log: %+v", rec)
	}
	if _, hasP := rec["persist_ms"]; !hasP {
		t.Fatalf("missing persist_ms in log: %+v", rec)
	}

	// Verify inbox-path urgent timing log emits fast_path=false.
	logBuf.Reset()
	row := &WebIMInboxRow{
		ID:        "88",
		GroupID:   group.ID,
		GroupName: group.Name,
		Payload:   redEvent,
	}
	handleInboxRow(ctx, store, &WeiboClient{}, nil, nil, nil, RuntimeAccount{ID: "acc-1"}, row, time.Now().Add(-5*time.Millisecond), log)
	var inboxRec map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &inboxRec); err != nil {
		t.Fatalf("expected JSON inbox timing log, got %q: %v", logBuf.String(), err)
	}
	if inboxRec["fast_path"] != false || inboxRec["priority"] != float64(models.PriorityUrgent) || inboxRec["message_id"] != "5380000000000101" {
		t.Fatalf("unexpected inbox timing log fields: %+v", inboxRec)
	}
}

type failMessagesOnceConn struct {
	queries         *[]recordedQuery
	failedMsgInsert bool
}

func (c *failMessagesOnceConn) Prepare(string) (driver.Stmt, error) { return nil, nil }
func (c *failMessagesOnceConn) Close() error                        { return nil }
func (c *failMessagesOnceConn) Begin() (driver.Tx, error)           { return mockTx{}, nil }
func (c *failMessagesOnceConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	return mockTx{}, nil
}
func (c *failMessagesOnceConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: query, Args: args})
	if strings.Contains(query, `INSERT INTO "messages"`) && !c.failedMsgInsert {
		c.failedMsgInsert = true
		return nil, errors.New("transient db write error")
	}
	return driver.RowsAffected(1), nil
}
func (c *failMessagesOnceConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: query, Args: args})
	if strings.Contains(query, `INSERT INTO "messages"`) && !c.failedMsgInsert {
		c.failedMsgInsert = true
		return nil, errors.New("transient db write error")
	}
	if strings.Contains(query, `FROM "groups"`) && strings.Contains(query, `tracked = 1`) {
		return &mockRows{cols: []string{"group_id"}, data: [][]driver.Value{{"4761715839862414"}}}, nil
	}
	if strings.Contains(query, `RETURNING`) {
		return &mockRows{cols: []string{"id"}, data: [][]driver.Value{{int64(1)}}}, nil
	}
	return &mockRows{}, nil
}

type failOnceConnector struct{ conn *failMessagesOnceConn }

func (fc *failOnceConnector) Connect(context.Context) (driver.Conn, error) { return fc.conn, nil }
func (fc *failOnceConnector) Driver() driver.Driver                        { return nil }

func TestDirectRedEnvelopeFastPathFallsBackToWebIMInboxOnError(t *testing.T) {
	var queries []recordedQuery
	db := sql.OpenDB(&failOnceConnector{conn: &failMessagesOnceConn{queries: &queries}})
	t.Cleanup(func() { _ = db.Close() })
	orm, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 db,
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open mock gorm: %v", err)
	}
	store := &Store{orm: orm}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	group := ResolvedGroup{AccountID: "acc-1", ID: "4761715839862414", Name: "RedGroup"}
	redEvent := map[string]any{
		"type":     "groupchat",
		"sub_type": 321,
		"info": map[string]any{
			"id":         "5380000000000102",
			"gid":        "4761715839862414",
			"time":       1796950102,
			"type":       321,
			"media_type": 13,
			"content":    "收到红包消息，请在手机上查看",
			"from_uid":   "10001",
			"from_user":  map[string]any{"id": 10001, "screen_name": "RedSender"},
		},
	}

	inboxWake := make(chan struct{}, 1)
	recvTimes := newInboxRecvTracker()
	recvAt := time.Now().Add(-20 * time.Millisecond)

	ok := runFastPathRedEnvelope(
		context.Background(), store, nil, &WeiboClient{}, group, nil, "acc-1",
		redEvent, recvAt, nil, inboxWake, recvTimes, log,
	)
	if ok {
		t.Fatal("expected fast-path to return false and fall back when persist fails")
	}

	var stagedInbox bool
	for _, q := range queries {
		if strings.Contains(q.SQL, `INSERT INTO "webim_inbox"`) {
			stagedInbox = true
		}
	}
	if !stagedInbox {
		t.Fatal("expected failed fast-path red envelope to fall back to StageWebIMInbox")
	}
	select {
	case <-inboxWake:
	default:
		t.Fatal("expected fallback StageWebIMInbox to signal inboxWake")
	}
	if gotRecv := recvTimes.Take(redEvent); !gotRecv.Equal(recvAt) {
		t.Fatalf("expected original recvAt preserved in recvTimes on fallback, got %v want %v", gotRecv, recvAt)
	}
}

func TestMaintenanceStartBackgroundContactSyncSingleFlightAndStop(t *testing.T) {
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	var contactCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/2/direct_messages/contacts.json":
			contactCalls.Add(1)
			started <- struct{}{}
			<-release
			_ = json.NewEncoder(w).Encode(map[string]any{
				"contacts": []map[string]any{
					{"user": map[string]any{"id": "60001", "type": 2, "name": "Group One"}},
				},
			})
		case "/webim/groupchat/query_join_groups.json":
			_ = json.NewEncoder(w).Encode(map[string]any{"join_groups": []any{}})
		case "/webim/2/direct_messages/public/contacts.json":
			_ = json.NewEncoder(w).Encode(map[string]any{"contacts": []any{}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	store, _ := newRecordedStore(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	sess := weiboclient.NewSession(localTestRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, nil)
	client := &WeiboClient{Session: sess}
	acc := RuntimeAccount{ID: "acc-1", OwnerUserID: "owner-1"}
	sched := NewLatestScheduler(store, client, nil, nil, acc.ID, 20, log)
	cfg := workerconfig.Application{PollIntervalMS: 15000, ContactSyncIntervalMS: 900000}
	maint := NewAccountMaintenance(store, client, nil, acc, sched, cfg, nil, log)

	callStart := time.Now()
	maint.StartBackgroundContactSync(context.Background(), "startup")
	maint.StartBackgroundContactSync(context.Background(), "startup-dup")
	if elapsed := time.Since(callStart); elapsed > 100*time.Millisecond {
		t.Fatalf("StartBackgroundContactSync blocked caller for %v", elapsed)
	}

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("expected background contact sync to invoke contacts endpoint")
	}
	time.Sleep(25 * time.Millisecond)
	if got := contactCalls.Load(); got != 1 {
		t.Fatalf("expected single-flight contact sync (1 call), got %d", got)
	}

	stopDone := make(chan struct{})
	go func() {
		maint.Stop()
		close(stopDone)
	}()
	select {
	case <-stopDone:
		t.Fatal("expected maint.Stop() to wait for in-flight background contact sync")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("maint.Stop() did not finish after releasing background contact sync")
	}
}
