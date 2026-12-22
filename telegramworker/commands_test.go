package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// --- Minimal in-memory SQL driver stub for GORM unit tests ---

type sqlCall struct {
	Query string
	Args  []any
}

type mockDBResponder func(query string, args []any) (cols []string, rows [][]driver.Value, affected int64, err error)

type mockDriverRegistry struct {
	mu       sync.Mutex
	handlers map[string]mockDBResponder
	calls    map[string][]sqlCall
	activeTx map[string]int
}

var (
	mockSQLReg = &mockDriverRegistry{
		handlers: map[string]mockDBResponder{},
		calls:    map[string][]sqlCall{},
		activeTx: map[string]int{},
	}
	mockDriverOnce sync.Once
	mockDSNSeq     atomic.Int64
)

type stubDriver struct{}
type stubConn struct{ dsn string }
type stubTx struct{ dsn string }
type stubRows struct {
	cols []string
	data [][]driver.Value
	idx  int
}

func (r *stubRows) Columns() []string { return r.cols }
func (r *stubRows) Close() error      { return nil }
func (r *stubRows) Next(dest []driver.Value) error {
	if r.idx >= len(r.data) {
		return io.EOF
	}
	copy(dest, r.data[r.idx])
	r.idx++
	return nil
}

func (t stubTx) Commit() error {
	mockSQLReg.mu.Lock()
	mockSQLReg.activeTx[t.dsn]--
	mockSQLReg.mu.Unlock()
	return nil
}
func (t stubTx) Rollback() error {
	mockSQLReg.mu.Lock()
	mockSQLReg.activeTx[t.dsn]--
	mockSQLReg.mu.Unlock()
	return nil
}

func (stubDriver) Open(dsn string) (driver.Conn, error) {
	return &stubConn{dsn: dsn}, nil
}

func (c *stubConn) Prepare(string) (driver.Stmt, error) { return nil, driver.ErrSkip }
func (c *stubConn) Close() error                        { return nil }
func (c *stubConn) Begin() (driver.Tx, error) {
	mockSQLReg.mu.Lock()
	mockSQLReg.activeTx[c.dsn]++
	mockSQLReg.mu.Unlock()
	return stubTx{dsn: c.dsn}, nil
}
func (c *stubConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	mockSQLReg.mu.Lock()
	mockSQLReg.activeTx[c.dsn]++
	mockSQLReg.mu.Unlock()
	return stubTx{dsn: c.dsn}, nil
}

func mockActiveTxCount(dsn string) int {
	mockSQLReg.mu.Lock()
	defer mockSQLReg.mu.Unlock()
	return mockSQLReg.activeTx[dsn]
}

func (c *stubConn) recordAndHandle(query string, namedArgs []driver.NamedValue) (cols []string, rows [][]driver.Value, affected int64, err error) {
	args := make([]any, len(namedArgs))
	for i, a := range namedArgs {
		args[i] = a.Value
	}
	mockSQLReg.mu.Lock()
	mockSQLReg.calls[c.dsn] = append(mockSQLReg.calls[c.dsn], sqlCall{Query: query, Args: args})
	h := mockSQLReg.handlers[c.dsn]
	mockSQLReg.mu.Unlock()
	if h == nil {
		return nil, nil, 0, nil
	}
	return h(query, args)
}

func (c *stubConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	_, _, affected, err := c.recordAndHandle(query, args)
	if err != nil {
		return nil, err
	}
	return driver.RowsAffected(affected), nil
}

func (c *stubConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	cols, rows, _, err := c.recordAndHandle(query, args)
	if err != nil {
		return nil, err
	}
	if cols == nil {
		cols = []string{"id"}
	}
	return &stubRows{cols: cols, data: rows}, nil
}

