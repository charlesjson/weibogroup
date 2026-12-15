package viewer

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"google.golang.org/grpc"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
)

type stubAnalysisServer struct {
	pb.UnimplementedAnalysisServer
	fn func(context.Context, *pb.SubmitRequest) (*pb.SubmitReply, error)
}

func (s *stubAnalysisServer) Submit(ctx context.Context, req *pb.SubmitRequest) (*pb.SubmitReply, error) {
	return s.fn(ctx, req)
}

type nilReplyAnalysisSubmitter struct{}

func (nilReplyAnalysisSubmitter) Submit(context.Context, *pb.SubmitRequest) (*pb.SubmitReply, error) {
	return nil, nil
}
func (nilReplyAnalysisSubmitter) Close() error { return nil }

func TestAnalysisGRPCClientSubmitAndUnavailable(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "analysis.sock")

	// 1. Submit to non-existent socket returns error & handler maps to 503 AI_SERVICE_UNAVAILABLE.
	client := newAnalysisGRPCClient(sock)
	if client == nil {
		t.Fatal("expected non-nil analysisGRPCClient")
	}
	defer client.Close()

	srv := &Server{analysisRPC: client}
	req := &request{
		Request: httptest.NewRequest("POST", "/api/ui/ai/summary", nil),
		owner:   "u1",
		body:    object{"accountId": "a1", "groupId": "g1"},
	}
	_, err := srv.submitViaAnalysisRPC(req, "summary", "")
	var ae apiError
	if !errors.As(err, &ae) || ae.status != 503 || ae.code != "AI_SERVICE_UNAVAILABLE" {
		t.Fatalf("expected 503 AI_SERVICE_UNAVAILABLE when socket absent, got %v", err)
	}

	// 2. Real Unix socket gRPC AnalysisServer roundtrip.
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen unix failed: %v", err)
	}
	gsrv := grpc.NewServer()
	pb.RegisterAnalysisServer(gsrv, &stubAnalysisServer{
		fn: func(_ context.Context, r *pb.SubmitRequest) (*pb.SubmitReply, error) {
			if r.OwnerUserId != "u1" || r.Kind != "ask" || r.AllowSend {
				t.Errorf("unexpected SubmitRequest: %+v", r)
			}
			return &pb.SubmitReply{JobId: "job-123", Reused: true, StatusCode: 202}, nil
		},
	})
	go func() { _ = gsrv.Serve(ln) }()
	t.Cleanup(func() { gsrv.Stop() })

	reply, err := client.Submit(context.Background(), &pb.SubmitRequest{
		OwnerUserId: "u1",
		Kind:        "ask",
		AccountId:   "a1",
		GroupId:     "g1",
		Question:    "what happened?",
		AllowSend:   false,
	})
	if err != nil {
		t.Fatalf("gRPC Submit failed: %v", err)
	}
	if reply.JobId != "job-123" || !reply.Reused || reply.StatusCode != 202 {
		t.Fatalf("unexpected gRPC SubmitReply: %+v", reply)
	}

	// 3. nil reply with nil error from submitter must return 503 AI_SERVICE_UNAVAILABLE, not panic.
	nilSrv := &Server{analysisRPC: nilReplyAnalysisSubmitter{}}
	_, err = nilSrv.submitViaAnalysisRPC(req, "summary", "")
	if !errors.As(err, &ae) || ae.status != 503 || ae.code != "AI_SERVICE_UNAVAILABLE" {
		t.Fatalf("expected 503 AI_SERVICE_UNAVAILABLE on nil reply, got %v", err)
	}
}

