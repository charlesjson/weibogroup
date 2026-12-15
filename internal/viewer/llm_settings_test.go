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
	for _, good := range []string{"openai", "anthropic", "deepseek", "ollama", "lmstudio", "custom-anthropic", "my_provider_1"} {
		if !isValidLLMProvider(good) {
			t.Fatalf("expected isValidLLMProvider(%q) = true", good)
		}
	}
	for _, bad := range []string{"", "-starts-dash", "UpperCase", "has space", "../bad", strings.Repeat("a", 65)} {
		if isValidLLMProvider(bad) {
			t.Fatalf("expected isValidLLMProvider(%q) = false", bad)
		}
	}
	if !isValidLLMProtocol("responses") || isValidLLMProtocol("bogus") {
		t.Fatalf("unexpected isValidLLMProtocol behavior")
	}

	ep, err := llmEndpointURL("https://api.example.com/v1/chat/completions", "models")
	if err != nil || ep != "https://api.example.com/v1/models" {
		t.Fatalf("llmEndpointURL = %q err=%v", ep, err)
	}

	secret := "sk-super-secret-plaintext-token-9999"
	tplID := "custom-anthropic"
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
		{ID: "p1", Name: "Primary", Provider: "custom-anthropic", TemplateID: &tplID, Enabled: true, Protocol: "anthropic-messages", BaseURL: "https://custom.invalid/v1", Model: "claude-sonnet-4-20250514", APIKey: secret},
	}
	payload := publicLLMSettingsPayload(st, saved)
	encoded := string(jsonBytes(payload))
	if strings.Contains(encoded, secret) {
		t.Fatalf("publicLLMSettingsPayload leaked plaintext API key: %s", encoded)
	}
	templates, ok := payload["providerTemplates"].([]workerconfig.LLMProviderTemplate)
	if !ok || len(templates) < 15 {
		t.Fatalf("expected providerTemplates in payload, got %T len=%d", payload["providerTemplates"], len(templates))
	}
	savedList := payload["savedProfiles"].([]object)
	if len(savedList) != 1 {
		t.Fatalf("expected 1 savedProfile, got %d", len(savedList))
	}
	if savedList[0]["templateId"] != "custom-anthropic" || savedList[0]["enabled"] != true {
		t.Fatalf("unexpected savedProfile templateId/enabled: %+v", savedList[0])
	}
	fallbackModels, ok := savedList[0]["models"].([]workerconfig.LLMModelConfig)
	if !ok || len(fallbackModels) != 1 || fallbackModels[0].ID != "claude-sonnet-4-20250514" || !fallbackModels[0].Enabled || !fallbackModels[0].SupportsReasoning {
		t.Fatalf("expected inferred fallback model for savedProfile, got %+v", savedList[0]["models"])
	}
}

func TestParseModelsInputAndLocalTemplateRules(t *testing.T) {
	if templateRequiresAPIKey("ollama", nil) || templateRequiresAPIKey("lmstudio", nil) || templateRequiresAPIKey("magpie", nil) {
		t.Fatalf("expected local templates to not require API key")
	}
	if !templateRequiresAPIKey("openai", nil) || !templateRequiresAPIKey("anthropic", nil) || !templateRequiresAPIKey("custom", nil) {
		t.Fatalf("expected cloud/custom templates to require API key")
	}
	ollamaTID := "ollama"
	if templateRequiresAPIKey("my-local-box", &ollamaTID) {
		t.Fatalf("expected templateId=ollama to bypass API key requirement")
	}

	raw := []any{
		map[string]any{"id": "deepseek-chat", "enabled": false},
		map[string]any{"id": "deepseek-reasoner", "enabled": true},
		map[string]any{"id": "deepseek-reasoner", "enabled": false}, // duplicate ignored
	}
	parsed, err := parseModelsInput(raw, "deepseek", "chat-completions")
	if err != nil {
		t.Fatalf("parseModelsInput failed: %v", err)
	}
	if len(parsed) != 2 || parsed[0].ID != "deepseek-chat" || parsed[0].Enabled || parsed[1].ID != "deepseek-reasoner" || !parsed[1].SupportsReasoning || parsed[1].ReasoningWireMode != "deepseek_thinking" {
		t.Fatalf("unexpected parsed models: %+v", parsed)
	}

	// Empty primary model picks first enabled model.
	primary, list := ensurePrimaryModelInList(parsed, "deepseek", "", "chat-completions")
	if primary != "deepseek-reasoner" || len(list) != 2 {
		t.Fatalf("expected first enabled model deepseek-reasoner, got %q len=%d", primary, len(list))
	}

	// Explicit primary model not in list is appended and enabled.
	primary2, list2 := ensurePrimaryModelInList(parsed, "deepseek", "deepseek-v4-flash", "chat-completions")
	if primary2 != "deepseek-v4-flash" || len(list2) != 3 || list2[2].ID != "deepseek-v4-flash" || !list2[2].Enabled {
		t.Fatalf("expected appended primary model, got %q %+v", primary2, list2)
	}

	// Invalid reasoningWireMode rejected.
	if _, err := parseModelsInput([]any{map[string]any{"id": "m1", "reasoningWireMode": "bogus"}}, "openai", "chat-completions"); err == nil {
		t.Fatalf("expected error for invalid reasoningWireMode")
	}
	// Invalid protocol rejected.
	if _, err := parseModelsInput([]any{map[string]any{"id": "m1", "protocol": "grpc"}}, "openai", "chat-completions"); err == nil {
		t.Fatalf("expected error for invalid model protocol")
	}
}