func openMockGormDB(t *testing.T, handler mockDBResponder) (*gorm.DB, func() []sqlCall) {
	t.Helper()
	mockDriverOnce.Do(func() {
		sql.Register("tgworker_mock_pg", stubDriver{})
	})
	dsn := fmt.Sprintf("mock-%d", mockDSNSeq.Add(1))
	mockSQLReg.mu.Lock()
	mockSQLReg.handlers[dsn] = handler
	mockSQLReg.calls[dsn] = nil
	mockSQLReg.mu.Unlock()

	sqlDB, err := sql.Open("tgworker_mock_pg", dsn)
	if err != nil {
		t.Fatalf("sql.Open mock failed: %v", err)
	}
	t.Cleanup(func() {
		_ = sqlDB.Close()
		mockSQLReg.mu.Lock()
		delete(mockSQLReg.handlers, dsn)
		delete(mockSQLReg.calls, dsn)
		delete(mockSQLReg.activeTx, dsn)
		mockSQLReg.mu.Unlock()
	})
	orm, err := gorm.Open(postgres.New(postgres.Config{Conn: sqlDB}), &gorm.Config{
		Logger: logger.Discard,
	})
	if err != nil {
		t.Fatalf("gorm.Open mock failed: %v", err)
	}
	getCalls := func() []sqlCall {
		mockSQLReg.mu.Lock()
		defer mockSQLReg.mu.Unlock()
		out := make([]sqlCall, len(mockSQLReg.calls[dsn]))
		copy(out, mockSQLReg.calls[dsn])
		return out
	}
	return orm, getCalls
}

func enabledBotSQLRow() ([]string, [][]driver.Value) {
	return []string{"id", "owner_user_id", "label", "bot_token", "application_id", "root", "locale", "proxy_type", "proxy_host", "proxy_port", "proxy_username", "proxy_password"},
		[][]driver.Value{{int64(1), "owner-1", "OpsBot", "tok-1", "", "", "zh-CN", "", "", int64(0), "", ""}}
}

type recordedTGCall struct {
	Method string
	Body   map[string]any
}

func decodeMockTelegramBody(r *http.Request) map[string]any {
	body := map[string]any{}
	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/") {
		if err := r.ParseMultipartForm(4 << 20); err == nil && r.MultipartForm != nil {
			for k, vals := range r.MultipartForm.Value {
				if len(vals) == 0 {
					continue
				}
				v := vals[0]
				if len(v) > 0 && (v[0] == '{' || v[0] == '[') {
					var parsed any
					if json.Unmarshal([]byte(v), &parsed) == nil {
						body[k] = parsed
						continue
					}
				}
				switch v {
				case "true":
					body[k] = true
				case "false":
					body[k] = false
				default:
					body[k] = v
				}
			}
		}
		return body
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	return body
}

