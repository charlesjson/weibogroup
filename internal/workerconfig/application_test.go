package workerconfig

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestApplicationConfig(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, k := range []string{"WEIBO_CHAT_CONFIG", "WEIBO_CHAT_DB_URL", "WEIBO_PROFILES_DIR", "WEIBOGROUP_PUBLIC_BASE_URL"} {
		t.Setenv(k, "")
	}
	t.Setenv("LLM_PROTOCOL", "responses")
	t.Setenv("REGISTRATION_ENABLED", "true")
	if err := os.Mkdir("config", 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("config.yaml", "webPort: 9001")
	write("config/config.yaml", "webPort: 9002\ntimezone: UTC\nredisChannel: archive\nredisConnectTimeoutMs: 1200\n")
	c, err := LoadApplication("missing.yaml")
	if err != nil || c.WebPort != 9002 || c.Timezone != "UTC" || c.RedisChannel != "archive" || c.RedisConnectTimeoutMS != 1200 || c.RealtimeConnectTimeoutMS != 30000 || c.DatabaseURL != defaultDatabaseURL || !c.RegistrationEnabled || c.PublicBaseURL != "http://localhost:9002/" {
		t.Fatalf("fallback: %+v %v", c, err)
	}
	t.Setenv("WEIBO_CHAT_CONFIG", "config.yaml")
	write("fixture.json", `{"webPort":9003,"profilesRootDir":"file-profiles","captureDir":"relative-captures","databaseUrl":"postgres://file/fixture","redisUrl":"redis://file:6379","registrationEnabled":true}`)
	t.Setenv("WEIBO_CHAT_DB_URL", "postgres://env/fixture")
	t.Setenv("WEIBO_PROFILES_DIR", "env-profiles")
	t.Setenv("REGISTRATION_ENABLED", "0")
	t.Setenv("WEIBOGROUP_PUBLIC_BASE_URL", "https://archive.invalid/path")
	t.Setenv("REDIS_URL", "redis://ignored:6380")
	c, err = LoadApplication("fixture.json")
	if err != nil || c.WebPort != 9003 || c.Timezone != "Asia/Shanghai" || c.ProfilesRootDir != "env-profiles" || c.CaptureDir != "relative-captures" || c.DatabaseURL != "postgres://env/fixture" || c.RegistrationEnabled || c.RedisURL != "redis://file:6379" || c.RedisChannel != DefaultRedisChannel || c.PublicBaseURL != "https://archive.invalid/path/" {
		t.Fatalf("explicit: %+v %v", c, err)
	}
	t.Setenv("REGISTRATION_ENABLED", "maybe")
	if _, err = LoadApplication(""); err == nil {
		t.Fatal("invalid registration accepted")
	}
}

func TestViewerBindingAndLocalProbe(t *testing.T) {
	t.Setenv("LLM_PROTOCOL", "responses")
	for _, tc := range []struct {
		host      any
		bind, url string
	}{
		{nil, "127.0.0.1", "http://127.0.0.1:9010/"},
		{"0.0.0.0", "0.0.0.0", "http://127.0.0.1:9010/"},
		{"192.168.1.20", "192.168.1.20", "http://192.168.1.20:9010/"},
		{"::", "::", "http://[::1]:9010/"},
		{"fd00::2", "fd00::2", "http://[fd00::2]:9010/"},
	} {
		doc := map[string]any{"webHost": tc.host, "webPort": "9010", "publicBaseUrl": "https://example.org/"}
		for _, viewer := range []bool{false, true} {
			cfg, err := decodeApplication(doc, viewer)
			if err != nil || cfg.WebHost != tc.bind || cfg.ViewerURL() != tc.url {
				t.Errorf("webHost=%v viewer=%t: bind=%s url=%s err=%v", tc.host, viewer, cfg.WebHost, cfg.ViewerURL(), err)
			}
		}
	}
	for _, invalid := range []any{"http://192.168.1.20", "127.0.0.1:1234", "invalid", false} {
		if _, err := listenHost(invalid); err == nil {
			t.Errorf("accepted webHost %v", invalid)
		}
	}
}

func TestWorkerConfigRemainsIndependent(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("WEIBO_CHAT_CONFIG", "config.yaml")
	t.Setenv("WEIBO_CHAT_DB_URL", "postgres://env/worker")
	t.Setenv("WEIBOGROUP_LAZYCAT_MATCHER", "")
	if err := os.WriteFile("config.yaml", []byte("databaseUrl: postgres://file/worker\ntimezone: UTC"), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := Load("WEIBOGROUP_LAZYCAT_MATCHER")
	if err != nil || c.DatabaseURL != "postgres://file/worker" || c.Timezone != "UTC" {
		t.Fatalf("worker file: %+v %v", c, err)
	}
	t.Setenv("WEIBOGROUP_LAZYCAT_MATCHER", "1")
	t.Setenv("PGHOST", "fixture")
	t.Setenv("PGPASSWORD", "local")
	c, err = Load("WEIBOGROUP_LAZYCAT_MATCHER")
	if err != nil || c.DatabaseURL != "postgresql://postgres:local@fixture:5432/weibogroup" {
		t.Fatalf("worker LazyCat: %+v %v", c, err)
	}
}

func TestSystemVTransitions(t *testing.T) {
	// ICU SystemV/CST6CDT observed the 1974 emergency DST rule, but did
	// not adopt Chicago's post-2007 March switch.
	loc, err := (Application{Config: Config{Timezone: "SystemV/CST6CDT"}}).Location()
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct {
		epoch  int64
		offset int
	}{{128908800, -5 * 3600}, {1710892800, -6 * 3600}} {
		_, offset := time.Unix(want.epoch, 0).In(loc).Zone()
		if offset != want.offset {
			t.Errorf("epoch %d: offset %d, want %d", want.epoch, offset, want.offset)
		}
	}
}

func TestViewerSnapshotRetainsUnrelatedYAMLNaN(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	original := []byte("# preserve this document\nllm: {protocol: responses}\nredisUrl: false\nmetadata: {sample: .nan, marker: synthetic-private-marker}\n")
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadViewer(path); err != nil {
		t.Fatal(err)
	}
	_, raw, selected, err := CaptureViewerDocument(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != string(original) || selected != path {
		t.Fatal("snapshot changed original bytes or selected path")
	}
}

func TestApplicationLLMSemanticAndSocketConfig(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, k := range []string{
		"LLM_PROVIDER", "LLM_PROTOCOL", "LLM_ENABLED", "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "LLM_EFFORT",
		"LLM_MAX_MESSAGES", "LLM_MAX_INPUT_CHARACTERS", "LLM_MAX_OUTPUT_TOKENS",
		"LLM_REQUESTS_PER_WINDOW", "LLM_RATE_LIMIT_WINDOW_SECONDS", "LLM_MAX_CONCURRENT_REQUESTS",
		"LLM_REQUEST_TIMEOUT_MS", "LLM_MAX_RESPONSE_BYTES", "LLM_MAX_QUEUED_JOBS_PER_USER",
		"SEMANTIC_SEARCH_ENABLED", "EMBEDDING_BASE_URL", "EMBEDDING_API_KEY", "EMBEDDING_MODEL",
		"AI_ANALYSIS_SOCKET", "OPENCODE_GO_API_KEY", "WEIBO_CHAT_CONFIG",
	} {
		t.Setenv(k, "")
		_ = os.Unsetenv(k)
	}
	if err := os.WriteFile("config.yaml", []byte(`
llm:
  enabled: true
  provider: opencode-go
  protocol: chat-completions
  effort: high
  maxMessages: 500
semanticSearch:
  enabled: true
  baseUrl: https://embed.example/v1
  model: text-embedding-3-large
  batchSize: 32
  reconcileLimit: 200
  lexicalWeight: 0.4
  semanticWeight: 0.6
`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPENCODE_GO_API_KEY", "oc-secret")
	t.Setenv("EMBEDDING_API_KEY", "emb-secret")
	t.Setenv("AI_ANALYSIS_SOCKET", "/tmp/run/service.sock")
	t.Setenv("LLM_MAX_QUEUED_JOBS_PER_USER", "12")

	c, err := LoadViewer("config.yaml")
	if err != nil {
		t.Fatalf("LoadViewer failed: %v", err)
	}
	if c.AnalysisSocket != "/tmp/run/service.sock" {
		t.Fatalf("AnalysisSocket = %q", c.AnalysisSocket)
	}
	if !c.LLM.Enabled || c.LLM.Provider != "opencodego" || c.LLM.Protocol != "chat-completions" || c.LLM.APIKey != "oc-secret" || c.LLM.Effort != "high" || c.LLM.MaxMessages != 500 || c.LLM.MaxQueuedJobsPerUser != 12 {
		t.Fatalf("unexpected LLM config: %+v", c.LLM)
	}
	if !c.SemanticSearch.Enabled || !c.ViewerSemanticEnabled || c.SemanticSearch.APIKey != "emb-secret" || c.SemanticSearch.Model != "text-embedding-3-large" || c.SemanticSearch.BatchSize != 32 || c.SemanticSearch.LexicalWeight != 0.4 {
		t.Fatalf("unexpected SemanticSearch config: %+v", c.SemanticSearch)
	}

	t.Setenv("LLM_PROVIDER", "invalid-provider")
	if _, err := LoadViewer("config.yaml"); err == nil {
		t.Fatal("expected invalid provider error")
	}
}
