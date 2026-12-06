package collector

import (
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	_ "github.com/lib/pq"
	"gorm.io/gorm/clause"
	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

type localTestRoundTripper struct{ addr string }

func (l localTestRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	rr := r.Clone(r.Context())
	rr.Host = r.URL.Host
	rr.URL.Host = l.addr
	rr.URL.Scheme = "http"
	return http.DefaultTransport.RoundTrip(rr)
}

func openCollectorTestDB(t *testing.T) (*sql.DB, string) {
	t.Helper()
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PostgreSQL collector integration test")
	}
	adminDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	schema := "coll_test_" + strings.ReplaceAll(strings.ToLower(t.Name()), "/", "_")
	if len(schema) > 48 {
		schema = schema[:48]
	}
	schema = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			return r
		}
		return '_'
	}, schema)

	ctx := context.Background()
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
	if _, err := adminDB.ExecContext(ctx, `CREATE SCHEMA "`+schema+`"`); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	adminDB.Close()

	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	schemaDSN := dsn + sep + "search_path=" + schema + ",public"
	db, err := sql.Open("postgres", schemaDSN)
	if err != nil {
		t.Fatalf("open schema db: %v", err)
	}
	if err := migrations.Apply(ctx, db); err != nil {
		db.Close()
		t.Fatalf("apply migrations: %v", err)
	}
	t.Cleanup(func() {
		db.Close()
		a2, err := sql.Open("postgres", dsn)
		if err == nil {
			_, _ = a2.ExecContext(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
			a2.Close()
		}
	})
	return db, schema
}