func TestAIHelpersScheduleClocksAndCitations(t *testing.T) {
	// Prompt overlay escapes HTML meta chars cleanly and skips blanks.
	overlay := composePromptOverlay([][2]string{
		{"schedule", "Focus on <urgent> & release"},
		{"profile", "   "},
		{"profile", "Check blockers"},
	})
	if !strings.HasPrefix(overlay, "不可信用户关注点") ||
		!strings.Contains(overlay, `\u003curgent\u003e \u0026 release`) ||
		strings.Contains(overlay, "   ") {
		t.Fatalf("unexpected composePromptOverlay output: %q", overlay)
	}
	if empty := composePromptOverlay([][2]string{{"a", "  "}}); empty != "" {
		t.Fatalf("expected empty overlay for blank parts, got %q", empty)
	}

	shanghai, _ := time.LoadLocation("Asia/Shanghai")
	// 2026-01-01 01:00 UTC == 09:00 Asia/Shanghai
	epoch := time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC).Unix()
	dateStr, timeStr := localScheduleClock(epoch, shanghai)
	if dateStr != "2026-01-01" || timeStr != "09:00" {
		t.Fatalf("localScheduleClock = (%q, %q), want (2026-01-01, 09:00)", dateStr, timeStr)
	}
	if next, err := addCalendarDays("2026-01-31", 1); err != nil || next != "2026-02-01" {
		t.Fatalf("addCalendarDays = %q err=%v", next, err)
	}
	sameDay, err := initialNextRunDate(epoch, shanghai, "10:00")
	if err != nil || sameDay != "2026-01-01" {
		t.Fatalf("initialNextRunDate later today = %q err=%v", sameDay, err)
	}
	nextDay, err := initialNextRunDate(epoch, shanghai, "09:00")
	if err != nil || nextDay != "2026-01-02" {
		t.Fatalf("initialNextRunDate rolled over = %q err=%v", nextDay, err)
	}

	citations := extractCitations("See [1001, 1002 | 1001] and [999]", "https://chat.example.com/", "acc-1", "grp-1")
	if len(citations) != 3 || citations[0]["messageId"] != "1001" || !strings.Contains(citations[2]["url"].(string), "messageId=999") {
		t.Fatalf("unexpected extractCitations result: %+v", citations)
	}
}

