package main

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"weibogroup/internal/semantic"
)

func TestOpenAIEmbeddingClientChunkingAndValidation(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer test-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		calls.Add(1)
		var req struct {
			Model      string   `json:"model"`
			Input      []string `json:"input"`
			Dimensions int      `json:"dimensions"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		type item struct {
			Index     int       `json:"index"`
			Embedding []float64 `json:"embedding"`
		}
		// Return out-of-order to verify client sorts by index.
		data := make([]item, len(req.Input))
		for i := range req.Input {
			idx := len(req.Input) - 1 - i
			data[i] = item{
				Index:     idx,
				Embedding: []float64{float64(idx + 1), 0.5, 0.25},
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	defer srv.Close()

	client := semantic.NewOpenAIEmbeddingClient(semanticConfig{
		Enabled:            true,
		BaseURL:            srv.URL,
		APIKey:             "test-key",
		Model:              "text-embedding-3-small",
		Dimensions:         3,
		MaxInputCharacters: 4000,
		RequestTimeoutMs:   5000,
	})

	vecs, err := client.Embed(context.Background(), []string{"  hello\n\tworld ", "second message"})
	if err != nil {
		t.Fatalf("Embed failed: %v", err)
	}
	if len(vecs) != 2 || vecs[0][0] != 1 || vecs[1][0] != 2 {
		t.Fatalf("unexpected vectors: %#v", vecs)
	}
	if got := semantic.VectorLiteral(vecs[0]); got != "[1,0.5,0.25]" {
		t.Fatalf("unexpected pgvector literal: %q", got)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 HTTP call, got %d", calls.Load())
	}

	// Test chunking over 120_000 chars
	big := strings.Repeat("a", 4000)
	many := make([]string, 35) // 140_000 chars -> 2 chunks
	for i := range many {
		many[i] = big
	}
	vecs2, err := client.Embed(context.Background(), many)
	if err != nil || len(vecs2) != 35 {
		t.Fatalf("chunked Embed failed: len=%d err=%v", len(vecs2), err)
	}
	if calls.Load() != 3 {
		t.Fatalf("expected 3 total HTTP calls (1 + 2 chunks), got %d", calls.Load())
	}
}

func TestValidateVectorAndRetryDelay(t *testing.T) {
	if _, err := semantic.ValidateEmbedding([]float64{0, 0, 0}, 3); err == nil {
		t.Fatal("expected error for zero vector")
	}
	if _, err := semantic.ValidateEmbedding([]float64{1, math.NaN(), 0}, 3); err == nil {
		t.Fatal("expected error for NaN")
	}
	if _, err := semantic.ValidateEmbedding([]float64{1, 2}, 3); err == nil {
		t.Fatal("expected error for wrong dimensions")
	}
	if _, err := semantic.ValidateEmbedding([]float64{1, 2, 3}, 3); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if d := semantic.RetryDelay(1); d != 5 {
		t.Fatalf("attempt 1 delay = %d, want 5", d)
	}
	if d := semantic.RetryDelay(3); d != 20 {
		t.Fatalf("attempt 3 delay = %d, want 20", d)
	}
	if d := semantic.RetryDelay(20); d != 3600 {
		t.Fatalf("attempt 20 delay = %d, want 3600", d)
	}
}