func newMockTelegramServer(t *testing.T, failDelete bool) (*httptest.Server, func() []recordedTGCall) {
	t.Helper()
	var mu sync.Mutex
	var calls []recordedTGCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		method := parts[len(parts)-1]
		body := decodeMockTelegramBody(r)
		mu.Lock()
		calls = append(calls, recordedTGCall{Method: method, Body: body})
		mu.Unlock()
		if method == "deleteMessage" && failDelete {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: message can't be deleted"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		if method == "sendMessage" || method == "editMessageText" {
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []recordedTGCall {
		mu.Lock()
		defer mu.Unlock()
		out := make([]recordedTGCall, len(calls))
		copy(out, calls)
		return out
	}
}

// --- Tests ---

func TestParseSlashCommandAndCallback(t *testing.T) {
	// Leading spaces should be trimmed cleanly
	cmd, arg, ok := parseSlashCommand("   /rules 2", "mybot")
	if !ok || cmd != "rules" || arg != "2" {
		t.Fatalf("leading space parse failed: %q %q %v", cmd, arg, ok)
	}
	cmd, arg, ok = parseSlashCommand("/start@MyBot ABCD1234", "mybot")
	if !ok || cmd != "start" || arg != "ABCD1234" {
		t.Fatalf("@mention parse failed: %q %q %v", cmd, arg, ok)
	}
	if _, _, ok := parseSlashCommand("/rules@otherbot", "mybot"); ok {
		t.Fatalf("command addressed to another bot must be ignored")
	}

	cbCases := []struct {
		data             string
		cmd, arg, action string
		ok               bool
	}{
		{"mn:home", "menu", "", "", true},
		{"mn:rules", "rules", "1", "", true},
		{"mn:groups", "groups", "1", "", true},
		{"rl:3", "rules", "3", "", true},
		{"sr:12", "card", "12", "", true},
		{"sr:12:matchtype", "card", "12", "matchtype", true},
		{"sr:12:setmt:regex", "card", "12", "setmt:regex", true},
		{"sr:12:delask", "card", "12", "delask", true},
		{"al:9:card", "alertcard", "9", "card", true},
		{"al:9:mute", "alertmute", "9", "mute", true},
		{"ug:2", "usegroup", "2", "cb", true},
		{"up:1", "useprompt", "1", "cb", true},
		{"up:off", "useprompt", "off", "cb", true},
		{"unknown:foo", "", "", "", false},
		{"", "", "", "", false},
	}
	for _, tc := range cbCases {
		c, a, act, ok := parseCallback(tc.data)
		if ok != tc.ok || c != tc.cmd || a != tc.arg || act != tc.action {
			t.Errorf("parseCallback(%q) = (%q,%q,%q,%v), want (%q,%q,%q,%v)", tc.data, c, a, act, ok, tc.cmd, tc.arg, tc.action, tc.ok)
		}
	}
}

func TestDeepLinkStartAndUnboundPushTargetProtection(t *testing.T) {
	redeemOK := false
	pushTargetInserts := 0
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM telegram_bots"):
			cols, rows := enabledBotSQLRow()
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "whitelist_grants"`):
			return []string{"coalesce"}, [][]driver.Value{{int64(0)}}, 1, nil
		case strings.Contains(query, `UPDATE "auth_codes"`):
			if redeemOK {
				return []string{"id", "level"}, [][]driver.Value{{int64(7), "admin"}}, 1, nil
			}
			return []string{"id", "level"}, nil, 0, nil
		case strings.Contains(query, `INSERT INTO "push_targets"`):
			pushTargetInserts++
			return []string{"id"}, [][]driver.Value{{int64(11)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "whitelist_grants"`):
			return []string{"id"}, [][]driver.Value{{int64(22)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(33)}}, 1, nil
		}
		return nil, nil, 0, nil
	})

	w := &worker{db: orm, zone: time.UTC}
	s := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Token: "tok-1", Locale: "zh-CN"},
		chat:   tgChat{ID: 555, Type: "private", First: "Alice"},
		actor:  tgUser{ID: 555, Username: "alice", Language: "zh"},
		chatID: "555",
		userID: "555",
	}

	// 1. Unbound /start without arg must NOT insert push_targets
	ans, err := w.dispatch(context.Background(), s, "start", "", "", 1)
	if err != nil {
		t.Fatalf("unbound /start failed: %v", err)
	}
	if pushTargetInserts != 0 {
		t.Fatalf("expected 0 push_targets inserts on unbound /start, got %d", pushTargetInserts)
	}
	if !strings.Contains(ans.text, "授权码") {
		t.Fatalf("expected bind start prompt, got: %s", ans.text)
	}

	// 2. Deep-link /start INVALID_CODE must NOT insert push_targets
	ans, err = w.dispatch(context.Background(), s, "start", "BADCODE99", "", 2)
	if err != nil {
		t.Fatalf("/start invalid code failed: %v", err)
	}
	if pushTargetInserts != 0 {
		t.Fatalf("expected 0 push_targets inserts on invalid code, got %d", pushTargetInserts)
	}
	if !strings.Contains(ans.text, "无效或已过期") {
		t.Fatalf("expected invalid code message, got: %s", ans.text)
	}

	// 3. Deep-link /start VALIDCODE redeems code, creates push_target, localizes role, attaches menu button
	redeemOK = true
	ans, err = w.dispatch(context.Background(), s, "start", "GOOD2345", "", 3)
	if err != nil {
		t.Fatalf("/start valid code failed: %v", err)
	}
	if pushTargetInserts != 1 {
		t.Fatalf("expected 1 push_targets insert on valid deep-link bind, got %d", pushTargetInserts)
	}
	if !strings.Contains(ans.text, "管理员") {
		t.Fatalf("expected localized role '管理员' in bind reply, got: %s", ans.text)
	}
	if len(ans.buttons) == 0 || ans.buttons[0][0].CallbackData != "mn:home" {
		t.Fatalf("expected open menu button after bind, got: %#v", ans.buttons)
	}
}