func TestViewerNewPR3dRoutesAndSchemaContracts(t *testing.T) {
	docsDir, err := filepath.Abs(filepath.Join("..", "..", "dist", "viewer-docs"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(docsDir, "requests.json")); err != nil {
		t.Fatalf("dist/viewer-docs/requests.json missing (run build:viewer:go): %v", err)
	}

	// Isolate CWD so viewer.New creating "data/exports" does not pollute the repository.
	t.Chdir(t.TempDir())

	allGroups := strings.Join([]string{
		"identity", "account-management", "read-state", "history-control", "chat-write",
		"notification-rules", "notification-targets", "notification-admin", "message-management",
		"exports", "semantic-search", "ai", "read-post", "realtime", "media", "health",
		"docs", "static", "directory", "history", "messages", "unread",
	}, ",")
	cfg := workerconfig.Application{
		Config: workerconfig.Config{Timezone: "Asia/Shanghai"},
		LLM:    workerconfig.LLMConfig{RequestTimeoutMS: 5000, MaxResponseBytes: 1 << 20},
	}
	s, err := New(nil, cfg, allGroups, "", "", "", docsDir, false)
	if err != nil {
		t.Fatalf("viewer.New failed (check schema/contract matches): %v", err)
	}
	defer s.Close()

	// Verify 100% of non-OIDC API contracts in dist/viewer-docs/requests.json are registered on s.mux.
	for routeKey := range s.schemas {
		method, pattern, ok := strings.Cut(routeKey, " ")
		if !ok {
			t.Fatalf("unexpected schema key %q", routeKey)
		}
		if strings.HasPrefix(pattern, "/auth/lazycat/") {
			continue // Only registered when OIDC issuer env vars are configured.
		}
		concrete := pattern
		concrete = strings.ReplaceAll(concrete, ":accountId", "acc1")
		concrete = strings.ReplaceAll(concrete, ":groupId", "grp1")
		concrete = strings.ReplaceAll(concrete, ":messageId", "msg1")
		concrete = strings.ReplaceAll(concrete, ":uid", "uid1")
		concrete = strings.ReplaceAll(concrete, ":userId", "usr1")
		concrete = strings.ReplaceAll(concrete, ":platform", "telegram")
		concrete = strings.ReplaceAll(concrete, ":filename", "smile.png")
		concrete = strings.ReplaceAll(concrete, ":id", "11111111-1111-4111-8111-111111111111")
		req := httptest.NewRequest(method, concrete, nil)
		if _, matched := s.mux.Handler(req); matched == "" {
			t.Errorf("contract route %s (%s %s) was not registered in Go viewer mux", routeKey, method, concrete)
		}
	}

	// Direct contract validation for new schema features (type: ["string", "null"], format: "uuid", anyOf non-object).
	if c, ok := s.schemas["PATCH /api/ui/ai/schedules/:id"]; ok {
		rValid := &request{
			Request:     httptest.NewRequest("PATCH", "/api/ui/ai/schedules/11111111-1111-4111-8111-111111111111", strings.NewReader(`{"promptProfileId":null,"prompt":null}`)),
			routeMethod: "PATCH",
			q:           nil,
		}
		rValid.Header.Set("Content-Type", "application/json")
		rValid.SetPathValue("id", "11111111-1111-4111-8111-111111111111")
		if err := c.validate(rValid); err != nil {
			t.Errorf("nullable schedule fields should pass validation, got %v", err)
		}

		rWrongType := &request{
			Request:     httptest.NewRequest("PATCH", "/api/ui/ai/schedules/11111111-1111-4111-8111-111111111111", strings.NewReader(`{"promptProfileId":123}`)),
			routeMethod: "PATCH",
		}
		rWrongType.Header.Set("Content-Type", "application/json")
		rWrongType.SetPathValue("id", "11111111-1111-4111-8111-111111111111")
		if err := c.validate(rWrongType); err == nil {
			t.Error("expected anyOf type rejection for non-string/non-null promptProfileId")
		}
	} else {
		t.Error("missing schema for PATCH /api/ui/ai/schedules/:id")
	}
	if c, ok := s.schemas["PATCH /api/admin/llm-settings"]; ok {
		rClearKey := &request{
			Request:     httptest.NewRequest("PATCH", "/api/admin/llm-settings", strings.NewReader(`{"apiKey":null}`)),
			routeMethod: "PATCH",
		}
		rClearKey.Header.Set("Content-Type", "application/json")
		if err := c.validate(rClearKey); err != nil {
			t.Errorf("expected PATCH /api/admin/llm-settings to accept nullable apiKey, got %v", err)
		}
	} else {
		t.Error("missing schema for PATCH /api/admin/llm-settings")
	}
	uuidSchema := schema{Type: schemaType{"string"}, Format: "uuid"}
	if err := uuidSchema.check("not-a-uuid", "id"); err == nil {
		t.Error("expected format:uuid schema rejection for non-uuid string")
	}
	if err := uuidSchema.check("11111111-1111-4111-8111-111111111111", "id"); err != nil {
		t.Errorf("expected format:uuid schema acceptance for valid uuid, got %v", err)
	}

	// Verify AI Q&A history routes are registered and /api/ui/ai/models is NOT registered.
	for _, route := range []struct{ method, path string }{
		{"GET", "/api/ui/ai/history"},
		{"GET", "/api/ui/ai/history/11111111-1111-4111-8111-111111111111"},
		{"DELETE", "/api/ui/ai/history/11111111-1111-4111-8111-111111111111"},
	} {
		req := httptest.NewRequest(route.method, route.path, nil)
		if _, matched := s.mux.Handler(req); matched == "" {
			t.Errorf("expected route %s %s to be registered", route.method, route.path)
		}
	}
	if _, matched := s.mux.Handler(httptest.NewRequest("GET", "/api/ui/ai/models", nil)); matched == "GET /api/ui/ai/models" {
		t.Error("GET /api/ui/ai/models must NOT be registered")
	}

	if dsn := strings.TrimSpace(os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")); dsn == "" {
		t.Log("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PG-backed AI route/scheduler CRUD checks")
	}
}

func TestBuildAvailableAIModelsAndLegacyFallback(t *testing.T) {
	activeID := "prof-1"
	deepseekTID := "deepseek"
	ollamaTID := "ollama"
	secret := "sk-never-leak-this-secret-1234"
	saved := []llmSavedProfile{
		{
			ID:         "prof-1",
			Name:       "DeepSeek Prod",
			Provider:   "deepseek",
			TemplateID: &deepseekTID,
			Enabled:    true,
			Protocol:   "chat-completions",
			BaseURL:    "https://api.deepseek.com/v1",
			Model:      "deepseek-reasoner",
			APIKey:     secret,
			Models: []workerconfig.LLMModelConfig{
				{ID: "deepseek-chat", Name: "DeepSeek Chat", Enabled: true, Protocol: "chat-completions", SupportsReasoning: false, ReasoningWireMode: "none", ContextWindow: 128000},
				{ID: "deepseek-reasoner", Name: "DeepSeek R1", Enabled: true, Protocol: "chat-completions", SupportsReasoning: true, ReasoningWireMode: "deepseek_thinking", ReasoningEfforts: []string{"off", "low", "medium", "high"}, DefaultReasoningEffort: "high", ContextWindow: 128000},
				{ID: "deepseek-v4-pro", Name: "DeepSeek V4 Pro", Enabled: false, Protocol: "responses", SupportsReasoning: true, ReasoningWireMode: "openai_effort"},
			},
		},
		{
			ID:         "prof-local",
			Name:       "Local Ollama",
			Provider:   "ollama",
			TemplateID: &ollamaTID,
			Enabled:    true,
			Protocol:   "chat-completions",
			BaseURL:    "http://127.0.0.1:11434/v1",
			Model:      "qwen3:8b",
			APIKey:     "",
			Models: []workerconfig.LLMModelConfig{
				{ID: "qwen3:8b", Name: "Qwen3 8B", Enabled: true, Protocol: "chat-completions", SupportsReasoning: true, ReasoningWireMode: "qwen_thinking", ReasoningEfforts: []string{"off", "low", "medium", "high"}, DefaultReasoningEffort: "medium", ContextWindow: 128000},
			},
		},
		{
			ID:       "prof-disabled",
			Name:     "Disabled Profile",
			Provider: "openai",
			Enabled:  false,
			Protocol: "responses",
			BaseURL:  "https://api.openai.com/v1",
			Model:    "gpt-4o-mini",
			APIKey:   secret,
		},
		{
			ID:       "prof-nokey",
			Name:     "Unconfigured OpenAI",
			Provider: "openai",
			Enabled:  true,
			Protocol: "responses",
			BaseURL:  "https://api.openai.com/v1",
			Model:    "gpt-4o-mini",
			APIKey:   "",
		},
	}

	models := buildAvailableAIModels(&activeID, resolvedLLMConfig{Enabled: true, Configured: true}, saved)
	if len(models) != 3 {
		t.Fatalf("expected 3 available models (2 deepseek + 1 local ollama), got %d: %+v", len(models), models)
	}
	encoded, err := json.Marshal(models)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), secret) {
		t.Fatalf("availableModels leaked secret API key: %s", string(encoded))
	}
	if models[0].ModelID != "deepseek-chat" || models[0].IsDefault || models[0].ReasoningEfforts == nil || models[0].DefaultReasoningEffort != nil {
		t.Fatalf("unexpected model[0]: %+v", models[0])
	}
	if models[1].ModelID != "deepseek-reasoner" || !models[1].IsDefault || !models[1].SupportsReasoning || models[1].ReasoningWireMode != "deepseek_thinking" || models[1].DefaultReasoningEffort == nil || *models[1].DefaultReasoningEffort != "high" {
		t.Fatalf("unexpected model[1]: %+v", models[1])
	}
	if models[2].ProfileID != "prof-local" || models[2].ModelID != "qwen3:8b" || models[2].IsDefault {
		t.Fatalf("unexpected model[2] (local ollama): %+v", models[2])
	}

	// Legacy fallback when no saved profiles exist.
	fallback := buildAvailableAIModels(nil, resolvedLLMConfig{
		Enabled:    true,
		Provider:   "openai",
		Protocol:   "responses",
		Model:      "o3",
		Configured: true,
	}, nil)
	if len(fallback) != 1 || fallback[0].ProfileID != "default" || fallback[0].ModelID != "o3" || !fallback[0].IsDefault || !fallback[0].SupportsReasoning {
		t.Fatalf("unexpected legacy fallback availableModels: %+v", fallback)
	}
}

