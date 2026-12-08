package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"weibogroup/internal/models"
	"weibogroup/internal/semantic"
	"weibogroup/internal/workerconfig"
)

type stubEmbeddingProvider struct {
	calls int
	fn    func(ctx context.Context, inputs []string) ([][]float64, error)
}

func (p *stubEmbeddingProvider) Embed(ctx context.Context, inputs []string) ([][]float64, error) {
	p.calls++
	return p.fn(ctx, inputs)
}

func TestWorkerRPCSemanticEndpoints(t *testing.T) {
	dir := t.TempDir()
	analysisSock := filepath.Join(dir, "analysis.sock")
	workerSock := filepath.Join(dir, "worker.sock")

	ln, err := net.Listen("unix", workerSock)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	ts := int64(1700000100)
	mux.HandleFunc("GET /semantic/status", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(semantic.Status{Enabled: true, Configured: true, Model: "text-embedding-3-small", Dimensions: 3, LastRunAt: &ts, LastIndexedCount: 7})
	})
	mux.HandleFunc("POST /semantic/run", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"indexed": 4,
			"status":  semantic.Status{Enabled: true, Configured: true, LastRunAt: &ts, LastIndexedCount: 4},
		})
	})
	mux.HandleFunc("POST /semantic/reset", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"reset":  12,
			"status": semantic.Status{Enabled: true, Configured: true},
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	client := newWorkerRPCClient(analysisSock)
	st, err := client.SemanticStatus(context.Background())
	if err != nil || st.LastIndexedCount != 7 || st.Dimensions != 3 {
		t.Fatalf("SemanticStatus failed: st=%+v err=%v", st, err)
	}
	indexed, stRun, err := client.SemanticRun(context.Background())
	if err != nil || indexed != 4 || stRun == nil || stRun.LastIndexedCount != 4 {
		t.Fatalf("SemanticRun failed: indexed=%d st=%+v err=%v", indexed, stRun, err)
	}
	reset, _, err := client.SemanticReset(context.Background())
	if err != nil || reset != 12 {
		t.Fatalf("SemanticReset failed: reset=%d err=%v", reset, err)
	}
}

func TestSingleSchedulerInvariantForSemanticService(t *testing.T) {
	cfg := workerconfig.Application{
		SemanticSearch: workerconfig.SemanticSearchConfig{
			Enabled:    true,
			APIKey:     "sk-test",
			Model:      "text-embedding-3-small",
			Dimensions: 3,
		},
	}

	// When workerRPC is configured (socket path present), viewer must NOT start a second background loop.
	withWorker := &Server{cfg: cfg, workerRPC: newWorkerRPCClient("/tmp/unused-analysis.sock")}
	svcWithWorker := newSemanticService(withWorker)
	defer svcWithWorker.Close()
	if svcWithWorker.stopLoop != nil {
		t.Fatal("expected single-scheduler rule: stopLoop must be nil when workerRPC is configured")
	}

	// Shadow mode must never start a background indexer loop.
	shadowSrv := &Server{cfg: cfg, shadow: true}
	svcShadow := newSemanticService(shadowSrv)
	defer svcShadow.Close()
	if svcShadow.stopLoop != nil {
		t.Fatal("expected shadow mode not to start semantic indexer loop")
	}
}

func TestSemanticQueryCacheLRUAndOpenAIEmbeddingClient(t *testing.T) {
	stub := &stubEmbeddingProvider{
		fn: func(_ context.Context, inputs []string) ([][]float64, error) {
			return [][]float64{{3, 4, 0}}, nil
		},
	}
	svc := &semanticService{
		cfg:      semantic.Config{Dimensions: 3, MaxInputCharacters: 100},
		provider: stub,
		cache:    map[string]queryCacheEntry{},
	}

	v1, err := svc.embedQuery(context.Background(), "alpha")
	if err != nil || len(v1) != 3 {
		t.Fatalf("first embedQuery failed: %v", err)
	}
	_, err = svc.embedQuery(context.Background(), "alpha")
	if err != nil || stub.calls != 1 {
		t.Fatalf("expected cache hit with calls=1, got calls=%d err=%v", stub.calls, err)
	}

	for i := 0; i < semanticQueryCacheLimit; i++ {
		if _, err := svc.embedQuery(context.Background(), fmt.Sprintf("term-%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	svc.mu.Lock()
	cacheLen := len(svc.cache)
	_, alphaKept := svc.cache["alpha"]
	svc.mu.Unlock()
	if cacheLen != semanticQueryCacheLimit || alphaKept {
		t.Fatalf("unexpected LRU eviction state: len=%d alphaKept=%v", cacheLen, alphaKept)
	}

	// OpenAIEmbeddingClient HTTP roundtrip & error mapping.
	embServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer sk-emb" {
			http.Error(w, "unauthorized", 401)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{
				{"index": 0, "embedding": []float64{3, 4}},
			},
		})
	}))
	defer embServer.Close()

	client := semantic.NewOpenAIEmbeddingClient(semantic.Config{
		BaseURL:          embServer.URL,
		APIKey:           "sk-emb",
		Model:            "text-embedding-3-small",
		Dimensions:       2,
		RequestTimeoutMs: 2000,
	})
	vecs, err := client.Embed(context.Background(), []string{"hello"})
	if err != nil || len(vecs) != 1 || len(vecs[0]) != 2 {
		t.Fatalf("OpenAIEmbeddingClient.Embed failed: vecs=%v err=%v", vecs, err)
	}
}