func TestBoundStartMenuAndBareCodeNotHijacked(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM telegram_bots"):
			cols, rows := enabledBotSQLRow()
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "whitelist_grants"`):
			return []string{"coalesce"}, [][]driver.Value{{int64(2)}}, 1, nil // admin
		case strings.Contains(query, "FROM monitor_rules"):
			return []string{"id"}, nil, 0, nil
		case strings.Contains(query, `FROM "telegram_ai_scopes"`):
			return []string{"id"}, nil, 0, nil
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	srv, getCalls := newMockTelegramServer(t, false)
	c := newClient(bot{ID: 1, Owner: "owner-1", Label: "OpsBot", Token: "tok-1", Root: srv.URL, Locale: "zh-CN"})
	w := &worker{db: orm, zone: time.UTC}

	// 1. Bound /start renders home hub with 7 quick-action buttons
	err := w.command(context.Background(), c, "opsbot", update{
		ID: 1,
		Message: &message{
			ID:   10,
			Chat: tgChat{ID: 100, Type: "private"},
			From: tgUser{ID: 100, Username: "bob", Language: "zh"},
			Text: "/start",
		},
	})
	if err != nil {
		t.Fatalf("bound /start failed: %v", err)
	}
	calls := getCalls()
	if len(calls) != 1 || calls[0].Method != "sendMessage" {
		t.Fatalf("expected 1 sendMessage call, got %#v", calls)
	}
	if calls[0].Body["parse_mode"] != "HTML" {
		t.Fatalf("expected HTML parse_mode, got %v", calls[0].Body["parse_mode"])
	}
	txt, _ := calls[0].Body["text"].(string)
	if !strings.Contains(txt, "WeiboGroup 控制面板") {
		t.Fatalf("expected menu hub card on bound /start, got: %s", txt)
	}
	markup, _ := calls[0].Body["reply_markup"].(map[string]any)
	kb, _ := markup["inline_keyboard"].([]any)
	btnCount := 0
	for _, row := range kb {
		btnCount += len(row.([]any))
	}
	if btnCount != 7 {
		t.Fatalf("expected 7 quick-action buttons in home hub, got %d", btnCount)
	}

	// 2. Normal message "hello world" from bound user must NOT be hijacked as auth code
	err = w.command(context.Background(), c, "opsbot", update{
		ID: 2,
		Message: &message{
			ID:   11,
			Chat: tgChat{ID: 100, Type: "private"},
			From: tgUser{ID: 100, Username: "bob", Language: "zh"},
			Text: "hello world",
		},
	})
	if err != nil {
		t.Fatalf("bound plain text failed: %v", err)
	}
	if len(getCalls()) != 1 {
		t.Fatalf("bound user plain message 'hello world' should not trigger any bot reply, got %d calls", len(getCalls()))
	}

	// 3. Unknown /command in private chat gives helpful reply pointing to /menu & /help
	err = w.command(context.Background(), c, "opsbot", update{
		ID: 3,
		Message: &message{
			ID:   12,
			Chat: tgChat{ID: 100, Type: "private"},
			From: tgUser{ID: 100, Username: "bob", Language: "zh"},
			Text: "/nonexistent",
		},
	})
	if err != nil {
		t.Fatalf("unknown command failed: %v", err)
	}
	calls = getCalls()
	if len(calls) != 2 || !strings.Contains(calls[1].Body["text"].(string), "/menu") {
		t.Fatalf("expected unknown command hint referencing /menu, got %#v", calls[1].Body)
	}
}

func TestCallbackPermissionDeniedShowsAlertToastAndKeepsCard(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM telegram_bots"):
			cols, rows := enabledBotSQLRow()
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "whitelist_grants"`):
			return []string{"coalesce"}, [][]driver.Value{{int64(1)}}, 1, nil // viewer only!
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	srv, getCalls := newMockTelegramServer(t, false)
	c := newClient(bot{ID: 1, Owner: "owner-1", Token: "tok-1", Root: srv.URL, Locale: "zh-CN"})
	w := &worker{db: orm, zone: time.UTC}

	// Viewer taps Mute on rule #5 -> must call answerCallbackQuery with show_alert:true and NOT editMessageText
	err := w.command(context.Background(), c, "opsbot", update{
		ID: 10,
		Callback: &struct {
			ID, Data string
			From     tgUser
			Message  *message
		}{
			ID:      "cb-1",
			Data:    "sr:5:mute",
			From:    tgUser{ID: 200, Language: "zh"},
			Message: &message{ID: 50, Chat: tgChat{ID: -1001, Type: "supergroup"}},
		},
	})
	if err != nil {
		t.Fatalf("callback failed: %v", err)
	}
	calls := getCalls()
	if len(calls) != 1 || calls[0].Method != "answerCallbackQuery" {
		t.Fatalf("expected only answerCallbackQuery (no editMessageText), got: %#v", calls)
	}
	if calls[0].Body["show_alert"] != true {
		t.Fatalf("expected show_alert=true on permission denial, got: %#v", calls[0].Body)
	}

	// Unknown callback data must STILL call answerCallbackQuery so Telegram spinner stops
	err = w.command(context.Background(), c, "opsbot", update{
		ID: 11,
		Callback: &struct {
			ID, Data string
			From     tgUser
			Message  *message
		}{
			ID:      "cb-unknown",
			Data:    "bogus:data",
			From:    tgUser{ID: 200, Language: "zh"},
			Message: &message{ID: 50, Chat: tgChat{ID: -1001, Type: "supergroup"}},
		},
	})
	if err != nil {
		t.Fatalf("unknown callback failed: %v", err)
	}
	calls = getCalls()
	if len(calls) != 2 || calls[1].Method != "answerCallbackQuery" || calls[1].Body["callback_query_id"] != "cb-unknown" {
		t.Fatalf("expected answerCallbackQuery on unknown callback, got: %#v", calls)
	}
}