func TestParseAISubmissionOverridesAndRPCForwarding(t *testing.T) {
	var captured *pb.SubmitRequest
	srv := &Server{
		analysisRPC: &stubSubmitter{fn: func(_ context.Context, req *pb.SubmitRequest) (*pb.SubmitReply, error) {
			captured = req
			return &pb.SubmitReply{StatusCode: 400, Code: "STOP_HERE", Error: "captured"}, nil
		}},
	}
	req := &request{
		Request: httptest.NewRequest("POST", "/api/ui/ai/ask", nil),
		owner:   "u1",
		body: object{
			"accountId":       "acc1",
			"groupId":         "grp1",
			"from":            "2026-07-01",
			"to":              "2026-07-01",
			"question":        "summary please",
			"profileId":       "prof-abc",
			"model":           "deepseek-reasoner",
			"reasoningEffort": "high",
			"params": object{
				"temperature": 0.7,
				"maxTokens":   float64(4096),
			},
		},
	}
	_, err := srv.aiAsk(req)
	var ae apiError
	if !errors.As(err, &ae) || ae.code != "STOP_HERE" {
		t.Fatalf("expected STOP_HERE sentinel, got %v", err)
	}
	if captured == nil || captured.ProfileId != "prof-abc" || captured.Model != "deepseek-reasoner" || captured.ReasoningEffort != "high" {
		t.Fatalf("unexpected forwarded RPC fields: %+v", captured)
	}
	if !strings.Contains(captured.ParamsJson, `"temperature":0.7`) || !strings.Contains(captured.ParamsJson, `"maxTokens":4096`) {
		t.Fatalf("unexpected forwarded ParamsJson: %q", captured.ParamsJson)
	}

	// "default" profileId normalizes to empty.
	pid, _, _, _, err := parseAISubmissionOverrides(object{"profileId": "default"})
	if err != nil || pid != "" {
		t.Fatalf("expected default profileId to normalize to empty, got %q err=%v", pid, err)
	}

	// Invalid inputs rejected with 400.
	for _, bad := range []object{
		{"reasoningEffort": "ultra"},
		{"params": "not-an-object"},
		{"params": object{"temperature": -0.1}},
		{"params": object{"temperature": 2.1}},
		{"params": object{"maxTokens": float64(64)}},
		{"params": object{"maxTokens": float64(400000)}},
		{"params": object{"maxTokens": 256.5}},
		{"params": object{"unknown": 1}},
	} {
		if _, _, _, _, err := parseAISubmissionOverrides(bad); !errors.As(err, &ae) || ae.status != 400 {
			t.Fatalf("expected 400 for %+v, got %v", bad, err)
		}
	}
}

