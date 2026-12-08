package main

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc"

	ai "weibogroup/rpc"
)

type mockGRPCConn struct {
	invoke func(ctx context.Context, method string, args, reply any, opts ...grpc.CallOption) error
}

func (m mockGRPCConn) Invoke(ctx context.Context, method string, args, reply any, opts ...grpc.CallOption) error {
	return m.invoke(ctx, method, args, reply, opts...)
}

func (m mockGRPCConn) NewStream(context.Context, *grpc.StreamDesc, string, ...grpc.CallOption) (grpc.ClientStream, error) {
	return nil, errors.New("not implemented")
}

func TestParseDailyArg(t *testing.T) {
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	cases := []struct {
		arg      string
		wantDate string
		wantProf string
		wantOK   bool
	}{
		{"", "2026-12-06", "", true},
		{"today", "2026-12-07", "", true},
		{"TODAY Focus", "2026-12-07", "Focus", true},
		{"Yesterday", "2026-12-06", "", true},
		{"yesterday 2", "2026-12-06", "2", true},
		{"2026-12-01", "2026-12-01", "", true},
		{"2026-12-01 My Profile", "2026-12-01", "My Profile", true},
		{"2026-99-99", "", "", false},
		{"Focus", "2026-12-06", "Focus", true},
	}
	for _, tc := range cases {
		d, p, ok := parseDailyArg(tc.arg, now)
		if ok != tc.wantOK || d != tc.wantDate || p != tc.wantProf {
			t.Errorf("parseDailyArg(%q) = (%q, %q, %v), want (%q, %q, %v)", tc.arg, d, p, ok, tc.wantDate, tc.wantProf, tc.wantOK)
		}
	}
}

func TestGroupsAndPromptsInlineButtons(t *testing.T) {
	s := scope{bot: bot{Locale: "zh-CN"}, actor: tgUser{Language: "zh"}}
	groups := make([]groupChoice, 10)
	for i := range groups {
		groups[i] = groupChoice{Account: "acc", ID: fmt.Sprintf("g%d", i+1), Name: fmt.Sprintf("群%d", i+1)}
	}
	gAns := s.groupsAnswer(groups, "acc", "g2", 1)
	if !strings.Contains(gAns.text, "2. 群2") || !strings.Contains(gAns.text, "✓") {
		t.Fatalf("expected selected checkmark on group 2, got:\n%s", gAns.text)
	}
	// 4 rows of 2 buttons + 1 pagination row (ugp:2) + 1 back to menu row (mn:home) = 6 rows
	if len(gAns.buttons) != 6 || gAns.buttons[0][1]["callback_data"] != "ug:2" || gAns.buttons[4][0]["callback_data"] != "ugp:2" || gAns.buttons[5][0]["callback_data"] != "mn:home" {
		t.Fatalf("unexpected /groups buttons: %#v", gAns.buttons)
	}

	profiles := []profile{{id: "p1", name: "重点"}, {id: "p2", name: "简报"}}
	pAns := s.promptsAnswer(profiles, "p1", 1)
	if !strings.Contains(pAns.text, "1. 重点 ✓") {
		t.Fatalf("expected checkmark on prompt 1, got:\n%s", pAns.text)
	}
	// 1 row of 2 buttons (up:1, up:2) + 1 bottom row (up:off, mn:home)
	if len(pAns.buttons) != 2 || pAns.buttons[0][0]["callback_data"] != "up:1" || pAns.buttons[1][0]["callback_data"] != "up:off" || pAns.buttons[1][1]["callback_data"] != "mn:home" {
		t.Fatalf("unexpected /prompts buttons: %#v", pAns.buttons)
	}
}