func TestGroupBindDeleteFailureAppendsWarning(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM telegram_bots"):
			cols, rows := enabledBotSQLRow()
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "whitelist_grants"`):
			return []string{"coalesce"}, [][]driver.Value{{int64(0)}}, 1, nil
		case strings.Contains(query, `UPDATE "auth_codes"`):
			return []string{"id", "level"}, [][]driver.Value{{int64(5), "owner"}}, 1, nil
		case strings.Contains(query, `INSERT INTO "push_targets"`):
			return []string{"id"}, [][]driver.Value{{int64(10)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "whitelist_grants"`):
			return []string{"id"}, [][]driver.Value{{int64(20)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(30)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	srv, getCalls := newMockTelegramServer(t, true) // deleteMessage fails!
	c := newClient(bot{ID: 1, Owner: "owner-1", Token: "tok-1", Root: srv.URL, Locale: "zh-CN"})
	w := &worker{db: orm, zone: time.UTC}

	err := w.command(context.Background(), c, "opsbot", update{
		ID: 1,
		Message: &message{
			ID:   99,
			Chat: tgChat{ID: -100999, Type: "supergroup", Title: "Ops Group"},
			From: tgUser{ID: 777, Username: "adminuser", Language: "zh"},
			Text: "/bind GOOD2345",
		},
	})
	if err != nil {
		t.Fatalf("group bind failed: %v", err)
	}
	calls := getCalls()
	if len(calls) != 2 || calls[0].Method != "deleteMessage" || calls[1].Method != "sendMessage" {
		t.Fatalf("expected deleteMessage then sendMessage, got: %#v", calls)
	}
	txt, _ := calls[1].Body["text"].(string)
	if !strings.Contains(txt, "未能自动删除包含授权码的消息") {
		t.Fatalf("expected deleteMessage failure warning appended, got:\n%s", txt)
	}
}

func TestReplyToGrantRevokeAndGrantsList(t *testing.T) {
	var grantedUserID, grantedLevel, revokedUserID string
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `INSERT INTO "whitelist_grants"`):
			for _, a := range args {
				if s, ok := a.(string); ok {
					if s == "987654" {
						grantedUserID = s
					}
					if s == "admin" {
						grantedLevel = s
					}
				}
			}
			return []string{"id"}, [][]driver.Value{{int64(42)}}, 1, nil
		case strings.Contains(query, `UPDATE "whitelist_grants"`):
			for _, a := range args {
				if s, ok := a.(string); ok && s == "987654" {
					revokedUserID = s
				}
			}
			return nil, nil, 1, nil
		case strings.Contains(query, `SELECT * FROM "whitelist_grants"`):
			return []string{"id", "user_id", "user_name", "level", "enabled"}, [][]driver.Value{
				{int64(1), "111", "boss", "owner", int64(1)},
				{int64(2), "", "", "viewer", int64(1)},
			}, 2, nil
		}
		return nil, nil, 0, nil
	})

	s := scope{
		bot:        bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:       tgChat{ID: -1005, Type: "supergroup", Title: "Team"},
		actor:      tgUser{ID: 111, Username: "boss", Language: "zh"},
		replyActor: &tgUser{ID: 987654, Username: "member1"},
		chatID:     "-1005",
		userID:     "111",
		rank:       3,
	}

	ans, err := s.accessCommand(context.Background(), orm, "grant", "admin")
	if err != nil || grantedUserID != "987654" || grantedLevel != "admin" {
		t.Fatalf("reply-to /grant failed: err=%v user=%q level=%q ans=%q", err, grantedUserID, grantedLevel, ans.text)
	}
	ans, err = s.accessCommand(context.Background(), orm, "revoke", "")
	if err != nil || revokedUserID != "987654" {
		t.Fatalf("reply-to /revoke failed: err=%v user=%q ans=%q", err, revokedUserID, ans.text)
	}
	ans, err = s.accessCommand(context.Background(), orm, "grants", "")
	if err != nil || !strings.Contains(ans.text, "<code>111</code>") || !strings.Contains(ans.text, "全群查看者") {
		t.Fatalf("/grants output unexpected: err=%v text=%s", err, ans.text)
	}
}