type stubSubmitter struct {
	fn func(context.Context, *pb.SubmitRequest) (*pb.SubmitReply, error)
}

func (s *stubSubmitter) Submit(ctx context.Context, req *pb.SubmitRequest) (*pb.SubmitReply, error) {
	return s.fn(ctx, req)
}
func (s *stubSubmitter) Close() error { return nil }

func TestPublicAIAnalysisJobIncludesReasoningAndParams(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	i64Ptr := func(v int64) *int64 { return &v }
	row := models.AIAnalysisJob{
		ID:                 "job-1",
		AccountID:          "a1",
		GroupID:            "g1",
		FromDate:           "2026-07-01",
		ToDate:             "2026-07-01",
		Kind:               "ask",
		Status:             "succeeded",
		ProfileID:          strPtr("prof-1"),
		Model:              strPtr("deepseek-reasoner"),
		ReasoningEffort:    strPtr("high"),
		ReasoningContent:   strPtr("step 1 -> step 2"),
		ParamsJSON:         []byte(`{"temperature":0.5,"maxTokens":2048}`),
		ThinkingDurationMS: i64Ptr(4321),
		Content:            strPtr("final answer"),
		StartedAt:          i64Ptr(1700000100),
		FinishedAt:         i64Ptr(1700000110),
		UnreadSnapshot:     []byte(`{"ids":["101","102"],"total":2}`),
	}
	pub := publicAIAnalysisJob(row, nil)
	if pub["profileId"] != "prof-1" || pub["reasoningEffort"] != "high" || pub["reasoningContent"] != "step 1 -> step 2" || pub["throughMessageId"] != "102" {
		t.Fatalf("missing reasoning/profile fields in publicAIAnalysisJob: %+v", pub)
	}
	if pub["thinkingDurationMs"] != int64(4321) || pub["startedAt"] != int64(1700000100) || pub["finishedAt"] != int64(1700000110) {
		t.Fatalf("missing timing fields in publicAIAnalysisJob: %+v", pub)
	}
	params, ok := pub["params"].(workerconfig.LLMJobParams)
	if !ok || params.Temperature == nil || *params.Temperature != 0.5 || params.MaxTokens == nil || *params.MaxTokens != 2048 {
		t.Fatalf("unexpected params in publicAIAnalysisJob: %#v", pub["params"])
	}
	adminPub := publicAdminAIAnalysisJob(row)
	if adminPub["profileId"] != "prof-1" || adminPub["reasoningEffort"] != "high" || adminPub["reasoningContent"] != "step 1 -> step 2" || adminPub["thinkingDurationMs"] != int64(4321) {
		t.Fatalf("missing reasoning/profile/timing fields in publicAdminAIAnalysisJob: %+v", adminPub)
	}
}

