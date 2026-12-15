package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"weibogroup/internal/workerconfig"
)

func TestPublishJSONPreservesExistingFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "settings.json")

	if err := publishJSON(target, map[string]any{"a": 1}); err != nil {
		t.Fatalf("first publishJSON failed: %v", err)
	}
	if err := publishJSON(target, map[string]any{"a": 2}); err != nil {
		t.Fatalf("second publishJSON failed: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\n  \"a\": 1\n}\n"
	if string(got) != want {
		t.Fatalf("publishJSON overwrote existing file: got %q, want %q", string(got), want)
	}
}

func TestBuildRuntimeConfigAndEnvAllowlist(t *testing.T) {
	dir := t.TempDir()
	envPath := filepath.Join(dir, "runtime-env.json")
	if err := os.WriteFile(envPath, []byte(`{
		"LLM_MODEL": "gpt-5",
		"EMBEDDING_BASE_URL": "https://emb.example/v1",
		"SEMANTIC_SEARCH_ENABLED": "true",
		"REGISTRATION_ENABLED": "false",
		"UNSAFE_VAR": "ignored",
		"NON_STRING": 123
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	gotEnv, err := loadImportedEnv(envPath)
	if err != nil {
		t.Fatal(err)
	}
	wantEnv := map[string]string{
		"LLM_MODEL":               "gpt-5",
		"EMBEDDING_BASE_URL":      "https://emb.example/v1",
		"SEMANTIC_SEARCH_ENABLED": "true",
		"REGISTRATION_ENABLED":    "false",
	}
	if !reflect.DeepEqual(gotEnv, wantEnv) {
		t.Fatalf("loadImportedEnv mismatch: got %+v, want %+v", gotEnv, wantEnv)
	}

	cfg := buildRuntimeConfig(
		map[string]any{"timezone": "Asia/Shanghai", "llm": map[string]any{"maxMessages": 500}},
		"pg.local",
		"p@ss/w:d",
		"",
		"https://wb.example/",
	)
	if cfg["databaseUrl"] != "postgresql://postgres:p%40ss%2Fw%3Ad@pg.local:5432/weibogroup" {
		t.Fatalf("unexpected databaseUrl: %v", cfg["databaseUrl"])
	}
	if cfg["redisUrl"] != "redis://redis:6379" {
		t.Fatalf("unexpected redisUrl: %v", cfg["redisUrl"])
	}
	llm, _ := cfg["llm"].(map[string]any)
	if llm["protocol"] != "responses" || llm["maxMessages"] != 500 {
		t.Fatalf("unexpected llm merge: %+v", llm)
	}
}

func TestResolveTrustedIngress(t *testing.T) {
	ctx := context.Background()
	resolver := (&net.Resolver{}).LookupHost

	got := resolveTrustedIngress(ctx, "10.0.0.1, invalid, 10.0.0.1", "localhost", resolver)
	addrs, err := resolver(ctx, "localhost")
	if err != nil {
		t.Fatalf("localhost lookup failed: %v", err)
	}
	if got == "" {
		t.Fatal("expected non-empty trusted ingress")
	}
	seen := make(map[string]bool)
	for _, s := range []string{"10.0.0.1"} {
		seen[s] = true
	}
	for _, a := range addrs {
		if ip := net.ParseIP(a); ip != nil {
			seen[ip.String()] = true
		}
	}
	for want := range seen {
		found := false
		for _, part := range splitComma(got) {
			if part == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected %q in trusted ingress %q", want, got)
		}
	}

	gotExplicit := resolveTrustedIngress(ctx, "10.0.0.2, 10.0.0.3, 10.0.0.2", "", resolver)
	if gotExplicit != "10.0.0.2,10.0.0.3" {
		t.Fatalf("got %q, want %q", gotExplicit, "10.0.0.2,10.0.0.3")
	}
}

func splitComma(s string) []string {
	var out []string
	start := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == ',' {
			if i > start {
				out = append(out, s[start:i])
			}
			start = i + 1
		}
	}
	return out
}

func TestRuntimeConfigLoadableByViewerAndCollector(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "runtime-viewer.json")
	cfgMap := buildRuntimeConfig(defaultSettings(), "postgres.local", "secret", "", "https://wb.example/")
	raw, err := json.MarshalIndent(cfgMap, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, append(raw, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	viewerCfg, err := workerconfig.LoadViewer(cfgPath)
	if err != nil {
		t.Fatalf("workerconfig.LoadViewer failed: %v", err)
	}
	if viewerCfg.WebPort != 8787 || viewerCfg.ViewerListenPort != "8787" {
		t.Fatalf("unexpected viewer port: webPort=%d listen=%q", viewerCfg.WebPort, viewerCfg.ViewerListenPort)
	}
	if viewerCfg.DatabaseURL != "postgresql://postgres:secret@postgres.local:5432/weibogroup" {
		t.Fatalf("unexpected viewer DatabaseURL: %q", viewerCfg.DatabaseURL)
	}

	appCfg, err := workerconfig.LoadApplication(cfgPath)
	if err != nil {
		t.Fatalf("workerconfig.LoadApplication failed: %v", err)
	}
	if appCfg.WebPort != 8787 || appCfg.DatabaseURL != viewerCfg.DatabaseURL {
		t.Fatalf("unexpected collector config: %+v", appCfg)
	}
}
