package viewer

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"weibogroup/internal/workerconfig"
)

type stubBoolDriver struct {
	allow bool
}

func (d stubBoolDriver) Open(string) (driver.Conn, error) {
	return stubBoolConn(d), nil
}

type stubBoolConn struct {
	allow bool
}

func (c stubBoolConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unused") }
func (c stubBoolConn) Close() error                        { return nil }
func (c stubBoolConn) Begin() (driver.Tx, error)           { return nil, errors.New("unused") }
func (c stubBoolConn) QueryContext(_ context.Context, _ string, _ []driver.NamedValue) (driver.Rows, error) {
	return &stubBoolRows{val: c.allow}, nil
}

type stubBoolRows struct {
	val  bool
	done bool
}

func (r *stubBoolRows) Columns() []string { return []string{"count"} }
func (r *stubBoolRows) Close() error      { return nil }
func (r *stubBoolRows) Next(dest []driver.Value) error {
	if r.done {
		return io.EOF
	}
	r.done = true
	if r.val {
		dest[0] = int64(1)
	} else {
		dest[0] = int64(0)
	}
	return nil
}

type stubSQLConnector struct {
	allow bool
}

func (c stubSQLConnector) Connect(context.Context) (driver.Conn, error) {
	return stubBoolConn{allow: c.allow}, nil
}
func (c stubSQLConnector) Driver() driver.Driver {
	return stubBoolDriver{allow: c.allow}
}

func newStubAdminDB(t *testing.T, isAdmin bool) *sql.DB {
	t.Helper()
	db := sql.OpenDB(stubSQLConnector{allow: isAdmin})
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func newStubAdminORM(t *testing.T, isAdmin bool) *gorm.DB {
	t.Helper()
	orm, err := workerconfig.OpenGorm(newStubAdminDB(t, isAdmin))
	if err != nil {
		t.Fatalf("OpenGorm stub: %v", err)
	}
	return orm
}

func TestMaskAPIKeyURLValidationAndPublicPayload(t *testing.T) {
	if got := maskAPIKey(""); got != nil {
		t.Fatalf("maskAPIKey('') = %v, want nil", got)
	}
	if got := maskAPIKey("ab"); got != "ab…ab" {
		t.Fatalf("maskAPIKey('ab') = %v, want 'ab…ab'", got)
	}
	if got := maskAPIKey("123456"); got != "12…56" {
		t.Fatalf("maskAPIKey('123456') = %v, want '12…56'", got)
	}
	if got := maskAPIKey("sk-1234567890wxyz"); got != "sk-1…wxyz" {
		t.Fatalf("maskAPIKey(long) = %v, want 'sk-1…wxyz'", got)
	}

	if u, ok := validateLLMHTTPURL("https://api.example.com/v1/"); !ok || u != "https://api.example.com/v1" {
		t.Fatalf("validateLLMHTTPURL valid failed: %q %v", u, ok)
	}
	for _, bad := range []string{"", "ftp://api.example.com", "http://:8080", "https://user:pass@api.example.com/v1", "https://api.example.com/v1?", "https://api.example.com/v1#", "https://api.example.com/v1?x=1", "https://api.example.com/v1#frag"} {
		if _, ok := validateLLMHTTPURL(bad); ok {
			t.Errorf("validateLLMHTTPURL(%q) unexpectedly succeeded", bad)
		}
	}
	if !isValidLLMProvider("openai") || isValidLLMProvider("bogus") {
		t.Fatalf("unexpected isValidLLMProvider behavior")
	}
	if !isValidLLMProtocol("responses") || isValidLLMProtocol("bogus") {
		t.Fatalf("unexpected isValidLLMProtocol behavior")
	}

	ep, err := llmEndpointURL("https://api.example.com/v1/chat/completions", "models")
	if err != nil || ep != "https://api.example.com/v1/models" {
		t.Fatalf("llmEndpointURL = %q err=%v", ep, err)
	}

	secret := "sk-super-secret-plaintext-token-9999"
	st := llmSettingsState{
		Enabled:  true,
		Provider: "openai",
		Profiles: map[string]llmProfileRecord{
			"openai":     {BaseURL: "https://api.openai.com/v1", Model: "gpt-4o", Protocol: "chat-completions", APIKey: secret},
			"deepseek":   {BaseURL: "https://api.deepseek.com/v1", Model: "deepseek-chat", Protocol: "chat-completions"},
			"volcengine": {BaseURL: "https://ark.cn-beijing.volces.com/api/v3", Model: "doubao", Protocol: "chat-completions"},
			"opencodego": {BaseURL: "https://opencode.ai/zen/go/v1", Model: "glm-5", Protocol: "responses"},
			"custom":     {BaseURL: "https://custom.invalid/v1", Model: "m1", Protocol: "anthropic-messages", APIKey: secret},
		},
	}
	saved := []llmSavedProfile{
		{ID: "p1", Name: "Primary", Provider: "custom", Protocol: "anthropic-messages", BaseURL: "https://custom.invalid/v1", Model: "m1", APIKey: secret},
	}
	payload := publicLLMSettingsPayload(st, saved)
	encoded := string(jsonBytes(payload))
	if strings.Contains(encoded, secret) {
		t.Fatalf("publicLLMSettingsPayload leaked plaintext API key: %s", encoded)
	}
}

func TestLLMModelsAndProtocolsHTTPHandlers(t *testing.T) {
	stopSlow := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			if r.Header.Get("Authorization") != "Bearer sk-test-key" {
				http.Error(w, "unauthorized", 401)
				return
			}
			_ = json.NewEncoder(w).Encode(object{
				"data": []object{
					{"id": "gpt-4o"},
					{"id": "gpt-4o-mini"},
					{"id": "gpt-4o"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/chat/completions":
			_ = json.NewEncoder(w).Encode(object{
				"choices": []object{
					{"finish_reason": "length", "message": object{"content": ""}},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/responses":
			if r.Header.Get("Authorization") != "Bearer sk-test-key" {
				http.Error(w, "unauthorized", 401)
				return
			}
			_ = json.NewEncoder(w).Encode(object{
				"status":             "incomplete",
				"incomplete_details": object{"reason": "max_output_tokens"},
				"output":             []object{},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/messages":
			if r.Header.Get("x-api-key") != "sk-anth-key" || r.Header.Get("anthropic-version") == "" {
				http.Error(w, "missing anthropic headers", 401)
				return
			}
			_ = json.NewEncoder(w).Encode(object{
				"stop_reason": "max_tokens",
				"content":     []object{{"type": "text", "text": ""}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/null-choice/chat/completions":
			_ = json.NewEncoder(w).Encode(object{"choices": []any{nil}})
		case r.Method == http.MethodPost && r.URL.Path == "/slow/chat/completions":
			select {
			case <-r.Context().Done():
			case <-stopSlow:
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	defer close(stopSlow)

	// Non-admin must receive 403 ADMINISTRATOR_REQUIRED.
	nonAdminSrv := &Server{orm: newStubAdminORM(t, false)}
	_, err := nonAdminSrv.listLLMModels(&request{Request: httptest.NewRequest("POST", "/api/admin/llm-settings/models", nil), owner: "u1"})
	var ae apiError
	if !errors.As(err, &ae) || ae.status != 403 || ae.code != "ADMINISTRATOR_REQUIRED" {
		t.Fatalf("expected 403 ADMINISTRATOR_REQUIRED, got %v", err)
	}

	s := &Server{
		orm: newStubAdminORM(t, true),
		cfg: workerconfig.Application{
			LLM: workerconfig.LLMConfig{RequestTimeoutMS: 200, MaxResponseBytes: 1 << 20},
		},
	}

	// 1. /models listing.
	modelsRes, err := s.listLLMModels(&request{
		Request: httptest.NewRequest("POST", "/api/admin/llm-settings/models", nil),
		owner:   "admin-1",
		body:    object{"provider": "openai", "protocol": "chat-completions", "baseUrl": srv.URL + "/v1", "apiKey": "sk-test-key"},
	})
	if err != nil {
		t.Fatalf("listLLMModels failed: %v", err)
	}
	modelsSlice := modelsRes.(object)["models"].([]string)
	if len(modelsSlice) != 2 || modelsSlice[0] != "gpt-4o" || modelsSlice[1] != "gpt-4o-mini" {
		t.Fatalf("unexpected models list: %+v", modelsSlice)
	}

	// 2. All three protocols handle truncated / normal responses.
	for _, tc := range []struct {
		name, protocol, apiKey, model string
	}{
		{"chat", "chat-completions", "sk-test-key", "gpt-4o"},
		{"responses", "responses", "sk-test-key", "opencode-go/glm-5"},
		{"anthropic", "anthropic-messages", "sk-anth-key", "claude-sonnet"},
	} {
		res, err := s.testLLMConnection(&request{
			Request: httptest.NewRequest("POST", "/api/admin/llm-settings/test", nil),
			owner:   "admin-1",
			body:    object{"provider": "custom", "protocol": tc.protocol, "baseUrl": srv.URL + "/v1", "apiKey": tc.apiKey, "model": tc.model},
		})
		if err != nil {
			t.Fatalf("%s testLLMConnection failed: %v", tc.name, err)
		}
		if res.(object)["ok"] != true || res.(object)["model"] != tc.model {
			t.Fatalf("%s unexpected test result: %+v", tc.name, res)
		}
	}

	// 3. Null choice entry returns 502 LLM_CONNECTION_FAILED without panicking.
	_, err = s.testLLMConnection(&request{
		Request: httptest.NewRequest("POST", "/api/admin/llm-settings/test", nil),
		owner:   "admin-1",
		body:    object{"provider": "custom", "protocol": "chat-completions", "baseUrl": srv.URL + "/null-choice", "apiKey": "sk-test-key", "model": "gpt-4o"},
	})
	if !errors.As(err, &ae) || ae.status != 502 || ae.code != "LLM_CONNECTION_FAILED" {
		t.Fatalf("expected 502 LLM_CONNECTION_FAILED for null choice, got %v", err)
	}

	// 4. Timeout returns 504 LLM_PROVIDER_TIMEOUT.
	sTimeout := &Server{
		orm: newStubAdminORM(t, true),
		cfg: workerconfig.Application{
			LLM: workerconfig.LLMConfig{RequestTimeoutMS: 40, MaxResponseBytes: 1 << 20},
		},
	}
	_, err = sTimeout.testLLMConnection(&request{
		Request: httptest.NewRequest("POST", "/api/admin/llm-settings/test", nil),
		owner:   "admin-1",
		body:    object{"provider": "openai", "protocol": "chat-completions", "baseUrl": srv.URL + "/slow", "apiKey": "sk-test-key", "model": "gpt-4o"},
	})
	if !errors.As(err, &ae) || ae.status != 504 || ae.code != "LLM_PROVIDER_TIMEOUT" {
		t.Fatalf("expected 504 LLM_PROVIDER_TIMEOUT, got %v (ctx timeout=%v)", err, 40*time.Millisecond)
	}

	if dsn := strings.TrimSpace(os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")); dsn == "" {
		t.Log("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PG-backed LLM settings CRUD checks")
	}
}