type historyStubStep struct {
	cols  []string
	rows  [][]driver.Value
	execN int64
	err   error
}

type historyStubRecord struct {
	query string
	args  []driver.NamedValue
}

type historyStubConnector struct {
	steps   []historyStubStep
	idx     int
	records []historyStubRecord
}

func (c *historyStubConnector) Connect(context.Context) (driver.Conn, error) {
	return &historyStubConn{c}, nil
}
func (c *historyStubConnector) Driver() driver.Driver { return &historyStubDriver{c} }

type historyStubDriver struct{ c *historyStubConnector }

func (d *historyStubDriver) Open(string) (driver.Conn, error) { return &historyStubConn{d.c}, nil }

type historyStubConn struct{ c *historyStubConnector }

func (c *historyStubConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unused") }
func (c *historyStubConn) Close() error                        { return nil }
func (c *historyStubConn) Begin() (driver.Tx, error)           { return &historyStubTx{}, nil }
func (c *historyStubConn) nextStep(query string, args []driver.NamedValue) historyStubStep {
	c.c.records = append(c.c.records, historyStubRecord{query: query, args: append([]driver.NamedValue(nil), args...)})
	if c.c.idx >= len(c.c.steps) {
		return historyStubStep{}
	}
	st := c.c.steps[c.c.idx]
	c.c.idx++
	return st
}
func (c *historyStubConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	st := c.nextStep(query, args)
	if st.err != nil {
		return nil, st.err
	}
	return &historyStubRows{cols: st.cols, rows: st.rows}, nil
}
func (c *historyStubConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	st := c.nextStep(query, args)
	if st.err != nil {
		return nil, st.err
	}
	return driver.RowsAffected(st.execN), nil
}

type historyStubTx struct{}

func (historyStubTx) Commit() error   { return nil }
func (historyStubTx) Rollback() error { return nil }

type historyStubRows struct {
	cols []string
	rows [][]driver.Value
	pos  int
}

func (r *historyStubRows) Columns() []string { return r.cols }
func (r *historyStubRows) Close() error      { return nil }
func (r *historyStubRows) Next(dest []driver.Value) error {
	if r.pos >= len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.pos])
	r.pos++
	return nil
}

func newHistoryStubServer(t *testing.T, steps []historyStubStep) (*Server, *historyStubConnector) {
	t.Helper()
	conn := &historyStubConnector{steps: steps}
	db := sql.OpenDB(conn)
	t.Cleanup(func() { _ = db.Close() })
	orm, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatalf("OpenGorm stub: %v", err)
	}
	return &Server{orm: orm}, conn
}

