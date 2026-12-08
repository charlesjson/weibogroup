package viewer

import (
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc"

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

	if dsn := strings.TrimSpace(os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")); dsn == "" {
		t.Log("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PG-backed AI route/scheduler CRUD checks")
	}
}
