package main

import (
	"bytes"
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	tgmodels "github.com/go-telegram/bot/models"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

func TestPublicationChunksPreserveCitationAndUnicode(t *testing.T) {
	body := strings.Repeat("长", 3398) + "[123, 456]" + strings.Repeat("😀", 4)
	chunks := publicationChunks(body)
	if len(chunks) != 2 || strings.Join(chunks, "") != body || !strings.HasPrefix(chunks[1], "[123, 456]") {
		t.Fatalf("citation split across %d chunks", len(chunks))
	}
	base, _ := url.Parse("https://archive.example/")
	result := citationHTML("<test> [123, 456]", base, "a", "g")
	if strings.Count(result, "<a href=") != 2 || !strings.Contains(result, "&lt;test&gt;") {
		t.Fatalf("unexpected HTML %s", result)
	}
}
func TestAPIErrorAndAlertTemplate(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"limit for secret-token","parameters":{"retry_after":24}}`))
	}))
	defer srv.Close()
	c := newClient(bot{Token: "secret-token", Root: srv.URL})
	defer c.http.CloseIdleConnections()
	err := c.sendHTML(context.Background(), "123", "hello", 0, nil)
	var e *apiError
	if !errors.As(err, &e) || e.Code != 429 || e.RetryAfter != 24 || strings.Contains(e.Error(), c.Token) {
		t.Fatal("rate limit or redaction was lost")
	}
	text, err := renderAlert(`{"matchedKeywords":["<k>"],"content":"<&","messageTime":0}`, "{{keywords}} {{time}} {{content}}", "en", time.UTC)
	if err != nil || text != "#&lt;k&gt; 1970-01-01 00:00:00 &lt;&amp;" {
		t.Fatalf("alert = %q, %v", text, err)
	}
}

func TestRetryBackoffSeconds(t *testing.T) {
	urgentWant := []int{1, 2, 4, 8, 16, 32, 64, 128, 256, 300}
	for attempt, want := range urgentWant {
		if got := retryBackoffSeconds(false, models.PriorityUrgent, attempt, 500, 0); got != want {
			t.Fatalf("urgent attempt=%d got %d, want %d", attempt, got, want)
		}
	}
	normalWant := []int{5, 10, 20, 40, 80, 160, 300, 300}
	for attempt, want := range normalWant {
		if got := retryBackoffSeconds(false, models.PriorityNormal, attempt, 500, 0); got != want {
			t.Fatalf("normal attempt=%d got %d, want %d", attempt, got, want)
		}
	}
	if got := retryBackoffSeconds(false, models.PriorityUrgent, 0, 429, 24); got != 24 {
		t.Fatalf("429 retryAfter=24 got %d, want 24", got)
	}
	if got := retryBackoffSeconds(false, models.PriorityUrgent, 0, 429, 999); got != 300 {
		t.Fatalf("429 retryAfter=999 got %d, want 300", got)
	}
	if got := retryBackoffSeconds(false, models.PriorityUrgent, 1, 429, 0); got != 60 {
		t.Fatalf("429 fallback attempt=1 got %d, want 60", got)
	}
	if got := retryBackoffSeconds(true, models.PriorityUrgent, 0, 500, 0); got != 30 {
		t.Fatalf("publication retry got %d, want 30", got)
	}
}

func TestSharedTransportAndTimeouts(t *testing.T) {
	w := &worker{}
	defer w.closeIdleClients()
	b := bot{ID: 7, Token: "tok-shared", Root: "https://api.telegram.org"}
	sendClient := w.telegramClient(b)
	pollClient := w.telegramPollClient(b)

	if sendClient.http.Transport != pollClient.http.Transport {
		t.Fatal("expected telegramClient and telegramPollClient to share the same http.Transport")
	}
	if sendClient.http.Timeout != telegramSendTimeout {
		t.Fatalf("send client timeout = %v, want %v", sendClient.http.Timeout, telegramSendTimeout)
	}
	if pollClient.http.Timeout != telegramPollTimeout {
		t.Fatalf("poll client timeout = %v, want %v", pollClient.http.Timeout, telegramPollTimeout)
	}
	tr, ok := sendClient.http.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected *http.Transport, got %T", sendClient.http.Transport)
	}
	if tr.MaxIdleConnsPerHost != 16 {
		t.Fatalf("MaxIdleConnsPerHost = %d, want 16", tr.MaxIdleConnsPerHost)
	}
	if tr.IdleConnTimeout != 5*time.Minute {
		t.Fatalf("IdleConnTimeout = %v, want 5m", tr.IdleConnTimeout)
	}
	if tr.TLSHandshakeTimeout != 5*time.Second {
		t.Fatalf("TLSHandshakeTimeout = %v, want 5s", tr.TLSHandshakeTimeout)
	}
	if tr.HTTP2 == nil || tr.HTTP2.SendPingTimeout != 15*time.Second || tr.HTTP2.PingTimeout != 5*time.Second {
		t.Fatalf("unexpected HTTP2 keepalive config: %+v", tr.HTTP2)
	}
}

func TestClaimPushJobSingleQueryAndUrgentLane(t *testing.T) {
	createdTS := time.Now().Add(-2 * time.Second).Unix()
	orm, getCalls := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		if strings.Contains(query, "WITH candidate AS") && strings.Contains(query, "UPDATE push_jobs") {
			return []string{"id", "owner_user_id", "channel_config_id", "rule_id", "target_chat", "attempts", "priority", "alert_json", "template", "created_at"},
				[][]driver.Value{{
					int64(42), "owner-1", int64(3), int64(9), "-1001", int64(1), int64(models.PriorityUrgent),
					`{"messageTypes":["red_envelope"],"senderName":"Alice","groupName":"G1","content":""}`, nil, createdTS,
				}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}

	j, ok, err := w.claimOne(context.Background(), pushesUrgent, "telegram")
	if err != nil || !ok {
		t.Fatalf("claimOne(pushesUrgent) failed: ok=%v err=%v", ok, err)
	}
	if j.id != 42 || j.priority != models.PriorityUrgent || j.ruleID != 9 || j.channel != 3 || j.attempts != 1 || j.createdAt != createdTS || j.claimStart.IsZero() {
		t.Fatalf("unexpected claimed job: %+v", j)
	}
	calls := getCalls()
	if len(calls) != 1 {
		t.Fatalf("expected single SQL round-trip for claimOne, got %d calls: %+v", len(calls), calls)
	}
	q := calls[0].Query
	for _, want := range []string{"WITH candidate AS", "AND priority > 0", "ORDER BY priority DESC, created_at ASC, id ASC", "FOR UPDATE SKIP LOCKED", "RETURNING"} {
		if !strings.Contains(q, want) {
			t.Fatalf("urgent claim SQL missing %q:\n%s", want, q)
		}
	}

	_, ok, err = w.claimOne(context.Background(), pushes, "telegram")
	if err != nil || !ok {
		t.Fatalf("claimOne(pushes) failed: ok=%v err=%v", ok, err)
	}
	calls = getCalls()
	if len(calls) != 2 {
		t.Fatalf("expected 2 total calls, got %d", len(calls))
	}
	if strings.Contains(calls[1].Query, "priority > 0") {
		t.Fatalf("general lane claim SQL should not filter priority > 0:\n%s", calls[1].Query)
	}
}

func TestDeliverFenceCombinedQueryAndAsyncTargetRefresh(t *testing.T) {
	getChatStarted := make(chan struct{})
	releaseGetChat := make(chan struct{})
	targetUpdated := make(chan struct{}, 1)
	var sendCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			sendCalls.Add(1)
			_, _ = rw.Write([]byte(`{"ok":true,"result":{"message_id":101}}`))
		case strings.HasSuffix(r.URL.Path, "/getChat"):
			select {
			case <-getChatStarted:
			default:
				close(getChatStarted)
			}
			<-releaseGetChat
			_, _ = rw.Write([]byte(`{"ok":true,"result":{"type":"supergroup","title":"RedPacket Group","username":"rpgroup"}}`))
		default:
			http.NotFound(rw, r)
		}
	}))
	defer srv.Close()

	orm, getCalls := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "WITH fenced AS"):
			return []string{"id", "owner_user_id", "label", "bot_token", "application_id", "root", "locale", "proxy_type", "proxy_host", "proxy_port", "proxy_username", "proxy_password"},
				[][]driver.Value{{int64(5), "owner-1", "Bot", "tok-5", "", srv.URL, "zh-CN", "", "", int64(0), "", ""}}, 1, nil
		case strings.Contains(query, `UPDATE "push_jobs"`):
			return nil, nil, 1, nil
		case strings.Contains(query, `FROM "push_targets"`):
			return []string{"display_name", "updated_at"}, [][]driver.Value{{"", int64(0)}}, 1, nil
		case strings.Contains(query, `UPDATE "push_targets"`):
			select {
			case targetUpdated <- struct{}{}:
			default:
			}
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	w := &worker{db: orm, zone: time.UTC}
	defer w.closeIdleClients()
	w.startTargetRefresher(ctx, &wg)

	j := job{
		id:       10,
		owner:    "owner-1",
		channel:  5,
		ruleID:   2,
		chat:     "-10099",
		token:    "tok-claim",
		priority: models.PriorityUrgent,
		raw:      `{"messageTypes":["red_envelope"],"senderName":"Bob","groupName":"VIP","content":""}`,
	}

	deliverDone := make(chan error, 1)
	go func() {
		deliverDone <- w.deliver(ctx, pushesUrgent, j)
	}()

	// deliver() must complete while /getChat is still blocked.
	select {
	case err := <-deliverDone:
		if err != nil {
			t.Fatalf("deliver failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("deliver blocked waiting for getChat target refresh")
	}
	if sendCalls.Load() != 1 {
		t.Fatalf("expected 1 sendMessage call, got %d", sendCalls.Load())
	}

	// Verify combined fence SQL ran instead of separate UPDATE + SELECT telegram_bots.
	fenceCalls := 0
	for _, c := range getCalls() {
		if strings.Contains(c.Query, "WITH fenced AS") {
			fenceCalls++
		}
	}
	if fenceCalls != 1 {
		t.Fatalf("expected 1 combined fence+bot query, got %d", fenceCalls)
	}

	// Background refresher should have reached /getChat; release it and confirm update completes.
	select {
	case <-getChatStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async target refresher to invoke getChat")
	}
	close(releaseGetChat)
	select {
	case <-targetUpdated:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async target refresher to update push_targets")
	}

	cancel()
	wg.Wait()
}

func TestDrainBatchLimitImmediateRedrainAndStaleSweepOrder(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		_, _ = rw.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
	}))
	defer srv.Close()

	var remaining atomic.Int32
	remaining.Store(3) // > limit(2), forces immediate re-drain without waiting on fallback
	var sweepCalls atomic.Int32
	var claimedBeforeSweep atomic.Int32

	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "WITH candidate AS"):
			if remaining.Add(-1) >= 0 {
				claimedBeforeSweep.Add(1)
				return []string{"id", "owner_user_id", "channel_config_id", "rule_id", "target_chat", "attempts", "priority", "alert_json", "template", "created_at"},
					[][]driver.Value{{
						int64(100 + claimedBeforeSweep.Load()), "owner-1", int64(1), int64(1), "123", int64(0), int64(models.PriorityUrgent),
						`{"messageTypes":["red_envelope"],"senderName":"A","groupName":"G","content":""}`, nil, time.Now().Unix(),
					}}, 1, nil
			}
			return nil, nil, 0, nil
		case strings.Contains(query, "WITH fenced AS"):
			return []string{"id", "owner_user_id", "label", "bot_token", "application_id", "root", "locale", "proxy_type", "proxy_host", "proxy_port", "proxy_username", "proxy_password"},
				[][]driver.Value{{int64(1), "owner-1", "Bot", "tok-1", "", srv.URL, "zh-CN", "", "", int64(0), "", ""}}, 1, nil
		case strings.Contains(query, `UPDATE "push_jobs"`) && strings.Contains(query, "NOT EXISTS"):
			sweepCalls.Add(1)
			return nil, nil, 0, nil
		case strings.Contains(query, `UPDATE "push_jobs"`):
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})

	w := &worker{db: orm, zone: time.UTC}
	defer w.closeIdleClients()

	// Urgent lane must NEVER run stale sweep even when empty.
	urgentEmptyQ := queue{platform: "telegram", table: "push_jobs", limit: 2, urgentOnly: true}
	remaining.Store(0)
	if n, err := w.drain(context.Background(), urgentEmptyQ); err != nil || n != 0 {
		t.Fatalf("urgent drain empty: n=%d err=%v", n, err)
	}
	if sweepCalls.Load() != 0 {
		t.Fatalf("urgent lane must not run stale sweep, got %d", sweepCalls.Load())
	}

	// General lane with 3 jobs and limit=2 must immediately re-drain via runQueueLoop without hitting 2s fallback.
	remaining.Store(3)
	claimedBeforeSweep.Store(0)
	sweepCalls.Store(0)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	genQ := queue{platform: "telegram", table: "push_jobs", limit: 2}
	wake := make(chan struct{}, 1)
	loopDone := make(chan struct{})
	start := time.Now()
	go func() {
		defer close(loopDone)
		w.runQueueLoop(ctx, genQ, wake, func() bool { return true })
	}()

	deadline := time.After(500 * time.Millisecond)
	for sweepCalls.Load() == 0 {
		select {
		case <-deadline:
			t.Fatalf("timed out waiting for immediate re-drain + post-drain stale sweep; claimed=%d sweeps=%d", claimedBeforeSweep.Load(), sweepCalls.Load())
		default:
			time.Sleep(5 * time.Millisecond)
		}
	}
	elapsed := time.Since(start)
	cancel()
	<-loopDone

	if claimedBeforeSweep.Load() != 3 {
		t.Fatalf("expected all 3 jobs claimed before stale sweep, got %d", claimedBeforeSweep.Load())
	}
	if sweepCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 stale sweep after queue drained, got %d", sweepCalls.Load())
	}
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("expected immediate re-drain well below 2s fallback, took %v", elapsed)
	}
}

func TestQueueWaitDurationsCapsToScheduledRetry(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		if strings.Contains(query, `UPDATE "push_jobs"`) {
			return nil, nil, 1, nil
		}
		if strings.Contains(query, `INSERT INTO "activity_logs"`) {
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	j := job{
		id:       77,
		owner:    "owner-1",
		channel:  1,
		chat:     "123",
		token:    "t1",
		attempts: 0,
		priority: models.PriorityUrgent,
	}
	applied, err := w.finish(context.Background(), pushesUrgent, j, errors.New("Telegram request failed or timed out"))
	if err != nil || !applied {
		t.Fatalf("finish failed: applied=%v err=%v", applied, err)
	}
	now := time.Now()
	healthy, disconnected := w.queueWaitDurations(pushesUrgent, 2*time.Second, 500*time.Millisecond, now)
	if healthy <= 0 || healthy >= 1500*time.Millisecond {
		t.Fatalf("expected healthy fallback capped near 1s urgent retry, got %v", healthy)
	}
	if disconnected != 500*time.Millisecond {
		t.Fatalf("expected disconnected fallback to remain 500ms when < retry, got %v", disconnected)
	}
	// Once past retry time, entry is cleared and defaults are restored.
	healthyAfter, discAfter := w.queueWaitDurations(pushesUrgent, 2*time.Second, 500*time.Millisecond, now.Add(3*time.Second))
	if healthyAfter != 2*time.Second || discAfter != 500*time.Millisecond {
		t.Fatalf("expected defaults restored after expiry, got healthy=%v disc=%v", healthyAfter, discAfter)
	}
}

func TestPublicationMultiChunkPacing(t *testing.T) {
	origPace := publicationChunkPace
	publicationChunkPace = 40 * time.Millisecond
	t.Cleanup(func() { publicationChunkPace = origPace })

	var sendTimes []time.Time
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		mu.Lock()
		sendTimes = append(sendTimes, time.Now())
		mu.Unlock()
		_, _ = rw.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
	}))
	defer srv.Close()

	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "WITH fenced AS"):
			return []string{"id", "owner_user_id", "label", "bot_token", "application_id", "root", "locale", "proxy_type", "proxy_host", "proxy_port", "proxy_username", "proxy_password"},
				[][]driver.Value{{int64(1), "owner-1", "Bot", "tok-1", "", srv.URL, "zh-CN", "", "", int64(0), "", ""}}, 1, nil
		case strings.Contains(query, `UPDATE "ai_job_publications"`):
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	defer w.closeIdleClients()

	twoChunkBody := strings.Repeat("A", 3400) + "\n\n" + strings.Repeat("B", 100)
	j := job{
		id:       88,
		owner:    "owner-1",
		channel:  1,
		chat:     "123",
		token:    "tok-pub",
		raw:      twoChunkBody,
		aiStatus: "succeeded",
		aiKind:   "summary",
	}
	if err := w.deliver(context.Background(), publications, j); err != nil {
		t.Fatalf("deliver publication failed: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(sendTimes) != 2 {
		t.Fatalf("expected 2 chunk sends, got %d", len(sendTimes))
	}
	if gap := sendTimes[1].Sub(sendTimes[0]); gap < 30*time.Millisecond {
		t.Fatalf("expected inter-chunk pacing >= 30ms, got %v", gap)
	}
}

func TestRuleMutationsEmitMonitorRulesNotify(t *testing.T) {
	orm, getCalls := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `INSERT INTO "push_targets"`):
			return []string{"id"}, [][]driver.Value{{int64(11)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "monitor_rules"`):
			return []string{"id"}, [][]driver.Value{{int64(21)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "monitor_rule_destinations"`):
			return []string{"id"}, [][]driver.Value{{int64(31)}}, 1, nil
		case strings.Contains(query, "FROM monitor_rules AS r"):
			return []string{"id", "dest_id", "dest_count", "enabled", "dest_enabled", "name", "match_type", "template", "keywords", "message_types", "source_accounts", "source_groups", "source_sender_uids", "source_sender_names"},
				[][]driver.Value{{
					int64(21), int64(31), int64(1), int64(1), int64(1),
					"红包", "contains", "", []byte(`["kw"]`), []byte(`["red_envelope"]`), []byte(`[]`), []byte(`[]`), []byte(`[]`), []byte(`[]`),
				}}, 1, nil
		case strings.Contains(query, `UPDATE "monitor_rules"`),
			strings.Contains(query, `UPDATE "monitor_rule_destinations"`),
			strings.Contains(query, `DELETE FROM "monitor_rules"`):
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	s := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:   tgChat{ID: 100, Type: "private"},
		actor:  tgUser{ID: 100, Language: "zh"},
		chatID: "100",
		userID: "100",
		rank:   3,
	}

	countNotify := func() int {
		n := 0
		for _, c := range getCalls() {
			if strings.Contains(c.Query, "pg_notify") && len(c.Args) > 0 && fmt.Sprint(c.Args[0]) == pgnotify.ChannelMonitorRules {
				n++
			}
		}
		return n
	}

	steps := []struct {
		name   string
		cmd    string
		arg    string
		action string
	}{
		{"addrule", "addrule", "msgtype:红包", ""},
		{"setrule", "setrule", "21 keywords 抢红包", ""},
		{"mute", "mute", "21", ""},
		{"alertmute", "alertmute", "21", ""},
		{"delrule", "delrule", "21", ""},
		{"card-delok", "card", "21", "delok"},
	}
	prev := 0
	for _, st := range steps {
		if _, err := w.ruleCommand(context.Background(), orm, s, st.cmd, st.arg, st.action, 1); err != nil {
			t.Fatalf("%s failed: %v", st.name, err)
		}
		got := countNotify()
		if got <= prev {
			t.Fatalf("%s did not emit pg_notify(%q); count stayed %d", st.name, pgnotify.ChannelMonitorRules, got)
		}
		prev = got
	}
}

func TestTelegramClientErrorClassificationAndFromUpdate(t *testing.T) {
	cases := []struct {
		name           string
		status         int
		body           string
		wantCode       int
		wantRetryAfter int
		wantNotMod     bool
	}{
		{
			name:       "not modified",
			status:     400,
			body:       `{"ok":false,"error_code":400,"description":"Bad Request: message is not modified (tok-secret pw-secret)"}`,
			wantCode:   400,
			wantNotMod: true,
		},
		{
			name:     "unauthorized",
			status:   401,
			body:     `{"ok":false,"error_code":401,"description":"Unauthorized tok-secret"}`,
			wantCode: 401,
		},
		{
			name:     "forbidden",
			status:   403,
			body:     `{"ok":false,"error_code":403,"description":"Forbidden pw-secret"}`,
			wantCode: 403,
		},
		{
			name:           "rate limit",
			status:         429,
			body:           `{"ok":false,"error_code":429,"description":"Too Many Requests tok-secret","parameters":{"retry_after":17}}`,
			wantCode:       429,
			wantRetryAfter: 17,
		},
		{
			name:     "server 502",
			status:   502,
			body:     `{"ok":false,"error_code":502,"description":"Bad Gateway pw-secret"}`,
			wantCode: 502,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			c := newClient(bot{Token: "tok-secret", Password: "pw-secret", Root: srv.URL})
			defer c.http.CloseIdleConnections()
			err := c.editHTML(context.Background(), "123", 5, "hello", nil)
			var ae *apiError
			if !errors.As(err, &ae) {
				t.Fatalf("expected *apiError, got %T (%v)", err, err)
			}
			if ae.Code != tc.wantCode || ae.RetryAfter != tc.wantRetryAfter {
				t.Fatalf("got code=%d retry=%d, want code=%d retry=%d", ae.Code, ae.RetryAfter, tc.wantCode, tc.wantRetryAfter)
			}
			if strings.Contains(ae.Description, "tok-secret") || strings.Contains(ae.Description, "pw-secret") {
				t.Fatalf("secret leaked in error description: %q", ae.Description)
			}
			if isMessageNotModifiedError(err) != tc.wantNotMod {
				t.Fatalf("isMessageNotModifiedError=%v, want %v", isMessageNotModifiedError(err), tc.wantNotMod)
			}
		})
	}

	// Verify fromTelegramUpdate handles both regular messages and inaccessible callback messages.
	upd := fromTelegramUpdate(&tgmodels.Update{
		ID: 99,
		CallbackQuery: &tgmodels.CallbackQuery{
			ID:   "cb-1",
			Data: "sr:5:card",
			From: tgmodels.User{ID: 7, Username: "alice", LanguageCode: "zh"},
			Message: tgmodels.MaybeInaccessibleMessage{
				Type: tgmodels.MaybeInaccessibleMessageTypeInaccessibleMessage,
				InaccessibleMessage: &tgmodels.InaccessibleMessage{
					MessageID: 55,
					Chat:      tgmodels.Chat{ID: -1001, Type: tgmodels.ChatTypeSupergroup, Title: "VIP"},
				},
			},
		},
	})
	if upd.ID != 99 || upd.Callback == nil || upd.Callback.Message == nil || upd.Callback.Message.ID != 55 || upd.Callback.Message.Chat.ID != -1001 || upd.Callback.From.Username != "alice" {
		t.Fatalf("unexpected converted update: %+v", upd)
	}
}

func TestPushDeliveryTimingLogsAndErrorClass(t *testing.T) {
	var logBuf bytes.Buffer
	origLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, nil)))
	t.Cleanup(func() { slog.SetDefault(origLogger) })

	var mode atomic.Int32 // 0 = ok, 1 = 429
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if mode.Load() == 1 {
			rw.WriteHeader(http.StatusTooManyRequests)
			_, _ = rw.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests secret-tok","parameters":{"retry_after":5}}`))
			return
		}
		_, _ = rw.Write([]byte(`{"ok":true,"result":{"message_id":555}}`))
	}))
	defer srv.Close()

	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "WITH fenced AS"):
			return []string{"id", "owner_user_id", "label", "bot_token", "application_id", "root", "locale", "proxy_type", "proxy_host", "proxy_port", "proxy_username", "proxy_password"},
				[][]driver.Value{{int64(5), "owner-pii", "Bot", "secret-tok", "", srv.URL, "zh-CN", "", "", int64(0), "", "proxy-pw"}}, 1, nil
		case strings.Contains(query, `UPDATE "push_jobs"`):
			return nil, nil, 1, nil
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	defer w.closeIdleClients()

	now := time.Now()
	j := job{
		id:         901,
		owner:      "owner-pii",
		channel:    5,
		ruleID:     9,
		chat:       "-100999888",
		token:      "claim-tok",
		attempts:   0,
		priority:   models.PriorityUrgent,
		createdAt:  now.Add(-1 * time.Second).Unix(),
		claimStart: now.Add(-10 * time.Millisecond),
		claimDur:   3 * time.Millisecond,
		raw:        `{"messageTypes":["red_envelope"],"senderName":"SecretSender","groupName":"PrivateGroup","content":"SecretMsg"}`,
	}

	// 1. Successful urgent delivery log
	if err := w.deliver(context.Background(), pushesUrgent, j); err != nil {
		t.Fatalf("deliver success failed: %v", err)
	}
	// 2. Failed 429 delivery log
	mode.Store(1)
	if err := w.deliver(context.Background(), pushesUrgent, j); err != nil {
		t.Fatalf("deliver 429 failed: %v", err)
	}

	rawLogs := logBuf.String()
	for _, secret := range []string{"secret-tok", "proxy-pw", "owner-pii", "-100999888", "SecretSender", "PrivateGroup", "SecretMsg"} {
		if strings.Contains(rawLogs, secret) {
			t.Fatalf("timing log leaked secret/PII %q:\n%s", secret, rawLogs)
		}
	}

	lines := strings.Split(strings.TrimSpace(rawLogs), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 structured log lines, got %d:\n%s", len(lines), rawLogs)
	}

	var okRec, failRec map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &okRec); err != nil {
		t.Fatalf("unmarshal ok log: %v", err)
	}
	for _, field := range []string{"job_id", "platform", "priority", "lane", "attempts", "queued_age_ms", "claim_ms", "fence_ms", "render_ms", "api_ms", "finish_ms", "total_deliver_ms"} {
		if _, ok := okRec[field]; !ok {
			t.Fatalf("success log missing field %q: %+v", field, okRec)
		}
	}
	if okRec["lane"] != "urgent" || okRec["platform"] != "telegram" {
		t.Fatalf("unexpected lane/platform in success log: %+v", okRec)
	}

	if err := json.Unmarshal([]byte(lines[1]), &failRec); err != nil {
		t.Fatalf("unmarshal fail log: %v", err)
	}
	if failRec["error_class"] != "rate_limited" || failRec["error_code"] != float64(429) {
		t.Fatalf("unexpected error classification in fail log: %+v", failRec)
	}
	if _, ok := failRec["api_ms"]; !ok {
		t.Fatalf("fail log missing api_ms: %+v", failRec)
	}
	if got := pushErrorClass(errors.New("timeout")); got != "network_or_timeout" {
		t.Fatalf("pushErrorClass(timeout) = %q, want network_or_timeout", got)
	}
}