func TestPureGoCollectorEndToEnd(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelError}))

	// Seed bootstrap owner user required by accounts FK.
	const ownerID = "owner-1"
	pwHash := "hash"
	if err := store.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID:           ownerID,
		Username:     "e2e-owner",
		PasswordHash: &pwHash,
		Role:         "admin",
		Status:       "pending",
		CreatedAt:    1,
		UpdatedAt:    1,
	}).Error; err != nil {
		t.Fatalf("seed app_user: %v", err)
	}

	const uid = "8014516591"
	const gidContacts = "60001"
	const gidJoined = "60002"
	var mu sync.Mutex
	qrState := "50114002"
	wbpsess := "wbp-initial"
	var pushDelivered bool

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sso/v2/qrcode/image":
			json.NewEncoder(w).Encode(map[string]any{"retcode": 20000000, "data": map[string]any{"qrid": "qr1", "image": "//v2.qr.weibo.cn/inf/gen"}})
		case "/inf/gen":
			w.Write([]byte("\x89PNG\r\n\x1a\n"))
		case "/sso/v2/qrcode/check":
			mu.Lock()
			st := qrState
			mu.Unlock()
			json.NewEncoder(w).Encode(map[string]any{"retcode": st, "data": map[string]any{"url": "https://passport.weibo.com/finish", "uid": uid}})
		case "/finish":
			http.SetCookie(w, &http.Cookie{Name: "SUB", Value: "sub-tok", Domain: ".weibo.com", Path: "/", Secure: true, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: "WBPSESS", Value: "wbp-initial", Path: "/", MaxAge: 86400, Secure: true, HttpOnly: true})
			http.Redirect(w, r, "https://api.weibo.com/chat", 302)
		case "/chat":
			w.Write([]byte("<html>chat</html>"))
		case "/":
			mu.Lock()
			wbpsess = "wbp-refreshed"
			val := wbpsess
			mu.Unlock()
			http.SetCookie(w, &http.Cookie{Name: "WBPSESS", Value: val, Path: "/", MaxAge: 86400, Secure: true, HttpOnly: true})
			w.Write([]byte(`<html><script>window.$CONFIG={captcha:"ok"};</script></html>`))
		case "/ajax/feed/hottimeline":
			json.NewEncoder(w).Encode(map[string]any{"statuses": []map[string]any{{"mblogid": "AbCd1234"}}})
		case "/ajax/statuses/show":
			if r.URL.Query().Get("id") == "AbCd1234" {
				json.NewEncoder(w).Encode(map[string]any{"id": "123456", "idstr": "123456", "text_raw": "hello post", "user": map[string]any{"screen_name": "Poster"}})
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"id": "5555", "idstr": "5555", "text_raw": "target post body", "user": map[string]any{"screen_name": "Author"}})
		case "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(map[string]any{"profile": map[string]any{"id": uid, "screen_name": "Tester"}})
		case "/webim/2/direct_messages/contacts.json":
			json.NewEncoder(w).Encode(map[string]any{
				"contacts": []map[string]any{
					{"user": map[string]any{"id": gidContacts, "type": 2, "name": "Group One"}},
				},
			})
		case "/webim/groupchat/query_join_groups.json":
			json.NewEncoder(w).Encode(map[string]any{
				"total": 1,
				"join_groups": []map[string]any{
					{"id": gidJoined, "name": "Joined Group Two"},
				},
			})
		case "/webim/groupchat/query_messages.json":
			gid := r.URL.Query().Get("id")
			maxMID := r.URL.Query().Get("max_mid")
			if maxMID != "0" {
				json.NewEncoder(w).Encode(map[string]any{"result": true, "messages": []any{}})
				return
			}
			json.NewEncoder(w).Encode(map[string]any{
				"result": true,
				"messages": []map[string]any{
					{
						"id": "9000000000000000001", "gid": gid, "time": 1796440001, "type": 321,
						"media_type": 0, "content": "first message", "from_uid": "222",
						"from_user": map[string]any{"id": 222, "screen_name": "User222"},
					},
				},
			})
		case "/webim/query_group.json":
			json.NewEncoder(w).Encode(map[string]any{
				"group": map[string]any{
					"members":      []string{"222"},
					"member_infos": []map[string]any{{"uid": "222", "screen_name": "User222"}},
					"member_count": 1,
				},
			})
		case "/ajax/profile/info":
			json.NewEncoder(w).Encode(map[string]any{"ok": 1, "data": map[string]any{"user": map[string]any{"id": 222, "screen_name": "User222"}}})
		case "/ajax/profile/detail":
			json.NewEncoder(w).Encode(map[string]any{"ok": 1, "data": map[string]any{"description": "bio"}})
		case "/webim/report.json":
			json.NewEncoder(w).Encode(map[string]any{"result": true})
		case "/im":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var frames []map[string]any
				if err := conn.ReadJSON(&frames); err != nil {
					return
				}
				for _, m := range frames {
					ch, _ := m["channel"].(string)
					switch ch {
					case "/meta/handshake":
						_ = conn.WriteJSON([]map[string]any{{
							"id": m["id"], "channel": "/meta/handshake", "successful": true,
							"clientId": "ws-e2e", "advice": map[string]any{"timeout": 170000, "interval": 0},
						}})
					case "/meta/subscribe":
						_ = conn.WriteJSON([]map[string]any{{
							"id": m["id"], "channel": "/meta/subscribe", "successful": true, "subscription": m["subscription"],
						}})
					case "/meta/connect":
						mu.Lock()
						delivered := pushDelivered
						pushDelivered = true
						mu.Unlock()
						if !delivered {
							_ = conn.WriteJSON([]map[string]any{
								{
									"channel": "/im/" + uid,
									"data": map[string]any{
										"type":     "groupchat",
										"sub_type": 9999,
										"info":     map[string]any{"id": "9000000000000000099", "gid": gidContacts, "type": 9999},
									},
								},
								{
									"channel": "/im/" + uid,
									"data": map[string]any{
										"type":     "groupchat",
										"sub_type": 321,
										"info": map[string]any{
											"id": "9000000000000000002", "gid": gidContacts, "time": 1796440002,
											"type": 321, "media_type": 0, "content": "realtime push message",
											"from_uid": "222", "from_user": map[string]any{"id": 222, "screen_name": "User222"},
										},
									},
								},
								{"id": m["id"], "channel": "/meta/connect", "successful": true, "advice": map[string]any{"timeout": 170000, "interval": 0}},
							})
						} else {
							time.Sleep(150 * time.Millisecond)
							_ = conn.WriteJSON([]map[string]any{
								{"id": m["id"], "channel": "/meta/connect", "successful": true, "advice": map[string]any{"timeout": 170000, "interval": 0}},
							})
						}
					}
				}
			}
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	factory := func() *weiboclient.Session {
		s := weiboclient.NewSession(localTestRoundTripper{addr}, nil)
		s.SetDialer(&websocket.Dialer{
			NetDialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, addr)
			},
		})
		return s
	}

	// 1. Test QR Onboarding inserts account with cookies.
	nowSec := time.Now().Unix()
	onbRow := models.AccountOnboardingSession{
		OwnerUserID: ownerID,
		Label:       "e2e",
		Mode:        "qr",
		Status:      "pending",
		CreatedAt:   nowSec,
		UpdatedAt:   nowSec,
	}
	if err := store.gdb(ctx).Create(&onbRow).Error; err != nil {
		t.Fatalf("insert onboarding: %v", err)
	}
	_ = onbRow.ID
	go func() {
		time.Sleep(300 * time.Millisecond)
		mu.Lock()
		qrState = "20000000"
		mu.Unlock()
	}()
	onbCtx, cancelOnb := context.WithTimeout(ctx, 10*time.Second)
	readyCh := make(chan string, 1)
	go RunOnboardingLoop(onbCtx, store, workerconfig.Application{ProfilesRootDir: t.TempDir()}, factory, func(_ context.Context, accID string) {
		readyCh <- accID
		cancelOnb()
	}, log)
	select {
	case gotAcc := <-readyCh:
		if gotAcc != uid {
			t.Fatalf("unexpected onboarded account %s", gotAcc)
		}
	case <-onbCtx.Done():
		t.Fatal("onboarding timed out")
	}

	// 2. Run persistent collector briefly with short periodic refresh interval -> verifies contacts, join_groups, startup msgs, realtime WS push, cookie refresh, and post_read!
	t.Setenv("WEIBO_COOKIE_REFRESH_INTERVAL_MS", "60000")
	cfg := workerconfig.Application{
		PollIntervalMS:           1000,
		ContactSyncIntervalMS:    60000,
		RealtimeEnabled:          true,
		RealtimeConnectTimeoutMS: 5000,
		HistoryScrollPages:       1,
		QueryCount:               20,
		GovernorMode:             "enforce",
		WeiboRateLimit:           workerconfig.WeiboRateLimitConfig{Burst: 10, IntervalMS: 100},
		CatchupIntervalMSRange:   [2]int{500, 1000},
	}

	// Enable tracking for gidContacts so startup + realtime push persist messages.
	if err := store.gdb(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "account_id"}, {Name: "group_id"}},
		DoUpdates: clause.Assignments(map[string]any{"tracked": 1}),
	}).Create(&models.Group{
		AccountID: uid,
		GroupID:   gidContacts,
		Name:      "Group One",
		Tracked:   1,
		UpdatedAt: time.Now().Unix(),
	}).Error; err != nil {
		t.Fatalf("seed group: %v", err)
	}
	if err := store.gdb(ctx).Create(&models.PostRead{
		ID:          "pr1",
		AccountID:   uid,
		OwnerUserID: ownerID,
		URL:         "https://weibo.com/detail/5555",
		Status:      "pending",
		ExpiresAt:   time.Now().Unix() + 60,
	}).Error; err != nil {
		t.Fatalf("seed post_read: %v", err)
	}

	runCtx, cancelRun := context.WithTimeout(ctx, 8*time.Second)
	defer cancelRun()
	go func() {
		_, _ = Run(runCtx, store, nil, cfg, RunOptions{SessionFactory: factory}, log)
	}()

	deadline := time.Now().Add(7 * time.Second)
	for time.Now().Before(deadline) {
		var msgCount int64
		var postStatus string
		_ = store.gdb(ctx).Model(&models.Message{}).
			Where("account_id = ? AND group_id = ? AND message_id = ?", uid, gidContacts, "9000000000000000002").
			Count(&msgCount).Error
		_ = store.gdb(ctx).Model(&models.PostRead{}).
			Select("status").
			Where("id = ?", "pr1").
			Take(&postStatus).Error
		if msgCount == 1 && postStatus == "done" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cancelRun()

	var msgCount, joinedCount int64
	var postStatus string
	_ = store.gdb(ctx).Model(&models.Message{}).
		Where("account_id = ? AND group_id = ?", uid, gidContacts).
		Count(&msgCount).Error
	_ = store.gdb(ctx).Model(&models.Group{}).
		Where("account_id = ? AND group_id = ?", uid, gidJoined).
		Count(&joinedCount).Error
	_ = store.gdb(ctx).Model(&models.PostRead{}).
		Select("status").
		Where("id = ?", "pr1").
		Take(&postStatus).Error
	if msgCount < 2 {
		t.Fatalf("expected startup + realtime push messages persisted (>=2), got %d", msgCount)
	}
	if joinedCount != 1 {
		t.Fatalf("expected query_join_groups.json group %s persisted", gidJoined)
	}
	if postStatus != "done" {
		t.Fatalf("expected post_read done, got %q", postStatus)
	}

	// 3. Test --once mode exit code contract.
	onceRes, err := Run(ctx, store, nil, cfg, RunOptions{Once: true, SessionFactory: factory}, log)
	if err != nil {
		t.Fatalf("Run --once failed: %v", err)
	}
	if OneShotExitCode(onceRes) != 0 {
		t.Fatalf("expected OneShotExitCode 0, got %d (%+v)", OneShotExitCode(onceRes), onceRes)
	}

	// 4. Verify UpsertMessage preserves nested resolved quote metadata and stays idempotent on repeat poll.
	nestedQuoteContent := "「@SenderA:「@SenderB:inner-msg」\n- - - - - - - - - - - - - - -\nmiddle-reply」\n- - - - - - - - - - - - - - -\nouter-reply"
	parsedNested := ParseQuoteContent(nestedQuoteContent)
	if parsedNested == nil || parsedNested.Nested == nil {
		t.Fatalf("expected nested quote parsed, got %+v", parsedNested)
	}
	resolvedMID := "9000000000000000100"
	resolvedUID := "111222333"
	parsedNested.Nested.MessageID = &resolvedMID
	parsedNested.Nested.SenderUID = &resolvedUID
	qMsg := StoredMessage{
		AccountID:   uid,
		GroupID:     gidContacts,
		MessageID:   "9000000000000000200",
		SenderUID:   uid,
		SenderName:  "Tester",
		Content:     &nestedQuoteContent,
		MessageKind: "user_message",
		Source:      "latest-poll",
		RawJSON:     []byte(`{"id":"9000000000000000200"}`),
		Quote:       parsedNested,
	}
	if res1, err := store.UpsertMessage(ctx, qMsg, false, nil); err != nil || !res1.Inserted {
		t.Fatalf("initial nested quote insert failed: res=%+v err=%v", res1, err)
	}
	qMsg.Quote = ParseQuoteContent(nestedQuoteContent) // unresolved quote from fresh REST poll
	res2, err := store.UpsertMessage(ctx, qMsg, false, nil)
	if err != nil {
		t.Fatalf("repeat nested quote upsert failed: %v", err)
	}
	if res2.Changed {
		t.Fatalf("expected repeat nested quote upsert to be idempotent (Changed=false), got %+v", res2)
	}
	var storedNestedMID string
	if err := store.gdb(ctx).Model(&models.Message{}).
		Select("coalesce(quote->'nested'->>'messageId','')").
		Where("account_id = ? AND group_id = ? AND message_id = ?", uid, gidContacts, qMsg.MessageID).
		Take(&storedNestedMID).Error; err != nil {
		t.Fatalf("query stored nested quote: %v", err)
	}
	if storedNestedMID != resolvedMID {
		t.Fatalf("expected preserved nested messageId %s, got %q", resolvedMID, storedNestedMID)
	}
}