func TestRankedCandidateComparisonAndFallbackReasons(t *testing.T) {
	cands := []rankedCandidate{
		{AccountID: "a", GroupID: "g", MessageID: "9", MessageTime: 100, Score: 1.0},
		{AccountID: "a", GroupID: "g", MessageID: "10", MessageTime: 100, Score: 1.0},
		{AccountID: "a", GroupID: "g", MessageID: "2", MessageTime: 200, Score: 1.0},
		{AccountID: "a", GroupID: "g", MessageID: "1", MessageTime: 50, Score: 2.0},
	}
	// Higher Score wins first; then newer MessageTime; then larger numeric MID ("10" > "9").
	if compareRankedCandidates(cands[3], cands[2]) >= 0 {
		t.Fatal("higher score must rank earlier")
	}
	if compareRankedCandidates(cands[2], cands[1]) >= 0 {
		t.Fatal("newer timestamp must rank earlier on equal score")
	}
	if compareRankedCandidates(cands[1], cands[0]) >= 0 {
		t.Fatalf("numeric MID 10 must rank before 9 (%s vs %s)", models.MessageIDOrderKey("10"), models.MessageIDOrderKey("9"))
	}

	// Search expression semantic info & fallback reasons.
	for _, tc := range []struct {
		query      string
		wantReason string
		wantTexts  []string
		wantFilter bool
	}{
		{`hello NOT world`, "complex_expression", nil, false},
		{`hello OR world`, "complex_expression", nil, false},
		{`from:alice`, "no_semantic_terms", nil, false},
		{`from:alice release plan`, "", []string{"release", "plan"}, true},
	} {
		expr, err := parseSearch(tc.query)
		if err != nil {
			t.Fatalf("parseSearch(%q) failed: %v", tc.query, err)
		}
		if got := expr.fallbackReason(); got != tc.wantReason {
			t.Errorf("parseSearch(%q).fallbackReason() = %q, want %q", tc.query, got, tc.wantReason)
		}
		if tc.wantReason == "" {
			var texts []string
			var hasFilter bool
			expr.collectSemanticInfo(&texts, &hasFilter)
			if strings.Join(texts, "|") != strings.Join(tc.wantTexts, "|") || hasFilter != tc.wantFilter {
				t.Errorf("collectSemanticInfo(%q) = (%v, %v), want (%v, %v)", tc.query, texts, hasFilter, tc.wantTexts, tc.wantFilter)
			}
		}
	}

	// Cursor mode vs non-cursor error behavior in executeSemanticMessages (including nil semantic / nil expr guards).
	nilSemSrv := &Server{}
	reqCursor := &request{Request: httptest.NewRequest("GET", "/api/v1/messages?q=hello", nil)}
	_, err := nilSemSrv.executeSemanticMessages(reqCursor, selection{}, "semantic", "k", false, "semantic", object{})
	var ae apiError
	if !errors.As(err, &ae) || ae.status != 503 || ae.code != "SEMANTIC_SEARCH_UNAVAILABLE" {
		t.Fatalf("expected 503 SEMANTIC_SEARCH_UNAVAILABLE when s.semantic is nil, got %v", err)
	}

	s := &Server{
		semantic: &semanticService{cfg: semantic.Config{Enabled: false}},
	}
	_, err = s.executeSemanticMessages(reqCursor, selection{}, "semantic", "k", false, "semantic", object{})
	if !errors.As(err, &ae) || ae.status != 503 || ae.code != "SEMANTIC_SEARCH_UNAVAILABLE" {
		t.Fatalf("expected 503 SEMANTIC_SEARCH_UNAVAILABLE in cursor mode when unconfigured, got %v", err)
	}

	exprOnlySender, _ := parseSearch("from:alice")
	sConfigured := &Server{
		semantic: &semanticService{
			cfg:      semantic.Config{Enabled: true, Dimensions: 2, MaxInputCharacters: 100},
			provider: &stubEmbeddingProvider{fn: func(context.Context, []string) ([][]float64, error) { return nil, errors.New("boom") }},
			cache:    map[string]queryCacheEntry{},
		},
	}
	_, err = sConfigured.executeSemanticMessages(reqCursor, selection{}, "semantic", "k", false, "semantic", object{})
	if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_CURSOR" {
		t.Fatalf("expected 400 INVALID_CURSOR for nil expr cursor, got %v", err)
	}
	_, err = sConfigured.executeSemanticMessages(reqCursor, selection{expr: exprOnlySender}, "semantic", "k", false, "semantic", object{})
	if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_CURSOR" {
		t.Fatalf("expected 400 INVALID_CURSOR for no_semantic_terms cursor, got %v", err)
	}
	exprComplex, _ := parseSearch("hello OR world")
	_, err = sConfigured.executeSemanticMessages(reqCursor, selection{expr: exprComplex}, "semantic", "k", false, "semantic", object{})
	if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_CURSOR" {
		t.Fatalf("expected 400 INVALID_CURSOR for complex_expression cursor, got %v", err)
	}
	exprSimple, _ := parseSearch("hello")
	_, err = sConfigured.executeSemanticMessages(reqCursor, selection{expr: exprSimple}, "semantic", "k", false, "semantic", object{})
	if !errors.As(err, &ae) || ae.status != 503 || ae.code != "SEMANTIC_SEARCH_UNAVAILABLE" {
		t.Fatalf("expected 503 SEMANTIC_SEARCH_UNAVAILABLE on provider error in cursor mode, got %v", err)
	}
}
