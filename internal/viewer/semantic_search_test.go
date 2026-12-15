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
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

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

func TestSemanticQueryCacheTrueLRUAndNormalization(t *testing.T) {
	var calls atomic.Int32
	stub := &stubEmbeddingProvider{
		fn: func(_ context.Context, inputs []string) ([][]float64, error) {
			calls.Add(1)
			return [][]float64{{1, 2, 3}}, nil
		},
	}
	svc := &semanticService{
		cfg:      semantic.Config{Dimensions: 3, MaxInputCharacters: 100},
		provider: stub,
		cache:    map[string]queryCacheEntry{},
	}

	if _, cached, err := svc.embedQueryWithMeta(context.Background(), "alpha  query"); err != nil || cached {
		t.Fatalf("first embed failed: cached=%v err=%v", cached, err)
	}
	// Normalized whitespace must hit cache.
	if _, cached, err := svc.embedQueryWithMeta(context.Background(), "  alpha\tquery "); err != nil || !cached {
		t.Fatalf("normalized query should hit cache: cached=%v err=%v", cached, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 provider call, got %d", calls.Load())
	}

	// Insert beta, then refresh alpha so beta becomes least-recently-used.
	if _, _, err := svc.embedQueryWithMeta(context.Background(), "beta"); err != nil {
		t.Fatal(err)
	}
	if _, cached, err := svc.embedQueryWithMeta(context.Background(), "alpha query"); err != nil || !cached {
		t.Fatalf("expected alpha refresh hit: cached=%v err=%v", cached, err)
	}
	for i := 0; i < semanticQueryCacheLimit-1; i++ {
		if _, _, err := svc.embedQueryWithMeta(context.Background(), fmt.Sprintf("fill-%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	svc.mu.Lock()
	_, alphaKept := svc.cache["alpha query"]
	_, betaKept := svc.cache["beta"]
	cacheLen := len(svc.cache)
	svc.mu.Unlock()
	if cacheLen != semanticQueryCacheLimit || !alphaKept || betaKept {
		t.Fatalf("expected true LRU eviction (alpha kept, beta evicted): len=%d alpha=%v beta=%v", cacheLen, alphaKept, betaKept)
	}
}

func TestSemanticQuerySingleflightAndCancellation(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	var providerCanceled atomic.Bool
	stub := &stubEmbeddingProvider{
		fn: func(ctx context.Context, inputs []string) ([][]float64, error) {
			calls.Add(1)
			close(started)
			select {
			case <-release:
				return [][]float64{{1, 0, 0}}, nil
			case <-ctx.Done():
				providerCanceled.Store(true)
				return nil, ctx.Err()
			}
		},
	}
	svc := &semanticService{
		cfg:      semantic.Config{Dimensions: 3, MaxInputCharacters: 100},
		provider: stub,
		cache:    map[string]queryCacheEntry{},
	}

	// Two concurrent callers: first cancels, second still gets result without canceling provider.
	ctx1, cancel1 := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(2)
	var err1, err2 error
	var vec2 []float64
	go func() {
		defer wg.Done()
		_, _, err1 = svc.embedQueryWithMeta(ctx1, "shared-query")
	}()
	<-started
	go func() {
		defer wg.Done()
		vec2, _, err2 = svc.embedQueryWithMeta(context.Background(), "shared-query")
	}()
	// Wait until waiter #2 joins inflight.
	for i := 0; i < 100; i++ {
		svc.mu.Lock()
		c := svc.inflight["shared-query"]
		w := 0
		if c != nil {
			w = c.waiters
		}
		svc.mu.Unlock()
		if w >= 2 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	cancel1()
	time.Sleep(10 * time.Millisecond)
	if providerCanceled.Load() {
		t.Fatal("provider context must stay alive while another waiter is attached")
	}
	close(release)
	wg.Wait()
	if !errors.Is(err1, context.Canceled) {
		t.Fatalf("caller 1 expected context.Canceled, got %v", err1)
	}
	if err2 != nil || len(vec2) != 3 {
		t.Fatalf("caller 2 expected embedding, got vec=%v err=%v", vec2, err2)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected singleflight to invoke provider once, got %d", calls.Load())
	}

	// Single caller abort must cancel provider immediately and executeSemanticMessages must not fall back.
	started2 := make(chan struct{})
	canceled2 := make(chan struct{})
	stub2 := &stubEmbeddingProvider{
		fn: func(ctx context.Context, _ []string) ([][]float64, error) {
			close(started2)
			<-ctx.Done()
			close(canceled2)
			return nil, ctx.Err()
		},
	}
	srv := &Server{
		semantic: &semanticService{
			cfg:      semantic.Config{Enabled: true, Dimensions: 3, MaxInputCharacters: 100},
			provider: stub2,
			cache:    map[string]queryCacheEntry{},
		},
	}
	abortCtx, abortCancel := context.WithCancel(context.Background())
	req := &request{Request: httptest.NewRequest("GET", "/api/ui/messages?q=hello", nil).WithContext(abortCtx)}
	exprSimple, _ := parseSearch("hello")
	done := make(chan error, 1)
	go func() {
		_, err := srv.executeSemanticMessages(req, selection{expr: exprSimple}, "semantic", "k", false, "", nil)
		done <- err
	}()
	<-started2
	abortCancel()
	select {
	case <-canceled2:
	case <-time.After(time.Second):
		t.Fatal("expected single caller abort to cancel provider context")
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected executeSemanticMessages to return context.Canceled without fallback, got %v", err)
	}

	// Singleflight cancel race regression: when the last waiter cancels, a new caller
	// arriving BEFORE the canceled provider goroutine finishes must start a fresh call
	// and succeed rather than joining the already-canceled call.
	firstStarted := make(chan struct{})
	firstCanExit := make(chan struct{})
	var callNum atomic.Int32
	stub3 := &stubEmbeddingProvider{
		fn: func(ctx context.Context, _ []string) ([][]float64, error) {
			n := callNum.Add(1)
			if n == 1 {
				close(firstStarted)
				<-ctx.Done()
				<-firstCanExit // simulate slow teardown after ctx cancel
				return nil, ctx.Err()
			}
			return [][]float64{{0.6, 0.8, 0}}, nil
		},
	}
	svc3 := &semanticService{
		cfg:      semantic.Config{Dimensions: 3, MaxInputCharacters: 100},
		provider: stub3,
		cache:    map[string]queryCacheEntry{},
	}
	c1Ctx, c1Cancel := context.WithCancel(context.Background())
	c1Done := make(chan error, 1)
	go func() {
		_, _, err := svc3.embedQueryWithMeta(c1Ctx, "race-query")
		c1Done <- err
	}()
	<-firstStarted
	c1Cancel()
	if err := <-c1Done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected c1 context.Canceled, got %v", err)
	}
	// First goroutine is STILL blocked on firstCanExit; caller 2 must succeed independently!
	vecFresh, _, errFresh := svc3.embedQueryWithMeta(context.Background(), "race-query")
	close(firstCanExit)
	if errFresh != nil || len(vecFresh) != 3 {
		t.Fatalf("caller 2 after cancel race should succeed, got vec=%v err=%v", vecFresh, errFresh)
	}
	if callNum.Load() != 2 {
		t.Fatalf("expected 2 provider invocations, got %d", callNum.Load())
	}
}

func TestClassifyEmbeddingErrorAndCaches(t *testing.T) {
	if got := classifyEmbeddingError(context.DeadlineExceeded); got != "timeout" {
		t.Fatalf("got %q, want timeout", got)
	}
	if got := classifyEmbeddingError(errors.New("embedding API returned HTTP 429: rate limit exceeded")); got != "rate_limited" {
		t.Fatalf("got %q, want rate_limited", got)
	}
	if got := classifyEmbeddingError(errors.New("embedding API returned HTTP 401: invalid api key")); got != "auth_error" {
		t.Fatalf("got %q, want auth_error", got)
	}
	if got := classifyEmbeddingError(errors.New("dial tcp 127.0.0.1:443: connection refused")); got != "network_error" {
		t.Fatalf("got %q, want network_error", got)
	}
	if got := classifyEmbeddingError(errors.New("unexpected failure")); got != "" {
		t.Fatalf("got %q, want empty", got)
	}

	svc := &semanticService{cfg: semantic.Config{Enabled: true, Model: "m1"}}
	if _, ok := svc.cachedCoverage("owner-1"); ok {
		t.Fatal("expected cold status cache miss")
	}
	svc.mu.Lock()
	svc.statusCache = map[string]cachedSemanticCounts{
		"owner-1\x00m1": {coverage: 0.75, expiresAt: time.Now().Add(time.Minute)},
	}
	svc.mu.Unlock()
	if cov, ok := svc.cachedCoverage("owner-1"); !ok || cov != 0.75 {
		t.Fatalf("expected warm coverage 0.75, got (%v, %v)", cov, ok)
	}
	svc.invalidateStatus("owner-1")
	if _, ok := svc.cachedCoverage("owner-1"); ok {
		t.Fatal("expected miss after invalidateStatus")
	}

	rk := rankCacheKey{owner: "o1", filterKey: "f1", model: "m1", filterUpdatedAt: 10, candidateLimit: 200}
	svc.putRankedCache(rk, cachedRankedResults{
		ranked:         []rankedCandidate{{MessageID: "1", Score: 0.9}},
		semCount:       1,
		candidateLimit: 200,
	})
	if got, ok := svc.getRankedCache(rk); !ok || len(got.ranked) != 1 || got.ranked[0].MessageID != "1" {
		t.Fatalf("ranked cache hit failed: %+v ok=%v", got, ok)
	}
	// Different candidateLimit must miss rankedCache.
	rkLarger := rankCacheKey{owner: "o1", filterKey: "f1", model: "m1", filterUpdatedAt: 10, candidateLimit: 500}
	if _, ok := svc.getRankedCache(rkLarger); ok {
		t.Fatal("expected rankedCache miss for larger candidateLimit")
	}
	svc.clearCache()
	if _, ok := svc.getRankedCache(rk); ok {
		t.Fatal("expected ranked cache cleared by clearCache")
	}
}

func TestSearchPresentationSnippetHighlightsAndSurrogateSafety(t *testing.T) {
	expr, err := parseSearch("行情")
	if err != nil {
		t.Fatal(err)
	}
	// Long content with emojis (UTF-16 surrogate pairs) straddling slice boundaries.
	prefix := strings.Repeat("a", 239) + "😀" + strings.Repeat("b", 100)
	content := prefix + "今日行情突破" + strings.Repeat("😀", 150)
	row := object{"content": content, "senderName": "测试", "senderUid": "123"}

	pres := expr.presentation(row, 3.5)
	if pres["matchSource"] != "lexical" {
		t.Fatalf("matchSource=%v, want lexical", pres["matchSource"])
	}
	snip, _ := pres["snippet"].(string)
	if !strings.HasPrefix(snip, "…") || !strings.HasSuffix(snip, "…") {
		t.Fatalf("expected ellipsized snippet, got %q", snip)
	}
	if strings.ContainsRune(snip, '\uFFFD') {
		t.Fatalf("snippet split a UTF-16 surrogate pair: %q", snip)
	}
	snipHits, ok := pres["snippetHighlights"].([]snippetHighlight)
	if !ok || len(snipHits) != 1 {
		t.Fatalf("expected 1 snippetHighlight, got %#v", pres["snippetHighlights"])
	}
	snipU16 := utf16.Encode([]rune(snip))
	extracted := string(utf16.Decode(snipU16[snipHits[0].Start:snipHits[0].End]))
	if extracted != "行情" {
		t.Fatalf("snippetHighlight slice = %q, want %q", extracted, "行情")
	}

	// Verify leading emoji boundary truncation (no content match -> slices 0..239) never produces U+FFFD.
	senderExpr, _ := parseSearch("from:测试")
	emojiBorder := strings.Repeat("x", 238) + "😀" + strings.Repeat("y", 50)
	pres2 := senderExpr.presentation(object{"content": emojiBorder, "senderName": "测试", "senderUid": "123"}, 2.0)
	if s2, _ := pres2["snippet"].(string); strings.ContainsRune(s2, '\uFFFD') {
		t.Fatalf("boundary slice split surrogate pair: %q", s2)
	}
}

func TestPreResolvedUserMatchesSQLAndPacketMedia(t *testing.T) {
	e2, err := parseSearch("行情")
	if err != nil {
		t.Fatal(err)
	}
	emptyLookup := &userMatchLookup{
		account: "",
		byTerm:  map[string]resolvedUserMatch{"行情": {resolved: true}},
	}
	if e2.usesUsersTableWithLookup("", emptyLookup) {
		t.Fatal("resolved 0-user lookup should allow dropping LEFT JOIN users even owner-wide")
	}
	var args bindings
	sql := e2.conditionGormWithUsers(nil, &args, "owner-1", "", true, nil, nil, emptyLookup)
	if strings.Contains(sql, "u.screen_name") || strings.Contains(sql, "strpos") {
		t.Fatalf("unexpected users join or strpos in SQL: %s", sql)
	}

	matchedAccLookup := &userMatchLookup{
		account: "acc-1",
		byTerm:  map[string]resolvedUserMatch{"行情": {resolved: true, uids: []string{"u1", "u2"}}},
	}
	var args2 bindings
	sql2 := e2.conditionGormWithUsers(nil, &args2, "owner-1", "acc-1", true, nil, nil, matchedAccLookup)
	if !strings.Contains(sql2, "m.sender_uid = ANY(?::text[])") || strings.Contains(sql2, "strpos") {
		t.Fatalf("expected pre-resolved ANY predicate in 2-char SQL, got: %s", sql2)
	}

	matchedOwnerLookup := &userMatchLookup{
		account: "",
		byTerm:  map[string]resolvedUserMatch{"行情": {resolved: true, pairs: [][2]string{{"acc-1", "u1"}}}},
	}
	var args3 bindings
	sql3 := e2.conditionGormWithUsers(nil, &args3, "owner-1", "", true, nil, nil, matchedOwnerLookup)
	if !strings.Contains(sql3, "(m.account_id, m.sender_uid) IN ?") || strings.Contains(sql3, "u.screen_name") {
		t.Fatalf("expected owner-wide tuple IN predicate without u.screen_name, got: %s", sql3)
	}

	pktExpr, _ := parseSearch("msgtype:hongbao AND 比特币")
	if !pktExpr.hasPacketMedia() {
		t.Fatal("expected hasPacketMedia() == true for msgtype:hongbao")
	}
	if e2.hasPacketMedia() {
		t.Fatal("expected hasPacketMedia() == false for plain text search")
	}

	// Verify msgtype:weibo_status parses cleanly, emits m.media_type=14, and matches mediaType=14.
	wsExpr, err := parseSearch("msgtype:weibo_status")
	if err != nil {
		t.Fatalf("parseSearch(msgtype:weibo_status) failed: %v", err)
	}
	var wsArgs bindings
	wsSQL := wsExpr.conditionGormWithUsers(nil, &wsArgs, "owner-1", "acc-1", true, nil, nil, nil)
	if !strings.Contains(wsSQL, "m.media_type=14") {
		t.Fatalf("expected m.media_type=14 in SQL, got: %s", wsSQL)
	}
	if ok, _ := wsExpr.matches(object{"mediaType": 14}, true); !ok {
		t.Fatal("expected msgtype:weibo_status to match mediaType=14")
	}
	if ok, _ := wsExpr.matches(object{"mediaType": 1}, true); ok {
		t.Fatal("expected msgtype:weibo_status not to match mediaType=1")
	}

	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}
	// Verify Chinese msgtype aliases parse cleanly, emit expected SQL/flags, and match rows.
	zhCases := []struct {
		query    string
		wantSQL  string
		wantPkt  bool
		matchRow object
		missRow  object
	}{
		{"msgtype:红包", "m.media_type = 13", true, object{"mediaType": 13, "rawJson": map[string]any{"red_envelope": map[string]any{"id": "1"}}}, object{"mediaType": 1}},
		{"msgtype:图片", "m.media_type=1", false, object{"mediaType": 1}, object{"mediaType": 10}},
		{"msgtype:语音", "m.media_type = 4", false, object{"mediaType": 4}, object{"mediaType": 1}},
		{"msgtype:微博", "m.media_type=14", false, object{"mediaType": 14}, object{"mediaType": 1}},
		{"msgtype:纯文本", "coalesce(m.media_type,0)=0", false, object{"mediaType": 0}, object{"mediaType": 1}},
		{"msgtype:系统", "m.is_system=1", false, object{"isSystem": true}, object{"isSystem": false}},
		{"msgtype:撤回消息", "m.message_type=344", false, object{"messageType": 344}, object{"messageType": 0}},
	}
	for _, tc := range zhCases {
		parsed, err := parseSearch(tc.query)
		if err != nil {
			t.Fatalf("parseSearch(%q) failed: %v", tc.query, err)
		}
		if parsed.hasPacketMedia() != tc.wantPkt {
			t.Fatalf("%s: hasPacketMedia=%v, want %v", tc.query, parsed.hasPacketMedia(), tc.wantPkt)
		}
		var b bindings
		sqlStr := parsed.conditionGormWithUsers(dryDB, &b, "owner-1", "acc-1", true, nil, nil, nil)
		if !strings.Contains(sqlStr, tc.wantSQL) {
			t.Fatalf("%s: expected SQL %q in %q", tc.query, tc.wantSQL, sqlStr)
		}
		if ok, _ := parsed.matches(tc.matchRow, true); !ok {
			t.Fatalf("%s: expected match on %v", tc.query, tc.matchRow)
		}
		if ok, _ := parsed.matches(tc.missRow, true); ok {
			t.Fatalf("%s: expected miss on %v", tc.query, tc.missRow)
		}
	}
}