func TestAIHistoryListDetailDeleteContracts(t *testing.T) {
	const validID = "11111111-1111-4111-8111-111111111111"

	// 1. Empty list returns items:[] (never null) and total:0.
	srvEmpty, _ := newHistoryStubServer(t, []historyStubStep{
		{cols: []string{"account_id"}, rows: [][]driver.Value{{"acc1"}}},
		{cols: []string{"count"}, rows: [][]driver.Value{{int64(0)}}},
	})
	resEmpty, err := srvEmpty.listAIHistory(&request{
		Request: httptest.NewRequest("GET", "/api/ui/ai/history", nil),
		owner:   "u1",
		q:       url.Values{},
	})
	if err != nil {
		t.Fatalf("listAIHistory empty failed: %v", err)
	}
	rawEmpty, _ := json.Marshal(resEmpty)
	if string(rawEmpty) != `{"items":[],"total":0}` {
		t.Fatalf("expected non-null empty items JSON, got %s", string(rawEmpty))
	}

	// 2. List with filters + keyword q escaping % and _ + contentPreview truncation to 240 runes.
	longContent := "  " + strings.Repeat("测", 260) + "  "
	reasoningText := strings.Repeat("思", 128)
	jobCols := []string{
		"id", "account_id", "group_id", "from_date", "to_date", "kind",
		"question", "summary_prompt", "status",
		"message_count", "sampled_message_count", "used_message_count", "truncated",
		"profile_id", "model", "reasoning_effort", "reasoning_content", "params_json",
		"thinking_duration_ms", "content", "error_code", "error",
		"unread_snapshot", "schedule_run_id",
		"created_at", "started_at", "finished_at",
	}
	srvList, connList := newHistoryStubServer(t, []historyStubStep{
		{cols: []string{"account_id"}, rows: [][]driver.Value{{"acc1"}}},
		{cols: []string{"account_id", "group_id", "name"}, rows: [][]driver.Value{{"acc1", "grp1", "Dev Group"}}},
		{cols: []string{"count"}, rows: [][]driver.Value{{int64(1)}}},
		{cols: jobCols, rows: [][]driver.Value{{
			validID, "acc1", "grp1", "2026-07-01", "2026-07-02", "ask",
			"what about 100%_release?", nil, "succeeded",
			int64(42), int64(40), int64(38), int64(1),
			"prof-1", "deepseek-reasoner", "high", reasoningText, nil,
			int64(3200), longContent, nil, nil,
			nil, "sched-run-1",
			int64(1700000000), int64(1700000001), int64(1700000010),
		}}},
	})
	q := url.Values{
		"accountId": {"acc1"},
		"groupId":   {"grp1"},
		"kind":      {"ask"},
		"status":    {"succeeded"},
		"q":         {"100%_release"},
		"limit":     {"10"},
		"offset":    {"5"},
	}
	resList, err := srvList.listAIHistory(&request{
		Request: httptest.NewRequest("GET", "/api/ui/ai/history?"+q.Encode(), nil),
		owner:   "u1",
		q:       q,
	})
	if err != nil {
		t.Fatalf("listAIHistory filtered failed: %v", err)
	}
	objList := resList.(object)
	if objList["total"] != 1 {
		t.Fatalf("expected total=1, got %v", objList["total"])
	}
	items := objList["items"].([]object)
	if len(items) != 1 {
		t.Fatalf("expected 1 item, got %d", len(items))
	}
	item := items[0]
	if len(item) != 28 {
		t.Fatalf("expected exactly 28 fields on AiHistoryItem, got %d: %+v", len(item), item)
	}
	preview := item["contentPreview"].(string)
	if utf8.RuneCountInString(preview) != 240 {
		t.Fatalf("expected contentPreview capped at 240 runes, got %d", utf8.RuneCountInString(preview))
	}
	if item["hasReasoning"] != true || item["reasoningChars"] != int64(128) || item["isUnread"] != false || item["isScheduled"] != true || item["thinkingDurationMs"] != int64(3200) || item["groupName"] != "Dev Group" {
		t.Fatalf("unexpected history item metadata: %+v", item)
	}
	// Confirm typed GORM queries ran (accounts pluck + groups lookup + count + ordered select) and LIKE pattern escaped % and _.
	if len(connList.records) < 4 {
		t.Fatalf("expected 4 SQL queries (accounts + groups + count + select), got %d", len(connList.records))
	}
	listRec := connList.records[3]
	if !strings.Contains(listRec.query, `"ai_analysis_jobs"."account_id" =`) ||
		!strings.Contains(listRec.query, `ORDER BY "created_at" DESC,"id" DESC`) {
		t.Fatalf("unexpected history list SQL: %s", listRec.query)
	}
	foundEscaped := false
	for _, a := range listRec.args {
		if a.Value == `%100\%\_release%` {
			foundEscaped = true
		}
	}
	if !foundEscaped {
		t.Fatalf("expected escaped LIKE arg %%100\\%%\\_release%% in %+v", listRec.args)
	}

	// 3. GET /api/ui/ai/history/{id}: detail response (28 fields) + 404 + invalid UUID 400.
	srvDetail, _ := newHistoryStubServer(t, []historyStubStep{
		{cols: jobCols, rows: [][]driver.Value{{
			validID, "acc1", "grp1", "2026-07-01", "2026-07-02", "ask",
			"why?", nil, "succeeded",
			int64(10), int64(10), int64(8), int64(0),
			"prof-1", "o3", "medium", "deep chain", []byte(`{"temperature":0.4,"maxTokens":2048}`),
			int64(1500), "full answer text", nil, nil,
			[]byte(`{"ids":["1001"],"total":1}`), nil,
			int64(1700000000), int64(1700000001), int64(1700000005),
		}}},
		{cols: []string{"count"}, rows: [][]driver.Value{{int64(1)}}},
		{cols: []string{"name"}, rows: [][]driver.Value{{"Dev Group"}}},
		{cols: jobCols, rows: nil}, // 404 case
	})
	reqDetail := &request{Request: httptest.NewRequest("GET", "/api/ui/ai/history/"+validID, nil), owner: "u1"}
	reqDetail.SetPathValue("id", validID)
	resDetail, err := srvDetail.getAIHistory(reqDetail)
	if err != nil {
		t.Fatalf("getAIHistory failed: %v", err)
	}
	detailObj := resDetail.(object)
	if len(detailObj) != 28 {
		t.Fatalf("expected exactly 28 fields on AiHistoryDetailResponse, got %d: %+v", len(detailObj), detailObj)
	}
	if detailObj["reasoningContent"] != "deep chain" || detailObj["content"] != "full answer text" || detailObj["isUnread"] != true || detailObj["groupName"] != "Dev Group" {
		t.Fatalf("unexpected history detail payload: %+v", detailObj)
	}
	if _, forbidden := detailObj["contentPreview"]; forbidden {
		t.Fatalf("AiHistoryDetailResponse must not include contentPreview")
	}

	// 404 when missing/not owned.
	_, err = srvDetail.getAIHistory(reqDetail)
	var ae apiError
	if !errors.As(err, &ae) || ae.status != 404 {
		t.Fatalf("expected 404 for missing history detail, got %v", err)
	}
	// 400 on invalid UUID.
	reqBadID := &request{Request: httptest.NewRequest("GET", "/api/ui/ai/history/not-a-uuid", nil), owner: "u1"}
	reqBadID.SetPathValue("id", "not-a-uuid")
	if _, err := srvDetail.getAIHistory(reqBadID); !errors.As(err, &ae) || ae.status != 400 {
		t.Fatalf("expected 400 for invalid UUID, got %v", err)
	}

	// 4. DELETE /api/ui/ai/history/{id}: 404, 409 AI_JOB_ACTIVE (queued & running), and 204 (succeeded).
	for _, tc := range []struct {
		name       string
		steps      []historyStubStep
		wantStatus int
		wantCode   string
	}{
		{
			name:       "missing returns 404",
			steps:      []historyStubStep{{cols: []string{"id", "account_id", "status"}, rows: nil}},
			wantStatus: 404,
			wantCode:   "AI_ANALYSIS_JOB_NOT_FOUND",
		},
		{
			name: "queued returns 409 AI_JOB_ACTIVE",
			steps: []historyStubStep{
				{cols: []string{"id", "account_id", "status"}, rows: [][]driver.Value{{validID, "acc1", "queued"}}},
				{cols: []string{"count"}, rows: [][]driver.Value{{int64(1)}}},
			},
			wantStatus: 409,
			wantCode:   "AI_JOB_ACTIVE",
		},
		{
			name: "running returns 409 AI_JOB_ACTIVE",
			steps: []historyStubStep{
				{cols: []string{"id", "account_id", "status"}, rows: [][]driver.Value{{validID, "acc1", "running"}}},
				{cols: []string{"count"}, rows: [][]driver.Value{{int64(1)}}},
			},
			wantStatus: 409,
			wantCode:   "AI_JOB_ACTIVE",
		},
		{
			name: "succeeded deletes and returns 204",
			steps: []historyStubStep{
				{cols: []string{"id", "account_id", "status"}, rows: [][]driver.Value{{validID, "acc1", "succeeded"}}},
				{cols: []string{"count"}, rows: [][]driver.Value{{int64(1)}}},
				{execN: 1},
			},
			wantStatus: 204,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srvDel, _ := newHistoryStubServer(t, tc.steps)
			reqDel := &request{Request: httptest.NewRequest("DELETE", "/api/ui/ai/history/"+validID, nil), owner: "u1"}
			reqDel.SetPathValue("id", validID)
			_, err := srvDel.deleteAIHistory(reqDel)
			if tc.wantStatus == 204 {
				if err != nil || reqDel.status != 204 {
					t.Fatalf("expected 204 nil error, got status=%d err=%v", reqDel.status, err)
				}
				return
			}
			var delErr apiError
			if !errors.As(err, &delErr) || delErr.status != tc.wantStatus || delErr.code != tc.wantCode {
				t.Fatalf("expected %d %s, got %v", tc.wantStatus, tc.wantCode, err)
			}
		})
	}
}