func TestUseGroupPreservesPromptAndUsePromptNoGroup(t *testing.T) {
	var savedProfileArg any
	hasGroup := true
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `FROM "telegram_ai_scopes"`):
			if hasGroup {
				return []string{"id", "account_id", "group_id", "prompt_profile_id"}, [][]driver.Value{{int64(1), "acc1", "g1", "prof-keep"}}, 1, nil
			}
			return []string{"id"}, nil, 0, nil
		case strings.Contains(query, "FROM groups AS g"):
			return []string{"account_id", "group_id", "name"}, [][]driver.Value{
				{"acc1", "g1", "群一"},
				{"acc1", "g2", "群二"},
			}, 2, nil
		case strings.Contains(query, `FROM "accounts"`):
			return []string{"count"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "telegram_ai_scopes"`):
			// Capture prompt_profile_id from ON CONFLICT DO UPDATE args
			for _, a := range args {
				if s, ok := a.(string); ok && s == "prof-keep" {
					savedProfileArg = s
				}
			}
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `FROM "ai_prompt_profiles"`):
			return []string{"id", "name", "prompt_overlay", "version", "is_default"}, [][]driver.Value{{"prof-1", "Focus", "overlay", int64(1), int64(0)}}, 1, nil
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
		rank:   2,
	}

	// 1. /usegroup 2 MUST preserve existing prompt_profile_id ("prof-keep")
	ans, err := w.aiCommand(context.Background(), orm, s, "usegroup", "2", "", 1)
	if err != nil {
		t.Fatalf("/usegroup failed: %v", err)
	}
	if savedProfileArg != "prof-keep" {
		t.Fatalf("expected /usegroup to preserve prompt_profile_id='prof-keep', got %#v", savedProfileArg)
	}
	if !strings.Contains(ans.text, "群二") {
		t.Fatalf("unexpected /usegroup reply: %s", ans.text)
	}

	// 2. /useprompt 1 when no group is selected MUST return telegram.ai.noGroup (not promptNotFound!)
	hasGroup = false
	ans, err = w.aiCommand(context.Background(), orm, s, "useprompt", "1", "", 2)
	if err != nil {
		t.Fatalf("/useprompt failed: %v", err)
	}
	if !strings.Contains(ans.text, "/usegroup") {
		t.Fatalf("expected noGroup prompt when no group selected, got: %s", ans.text)
	}
}

func TestAskAndDailyTypingAndLocalizedUnavailableError(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `FROM "telegram_ai_scopes"`):
			return []string{"id", "account_id", "group_id", "prompt_profile_id"}, [][]driver.Value{{int64(1), "acc1", "g1", nil}}, 1, nil
		case strings.Contains(query, `FROM "ai_prompt_profiles"`):
			return []string{"id", "name", "prompt_overlay", "version", "is_default"}, nil, 0, nil
		case strings.Contains(query, `FROM "ai_analysis_jobs"`):
			return []string{"count"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "ai_job_publications"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})

	typingCalled := 0
	var capturedKind, capturedFrom, capturedTo string
	rpcErr := errors.New("connection refused")
	w := &worker{
		db:   orm,
		zone: time.UTC,
		analysis: mockGRPCConn{
			invoke: func(_ context.Context, _ string, args, reply any, _ ...grpc.CallOption) error {
				if req, ok := args.(*ai.SubmitRequest); ok {
					capturedKind = req.Kind
					capturedFrom = req.From
					capturedTo = req.To
				}
				if rpcErr != nil {
					return rpcErr
				}
				if rep, ok := reply.(*ai.SubmitReply); ok {
					rep.JobId = "job-uuid-123"
				}
				return nil
			},
		},
	}
	s := scope{
		bot:          bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:         tgChat{ID: 100, Type: "private"},
		actor:        tgUser{ID: 100, Language: "zh"},
		chatID:       "100",
		userID:       "100",
		rank:         1,
		notifyTyping: func() { typingCalled++ },
	}

	// 1. RPC failure returns localized Chinese error (NOT hardcoded English "Analysis service unavailable")
	ans, err := w.aiCommand(context.Background(), orm, s, "ask", "今天发生了什么", "", 55)
	if err != nil {
		t.Fatalf("/ask failed: %v", err)
	}
	if typingCalled != 1 {
		t.Fatalf("expected typing indicator to be sent before RPC, count=%d", typingCalled)
	}
	if !strings.Contains(ans.text, "AI 分析服务暂不可用") {
		t.Fatalf("expected localized Chinese unavailable error, got: %s", ans.text)
	}

	// 2. /daily today succeeds, sends today's date, includes <code> job ID
	rpcErr = nil
	ans, err = w.aiCommand(context.Background(), orm, s, "daily", "today", "", 56)
	if err != nil {
		t.Fatalf("/daily today failed: %v", err)
	}
	today := time.Now().UTC().Format(time.DateOnly)
	if capturedKind != "summary" || capturedFrom != today || capturedTo != today {
		t.Fatalf("unexpected /daily today request: kind=%q from=%q to=%q", capturedKind, capturedFrom, capturedTo)
	}
	if typingCalled != 2 {
		t.Fatalf("expected typing indicator on /daily, count=%d", typingCalled)
	}
	if !strings.Contains(ans.text, "<code>job-uuid-123</code>") || !strings.Contains(ans.text, today) {
		t.Fatalf("expected date and <code> job ID in queued reply, got:\n%s", ans.text)
	}
}

func TestDispatchAskDoesNotHoldTransactionAcrossRPC(t *testing.T) {
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM telegram_bots"):
			cols, rows := enabledBotSQLRow()
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "whitelist_grants"`):
			return []string{"coalesce"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `FROM "telegram_ai_scopes"`):
			return []string{"id", "account_id", "group_id", "prompt_profile_id"}, [][]driver.Value{{int64(1), "acc1", "g1", nil}}, 1, nil
		case strings.Contains(query, `FROM "ai_analysis_jobs"`):
			return []string{"count"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "ai_job_publications"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "activity_logs"`):
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
		}
		return nil, nil, 0, nil
	})
	dsn := fmt.Sprintf("mock-%d", mockDSNSeq.Load())
	txDuringTyping := -1
	txDuringRPC := -1
	w := &worker{
		db:   orm,
		zone: time.UTC,
		analysis: mockGRPCConn{
			invoke: func(_ context.Context, _ string, _, reply any, _ ...grpc.CallOption) error {
				txDuringRPC = mockActiveTxCount(dsn)
				if rep, ok := reply.(*ai.SubmitReply); ok {
					rep.JobId = "job-no-tx"
				}
				return nil
			},
		},
	}
	s := scope{
		bot:          bot{ID: 1, Owner: "owner-1", Token: "tok-1", Locale: "zh-CN"},
		chat:         tgChat{ID: 100, Type: "private"},
		actor:        tgUser{ID: 100, Language: "zh"},
		chatID:       "100",
		userID:       "100",
		notifyTyping: func() { txDuringTyping = mockActiveTxCount(dsn) },
	}
	ans, err := w.dispatch(context.Background(), s, "ask", "总结一下", "", 77)
	if err != nil {
		t.Fatalf("dispatch /ask failed: %v", err)
	}
	if txDuringTyping != 0 || txDuringRPC != 0 {
		t.Fatalf("expected 0 open DB transactions during typing/RPC, got typing=%d rpc=%d", txDuringTyping, txDuringRPC)
	}
	if !strings.Contains(ans.text, "<code>job-no-tx</code>") {
		t.Fatalf("unexpected /ask reply: %s", ans.text)
	}
}

func TestUseGroupNumericGroupIDAndNumericProfileName(t *testing.T) {
	var selectedGroup string
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `FROM "telegram_ai_scopes"`):
			return []string{"id"}, nil, 0, nil
		case strings.Contains(query, "FROM groups AS g"):
			return []string{"account_id", "group_id", "name"}, [][]driver.Value{
				{"acc1", "4567890123456", "核心群"},
			}, 1, nil
		case strings.Contains(query, `FROM "accounts"`):
			return []string{"count"}, [][]driver.Value{{int64(1)}}, 1, nil
		case strings.Contains(query, `INSERT INTO "telegram_ai_scopes"`):
			for _, a := range args {
				if s, ok := a.(string); ok && s == "4567890123456" {
					selectedGroup = s
				}
			}
			return []string{"id"}, [][]driver.Value{{int64(1)}}, 1, nil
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
		rank:   2,
	}

	ans, err := w.aiCommand(context.Background(), orm, s, "usegroup", "4567890123456", "", 1)
	if err != nil {
		t.Fatalf("/usegroup by numeric ID failed: %v", err)
	}
	if selectedGroup != "4567890123456" || !strings.Contains(ans.text, "核心群") {
		t.Fatalf("expected numeric group ID to select 核心群, got group=%q text=%q", selectedGroup, ans.text)
	}

	profiles := []profile{{id: "p1", name: "2026"}}
	p, idx := findAIProfile(profiles, "2026")
	if p == nil || idx != 0 || p.id != "p1" {
		t.Fatalf("expected numeric profile name '2026' to match, got p=%+v idx=%d", p, idx)
	}
}