func TestApplyLLMSettingsPatchTogglePreservesCustomProvider(t *testing.T) {
	activeID := "prof-custom-1"
	legacyProfiles := map[string]llmProfileRecord{
		"openai":     {BaseURL: "https://api.openai.com/v1", Model: "gpt-4o-mini", Protocol: "responses"},
		"deepseek":   {BaseURL: "https://api.deepseek.com/v1", Model: "deepseek-chat", Protocol: "chat-completions"},
		"volcengine": {BaseURL: "https://ark.cn-beijing.volces.com/api/v3", Model: "ark-code-latest", Protocol: "chat-completions"},
		"opencodego": {BaseURL: "https://opencode.ai/zen/go/v1", Model: "deepseek-v4-flash", Protocol: "chat-completions"},
		"custom":     {BaseURL: "https://api.openai.com/v1", Model: "gpt-4o-mini", Protocol: "chat-completions"},
	}
	current := llmSettingsState{
		Enabled:         false,
		Provider:        "my-private-gateway", // custom slug absent from profiles_json and built-in templates
		Profiles:        legacyProfiles,
		ActiveProfileID: &activeID,
		UpdatedAt:       100,
	}

	next, changesProfile, err := applyLLMSettingsPatch(current, object{"enabled": true}, 200)
	if err != nil {
		t.Fatalf("toggling enabled with custom active provider failed: %v", err)
	}
	if changesProfile {
		t.Fatalf("expected changesProfile=false for enabled-only toggle")
	}
	if !next.Enabled || next.Provider != "my-private-gateway" || next.ActiveProfileID == nil || *next.ActiveProfileID != activeID || next.UpdatedAt != 200 {
		t.Fatalf("unexpected toggled state: %+v", next)
	}
	if len(next.Profiles) != 5 {
		t.Fatalf("expected legacy profiles_json untouched (5 keys), got %d keys", len(next.Profiles))
	}
	if _, polluted := next.Profiles["my-private-gateway"]; polluted {
		t.Fatalf("toggling enabled must not pollute legacy profiles_json with custom provider key")
	}

	// Updating provider profile fields still validates and clears activeProfileId.
	next2, changesProfile2, err := applyLLMSettingsPatch(current, object{
		"provider": "openai",
		"baseUrl":  "https://api.openai.com/v1",
		"model":    "gpt-4.1",
		"protocol": "responses",
	}, 300)
	if err != nil {
		t.Fatalf("profile update failed: %v", err)
	}
	if !changesProfile2 || next2.ActiveProfileID != nil || next2.Profiles["openai"].Model != "gpt-4.1" {
		t.Fatalf("unexpected profile update state: changesProfile=%v state=%+v", changesProfile2, next2)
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
		case r.Method == http.MethodGet && r.URL.Path == "/local/v1/models":
			if r.Header.Get("Authorization") != "" {
				http.Error(w, "unexpected auth header for local ollama", 400)
				return
			}
			_ = json.NewEncoder(w).Encode(object{
				"data": []object{
					{"id": "deepseek-r1:8b"},
					{"id": "qwen3:8b"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/local/v1/chat/completions":
			if r.Header.Get("Authorization") != "" {
				http.Error(w, "unexpected auth header for local ollama", 400)
				return
			}
			_ = json.NewEncoder(w).Encode(object{
				"choices": []object{
					{"finish_reason": "stop", "message": object{"content": "", "reasoning_content": "thinking"}},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/err-401/chat/completions":
			http.Error(w, "unauthorized", 401)
		case r.Method == http.MethodPost && r.URL.Path == "/err-403/chat/completions":
			http.Error(w, "forbidden", 403)
		case r.Method == http.MethodPost && r.URL.Path == "/err-404/chat/completions":
			http.Error(w, "not found", 404)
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

	// 1. /models listing returns both models and enriched modelDetails.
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
	detailsSlice, ok := modelsRes.(object)["modelDetails"].([]workerconfig.LLMModelConfig)
	if !ok || len(detailsSlice) != 2 || detailsSlice[0].ID != "gpt-4o" || !detailsSlice[0].SupportsVision {
		t.Fatalf("unexpected modelDetails: %+v", modelsRes.(object)["modelDetails"])
	}

	// 1b. Local Ollama template allows omitted apiKey for /models and /test.
	localModelsRes, err := s.listLLMModels(&request{
		Request: httptest.NewRequest("POST", "/api/admin/llm-settings/models", nil),
		owner:   "admin-1",
		body:    object{"provider": "ollama", "protocol": "chat-completions", "baseUrl": srv.URL + "/local/v1"},
	})
	if err != nil {
		t.Fatalf("local ollama listLLMModels failed: %v", err)
	}
	localDetails := localModelsRes.(object)["modelDetails"].([]workerconfig.LLMModelConfig)
	if len(localDetails) != 2 || !localDetails[0].SupportsReasoning || localDetails[0].ReasoningWireMode != "deepseek_thinking" {
		t.Fatalf("unexpected local modelDetails: %+v", localDetails)
	}
	localTestRes, err := s.testLLMConnection(&request{
		Request: httptest.NewRequest("POST", "/api/admin/llm-settings/test", nil),
		owner:   "admin-1",
		body:    object{"provider": "ollama", "protocol": "chat-completions", "baseUrl": srv.URL + "/local/v1", "model": "deepseek-r1:8b"},
	})
	if err != nil {
		t.Fatalf("local ollama testLLMConnection failed: %v", err)
	}
	if localTestRes.(object)["ok"] != true {
		t.Fatalf("expected ok=true for local ollama, got %+v", localTestRes)
	}
	if lat, ok := localTestRes.(object)["latencyMs"].(int64); !ok || lat < 0 {
		t.Fatalf("expected non-negative int64 latencyMs, got %T %v", localTestRes.(object)["latencyMs"], localTestRes.(object)["latencyMs"])
	}

	// 2. All three protocols handle truncated / normal responses and include latencyMs.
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
		if _, ok := res.(object)["latencyMs"].(int64); !ok {
			t.Fatalf("%s missing latencyMs in test result: %+v", tc.name, res)
		}
	}

	// 2b. Clear error messages distinguish 401/403/404.
	for _, tc := range []struct {
		path, wantSubstr string
	}{
		{"/err-401", "401"},
		{"/err-403", "403"},
		{"/err-404", "404"},
	} {
		_, err = s.testLLMConnection(&request{
			Request: httptest.NewRequest("POST", "/api/admin/llm-settings/test", nil),
			owner:   "admin-1",
			body:    object{"provider": "openai", "protocol": "chat-completions", "baseUrl": srv.URL + tc.path, "apiKey": "sk-test-key", "model": "gpt-4o"},
		})
		if !errors.As(err, &ae) || ae.status != 502 || ae.code != "LLM_CONNECTION_FAILED" || !strings.Contains(ae.message, tc.wantSubstr) {
			t.Fatalf("expected 502 with %s message for %s, got %v", tc.wantSubstr, tc.path, err)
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