func TestPollerHeartbeatCountersAndDeleteWebhook(t *testing.T) {
	var sawDeleteWebhook atomic.Bool
	var dropPending any
	gotUpdates := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		method := parts[len(parts)-1]
		body := decodeMockTelegramBody(r)
		switch method {
		case "getMe":
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":8888,"username":"@WeiboOpsBot"}}`))
		case "deleteWebhook":
			sawDeleteWebhook.Store(true)
			dropPending = body["drop_pending_updates"]
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		case "setMyCommands":
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		case "getUpdates":
			select {
			case gotUpdates <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":401,"description":"Unauthorized secret-bot-tok"}`))
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := &worker{zone: time.UTC}
	p := &poller{
		client:   w.telegramPollClient(bot{ID: 3, Token: "secret-bot-tok", Root: srv.URL, Locale: "zh-CN"}),
		cancel:   cancel,
		done:     make(chan struct{}),
		state:    "starting",
		commands: []registration{{Locale: "default"}},
	}
	go w.poll(ctx, p)

	select {
	case <-gotUpdates:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for poller loop")
	}
	// Allow error handler to record lastError
	time.Sleep(50 * time.Millisecond)
	cancel()
	<-p.done

	if !sawDeleteWebhook.Load() || dropPending == true {
		t.Fatalf("expected deleteWebhook with drop_pending_updates omitted/false, saw=%v dropPending=%#v", sawDeleteWebhook.Load(), dropPending)
	}
	counters := p.heartbeatCounters()
	if counters["botUsername"] != "WeiboOpsBot" || counters["botId"] != int64(8888) {
		t.Fatalf("expected botUsername='WeiboOpsBot' and botId=8888 in heartbeat counters, got: %#v", counters)
	}
	lastErr, _ := counters["lastError"].(string)
	if !strings.Contains(lastErr, "Unauthorized") || strings.Contains(lastErr, "secret-bot-tok") {
		t.Fatalf("expected real redacted error in lastError, got: %q", lastErr)
	}

	// Verify heartbeatCounters copies commands slice safely without sharing backing array.
	cmds, ok := counters["commands"].([]registration)
	if !ok || len(cmds) != 1 {
		t.Fatalf("expected copied registration slice, got %#v", counters["commands"])
	}
	cmds[0].Locale = "mutated"
	if p.commands[0].Locale == "mutated" {
		t.Fatalf("heartbeatCounters leaked backing slice to p.commands")
	}
}

func TestTelegramClientCallReusesKeepAliveConnection(t *testing.T) {
	var newConns atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Trailing newline after JSON previously defeated json.NewDecoder keep-alive reuse.
		_, _ = w.Write([]byte(`{"ok":true,"result":{"id":1}}` + "\n"))
	}))
	srv.Config.ConnState = func(_ net.Conn, st http.ConnState) {
		if st == http.StateNew {
			newConns.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()

	c := newClient(bot{ID: 9, Token: "tok", Root: srv.URL})
	defer c.http.CloseIdleConnections()
	for i := 0; i < 4; i++ {
		if _, err := c.getMe(context.Background()); err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
	}
	if n := newConns.Load(); n != 1 {
		t.Fatalf("expected HTTP keep-alive connection reuse (1 conn), got %d new connections", n)
	}
}

func TestPollerSkipsUndecodableUpdateWithoutRestart(t *testing.T) {
	var getMeCalls atomic.Int32
	var getUpdatesCalls atomic.Int32
	var secondOffset atomic.Value
	secondPollSeen := make(chan struct{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		method := parts[len(parts)-1]
		body := decodeMockTelegramBody(r)
		switch method {
		case "getMe":
			getMeCalls.Add(1)
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":999,"username":"SkipBot"}}`))
		case "deleteWebhook", "setMyCommands":
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		case "getUpdates":
			n := getUpdatesCalls.Add(1)
			if n == 1 {
				// Update 10 has a malformed message_id type, triggering go-telegram/bot's skipped decode error.
				_, _ = w.Write([]byte(`{"ok":true,"result":[{"update_id":10,"message":{"message_id":"bad-type"}}]}`))
				return
			}
			if n == 2 {
				secondOffset.Store(fmt.Sprint(body["offset"]))
				select {
				case secondPollSeen <- struct{}{}:
				default:
				}
			}
			// Block until request context cancels on shutdown.
			<-r.Context().Done()
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := &worker{zone: time.UTC}
	p := &poller{
		client:   w.telegramPollClient(bot{ID: 4, Token: "tok-skip", Root: srv.URL, Locale: "zh-CN"}),
		cancel:   cancel,
		done:     make(chan struct{}),
		state:    "starting",
		commands: []registration{{Locale: "default"}},
	}
	go w.poll(ctx, p)

	select {
	case <-secondPollSeen:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second getUpdates poll after skipped decode error")
	}

	counters := p.heartbeatCounters()
	cancel()
	<-p.done

	if got := getMeCalls.Load(); got != 1 {
		t.Fatalf("expected poller not to restart on skipped decode error (getMeCalls=%d, want 1)", got)
	}
	if off, _ := secondOffset.Load().(string); off != "11" {
		t.Fatalf("expected second getUpdates offset=11 after skipping update 10, got %q", off)
	}
	if counters["state"] != "active" || counters["consecutiveFailures"] != 0 {
		t.Fatalf("expected poller to remain active with 0 failures, got: %#v", counters)
	}
}