func TestDeliverDiscordAsyncTargetRefresh(t *testing.T) {
	getChannelStarted := make(chan struct{})
	releaseGetChannel := make(chan struct{})
	targetUpdated := make(chan struct{}, 1)
	var sendCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			sendCalls.Add(1)
			_, _ = rw.Write([]byte(`{"id":"m1"}`))
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/channels/"):
			select {
			case <-getChannelStarted:
			default:
				close(getChannelStarted)
			}
			<-releaseGetChannel
			_, _ = rw.Write([]byte(`{"id":"chan-9","type":0,"name":"alerts"}`))
		default:
			http.NotFound(rw, r)
		}
	}))
	defer srv.Close()

	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `UPDATE "push_jobs"`):
			return nil, nil, 1, nil
		case strings.Contains(query, `FROM "push_targets"`):
			return []string{"chat_type", "display_name", "updated_at"}, [][]driver.Value{{"", "", int64(0)}}, 1, nil
		case strings.Contains(query, `UPDATE "push_targets"`):
			select {
			case targetUpdated <- struct{}{}:
			default:
			}
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	w := &worker{db: orm, zone: time.UTC}
	defer w.closeIdleClients()
	w.startTargetRefresher(ctx, &wg)

	j := job{
		id:        301,
		owner:     "owner-1",
		channel:   9,
		chat:      "chan-9",
		token:     "claim-dc",
		priority:  models.PriorityUrgent,
		createdAt: time.Now().Unix(),
		raw:       `{"messageTypes":["red_envelope"],"senderName":"Bob","groupName":"VIP","content":""}`,
	}
	b := bot{ID: 9, Platform: "discord", Owner: "owner-1", Token: "dc-tok", Root: srv.URL, Locale: "zh-CN"}

	deliverDone := make(chan error, 1)
	go func() {
		deliverDone <- w.deliverDiscord(ctx, discordPushes, j, b, time.Now(), time.Millisecond)
	}()

	select {
	case err := <-deliverDone:
		if err != nil {
			t.Fatalf("deliverDiscord failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("deliverDiscord blocked waiting for Discord getChannel target refresh")
	}
	if sendCalls.Load() != 1 {
		t.Fatalf("expected 1 Discord sendMessage call, got %d", sendCalls.Load())
	}

	select {
	case <-getChannelStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async target refresher to invoke Discord getChannel")
	}
	close(releaseGetChannel)
	select {
	case <-targetUpdated:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async target refresher to update Discord push_targets")
	}

	cancel()
	wg.Wait()
}
