package workerconfig

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestLLMProviderTemplatesMatchCatalogJSON(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "analysisworker", "catalog.json"))
	if err != nil {
		t.Fatalf("read analysisworker/catalog.json: %v", err)
	}
	var cat struct {
		ProviderTemplates []LLMProviderTemplate `json:"providerTemplates"`
	}
	if err := json.Unmarshal(raw, &cat); err != nil {
		t.Fatalf("unmarshal catalog.json: %v", err)
	}
	got := LLMProviderTemplates()
	if len(got) != 18 {
		t.Fatalf("expected 18 templates, got %d", len(got))
	}
	if !reflect.DeepEqual(got, cat.ProviderTemplates) {
		gotJSON, _ := json.MarshalIndent(got, "", "  ")
		wantJSON, _ := json.MarshalIndent(cat.ProviderTemplates, "", "  ")
		t.Fatalf("workerconfig.LLMProviderTemplates() drifted from analysisworker/catalog.json\ngot:\n%s\nwant:\n%s", gotJSON, wantJSON)
	}
}

func TestInferModelCapabilities(t *testing.T) {
	cases := []struct {
		provider string
		model    string
		protocol string
		reason   bool
		wire     string
		vision   bool
	}{
		{"deepseek", "deepseek-reasoner", "", true, "deepseek_thinking", false},
		{"openai", "o3-mini", "responses", true, "openai_effort", false},
		{"openai", "gpt-5.2", "responses", true, "openai_effort", true},
		{"anthropic", "claude-3-7-sonnet-20250219", "anthropic-messages", true, "anthropic_thinking", true},
		{"gemini", "gemini-2.5-flash-preview", "chat-completions", true, "gemini_thinking", true},
		{"qwen", "qwen3-32b", "chat-completions", true, "qwen_thinking", false},
		{"zhipu", "glm-z1-flash", "chat-completions", true, "zhipu_thinking", false},
		{"volcengine", "doubao-1-5-thinking-pro", "chat-completions", true, "ark_thinking", false},
		{"openrouter", "deepseek/deepseek-r1-0528", "chat-completions", true, "openai_effort", false},
		{"ollama", "llama3.2:latest", "chat-completions", false, "none", false},
	}
	for _, tc := range cases {
		got := InferModelCapabilities(tc.provider, tc.model, tc.protocol)
		if got.SupportsReasoning != tc.reason || got.ReasoningWireMode != tc.wire || got.SupportsVision != tc.vision {
			t.Errorf("InferModelCapabilities(%q, %q, %q) = %+v; want reason=%v wire=%q vision=%v",
				tc.provider, tc.model, tc.protocol, got, tc.reason, tc.wire, tc.vision)
		}
	}
}
