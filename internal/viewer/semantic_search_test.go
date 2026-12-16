package viewer

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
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
	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}
	renderClause := func(t *testing.T, e *expr, owner, account string, positive bool, users *userMatchLookup) (string, []any) {
		t.Helper()
		var rows []models.Message
		stmt := dryDB.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Where(e.conditionClauseWithUsers(dryDB, owner, account, positive, nil, users)).
			Find(&rows).Statement
		if stmt.Error != nil {
			t.Fatalf("renderClause error: %v", stmt.Error)
		}
		return stmt.SQL.String(), stmt.Vars
	}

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
	sql, _ := renderClause(t, e2, "owner-1", "", true, emptyLookup)
	if strings.Contains(sql, "u.screen_name") || strings.Contains(sql, "strpos") {
		t.Fatalf("unexpected users join or strpos in SQL: %s", sql)
	}

	matchedAccLookup := &userMatchLookup{
		account: "acc-1",
		byTerm:  map[string]resolvedUserMatch{"行情": {resolved: true, uids: []string{"u1", "u2"}}},
	}
	sql2, _ := renderClause(t, e2, "owner-1", "acc-1", true, matchedAccLookup)
	if !strings.Contains(sql2, "m.sender_uid = ANY(") || !strings.Contains(sql2, "::text[])") || strings.Contains(sql2, "strpos") {
		t.Fatalf("expected pre-resolved ANY predicate in 2-char SQL, got: %s", sql2)
	}

	matchedOwnerLookup := &userMatchLookup{
		account: "",
		byTerm:  map[string]resolvedUserMatch{"行情": {resolved: true, pairs: [][2]string{{"acc-1", "u1"}}}},
	}
	sql3, _ := renderClause(t, e2, "owner-1", "", true, matchedOwnerLookup)
	if !strings.Contains(sql3, "(m.account_id, m.sender_uid) IN") || strings.Contains(sql3, "u.screen_name") {
		t.Fatalf("expected owner-wide tuple IN predicate without u.screen_name, got: %s", sql3)
	}

	// Verify msgtype:weibo_status parses cleanly, emits message_types GIN predicate, and matches mediaType=14.
	wsExpr, err := parseSearch("msgtype:weibo_status")
	if err != nil {
		t.Fatalf("parseSearch(msgtype:weibo_status) failed: %v", err)
	}
	wsSQL, _ := renderClause(t, wsExpr, "owner-1", "acc-1", true, nil)
	if !strings.Contains(wsSQL, "m.message_types @> ARRAY['weibo_status']::text[]") || !strings.Contains(wsSQL, "m.message_types <> ARRAY['text']::text[]") {
		t.Fatalf("expected message_types GIN predicate for weibo_status, got: %s", wsSQL)
	}
	if strings.Contains(strings.ToUpper(wsSQL), "COALESCE(") {
		t.Fatalf("positive msgtype predicate must not wrap in COALESCE: %s", wsSQL)
	}
	if !wsExpr.hasIndexedFilter() {
		t.Fatal("expected hasIndexedFilter() == true for non-text msgtype")
	}
	if ok, _ := wsExpr.matches(object{"mediaType": 14}, true); !ok {
		t.Fatal("expected msgtype:weibo_status to match mediaType=14")
	}
	if ok, _ := wsExpr.matches(object{"mediaType": 1}, true); ok {
		t.Fatal("expected msgtype:weibo_status not to match mediaType=1")
	}

	// Verify NOT msgtype:system keeps negation clean without <> ARRAY['text']::text[], and hasPositiveMediaType respects negation.
	notSysExpr, err := parseSearch("NOT msgtype:system")
	if err != nil {
		t.Fatalf("parseSearch(NOT msgtype:system) failed: %v", err)
	}
	notSysSQL, _ := renderClause(t, notSysExpr, "owner-1", "acc-1", true, nil)
	if !strings.Contains(notSysSQL, "NOT ((m.message_types @> ARRAY['system']::text[]))") || strings.Contains(notSysSQL, "<> ARRAY['text']") {
		t.Fatalf("unexpected NOT msgtype:system SQL: %s", notSysSQL)
	}
	if notSysExpr.hasPositiveMediaType("system", "recall") {
		t.Fatal("expected NOT msgtype:system not to trigger hasPositiveMediaType")
	}
	posSysExpr, _ := parseSearch("比特币 AND msgtype:system")
	if !posSysExpr.hasPositiveMediaType("system", "recall") {
		t.Fatal("expected 比特币 AND msgtype:system to trigger hasPositiveMediaType")
	}

	// Verify nested NOT preserves COALESCE(..., false) null-safety even when negation parity flips back to positive.
	nestedNotExpr, err := parseSearch("NOT (alpha AND NOT beta)")
	if err != nil {
		t.Fatalf("parseSearch(NOT (alpha AND NOT beta)) failed: %v", err)
	}
	nestedNotSQL, _ := renderClause(t, nestedNotExpr, "owner-1", "acc-1", true, emptyLookup)
	if count := strings.Count(nestedNotSQL, "COALESCE("); count != 2 {
		t.Fatalf("expected both alpha and inner NOT beta branches wrapped in COALESCE(..., false), got %d in %s", count, nestedNotSQL)
	}

	realPacketRow := object{
		"mediaType": 13,
		"content":   "收到红包消息，请在手机上查看",
		"rawJson": map[string]any{
			"url_objects": []any{
				map[string]any{
					"url_ori": "http://t.cn/AXH9RXvz",
					"info": map[string]any{
						"url_long":    "https://weibo.com/p/2327026000215453318",
						"description": "@拾人牙慧的复读机的红包",
						"page_pic":    "https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png",
					},
				},
			},
		},
	}
	linkedShareRow := object{
		"mediaType": 13,
		"content":   "http://t.cn/AXXoty6s",
		"rawJson": map[string]any{
			"url_objects": []any{
				map[string]any{"url_ori": "http://t.cn/AXXoty6s", "object": map[string]any{"object_type": "collection"}},
			},
		},
	}
	// Verify Chinese msgtype aliases parse cleanly, emit expected SQL, and match rows.
	zhCases := []struct {
		query    string
		wantSQL  string
		matchRow object
		missRow  object
	}{
		{"msgtype:红包", "m.message_types @> ARRAY['red_envelope']::text[]", realPacketRow, linkedShareRow},
		{"msgtype:链接", "m.message_types @> ARRAY['link']::text[]", linkedShareRow, realPacketRow},
		{"msgtype:图片", "m.message_types @> ARRAY['image']::text[]", object{"mediaType": 1}, object{"mediaType": 10}},
		{"msgtype:语音", "m.message_types @> ARRAY['audio']::text[]", object{"mediaType": 4}, object{"mediaType": 1}},
		{"msgtype:微博", "m.message_types @> ARRAY['weibo_status']::text[]", object{"mediaType": 14}, object{"mediaType": 1}},
		{"msgtype:纯文本", "m.message_types @> ARRAY['text']::text[]", object{"mediaType": 0}, object{"mediaType": 1}},
		{"msgtype:系统", "m.message_types @> ARRAY['system']::text[]", object{"isSystem": true}, object{"isSystem": false}},
		{"msgtype:撤回消息", "m.message_types @> ARRAY['recall']::text[]", object{"isRecalled": true}, object{"messageType": 0}},
	}
	for _, tc := range zhCases {
		parsed, err := parseSearch(tc.query)
		if err != nil {
			t.Fatalf("parseSearch(%q) failed: %v", tc.query, err)
		}
		sqlStr, _ := renderClause(t, parsed, "owner-1", "acc-1", true, nil)
		if !strings.Contains(sqlStr, tc.wantSQL) {
			t.Fatalf("%s: expected SQL %q in %q", tc.query, tc.wantSQL, sqlStr)
		}
		if strings.Contains(strings.ToUpper(sqlStr), "COALESCE(") {
			t.Fatalf("%s: positive msgtype SQL must not contain COALESCE: %s", tc.query, sqlStr)
		}
		if ok, _ := parsed.matches(tc.matchRow, true); !ok {
			t.Fatalf("%s: expected match on %v", tc.query, tc.matchRow)
		}
		if ok, _ := parsed.matches(tc.missRow, true); ok {
			t.Fatalf("%s: expected miss on %v", tc.query, tc.missRow)
		}
	}
	txtExpr, _ := parseSearch("msgtype:text")
	if txtExpr.hasIndexedFilter() {
		t.Fatal("expected msgtype:text not to use non-text GIN fence")
	}
	if ok, _ := txtExpr.matches(object{"_messageTypes": []string{"text"}}, true); !ok {
		t.Fatal("expected _messageTypes fast path to match msgtype:text")
	}
}

func TestSingleCharPreResolvedUserMatchArgOrder(t *testing.T) {
	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}
	renderClause := func(t *testing.T, e *expr, owner, account string, positive bool, users *userMatchLookup) (string, []any) {
		t.Helper()
		var rows []models.Message
		stmt := dryDB.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Where(e.conditionClauseWithUsers(dryDB, owner, account, positive, nil, users)).
			Find(&rows).Statement
		if stmt.Error != nil {
			t.Fatalf("renderClause error: %v", stmt.Error)
		}
		return stmt.SQL.String(), stmt.Vars
	}
	assertArrayValuer := func(t *testing.T, v any, want string) {
		t.Helper()
		valuer, ok := v.(driver.Valuer)
		if !ok {
			t.Fatalf("expected driver.Valuer for array binding, got %T (%#v)", v, v)
		}
		got, err := valuer.Value()
		if err != nil {
			t.Fatalf("driver.Valuer.Value() failed: %v", err)
		}
		if got != want {
			t.Fatalf("array value = %#v, want %#v", got, want)
		}
	}

	e1, err := parseSearch("元")
	if err != nil {
		t.Fatal(err)
	}
	accLookup := &userMatchLookup{
		account: "8014516591",
		byTerm:  map[string]resolvedUserMatch{"元": {resolved: true, uids: []string{"u1", "u2"}}},
	}

	sqlStr, args := renderClause(t, e1, "owner-1", "8014516591", true, accLookup)
	if len(args) != 4 {
		t.Fatalf("expected 4 args, got %d (%#v); sql=%s", len(args), args, sqlStr)
	}
	for i := 0; i < 3; i++ {
		if args[i] != "%元%" {
			t.Fatalf("args[%d] = %#v, want %%元%%", i, args[i])
		}
	}
	assertArrayValuer(t, args[3], `{"u1","u2"}`)

	// Owner-wide mode (account == "") binds tuple IN after the 3 LIKE patterns.
	ownerLookup := &userMatchLookup{
		account: "",
		byTerm:  map[string]resolvedUserMatch{"元": {resolved: true, pairs: [][2]string{{"acc-1", "u1"}}}},
	}
	ownerSQL, ownerArgs := renderClause(t, e1, "owner-1", "", true, ownerLookup)
	if len(ownerArgs) != 5 || ownerArgs[3] != "acc-1" || ownerArgs[4] != "u1" {
		t.Fatalf("unexpected owner-wide sql/args: sql=%s args=%#v", ownerSQL, ownerArgs)
	}
	for i := 0; i < 3; i++ {
		if ownerArgs[i] != "%元%" {
			t.Fatalf("ownerArgs[%d] = %#v, want %%元%%", i, ownerArgs[i])
		}
	}

	// sender-only 1-char query (from:元) omits m.content and binds 2 LIKE patterns then array.
	senderExpr, err := parseSearch("from:元")
	if err != nil {
		t.Fatal(err)
	}
	senderSQL, senderArgs := renderClause(t, senderExpr, "owner-1", "8014516591", true, accLookup)
	if len(senderArgs) != 3 {
		t.Fatalf("unexpected from:元 sql/args: sql=%s args=%#v", senderSQL, senderArgs)
	}
	if senderArgs[0] != "%元%" || senderArgs[1] != "%元%" {
		t.Fatalf("senderArgs[:2] = %#v, want %%元%%", senderArgs[:2])
	}
	assertArrayValuer(t, senderArgs[2], `{"u1","u2"}`)

	// 0 resolved users omits u.screen_name/ANY and binds 3 LIKE patterns.
	zeroLookup := &userMatchLookup{
		account: "8014516591",
		byTerm:  map[string]resolvedUserMatch{"元": {resolved: true}},
	}
	zeroSQL, zeroArgs := renderClause(t, e1, "owner-1", "8014516591", true, zeroLookup)
	if strings.Contains(zeroSQL, "u.screen_name") || strings.Contains(zeroSQL, "ANY(") {
		t.Fatalf("unexpected u.screen_name/ANY in 0-user SQL: %s", zeroSQL)
	}
	if len(zeroArgs) != 3 {
		t.Fatalf("unexpected 0-user sql/args: sql=%s args=%#v", zeroSQL, zeroArgs)
	}

	// nil lookup falls back to u.screen_name LIKE with 4 patterns.
	nilSQL, nilArgs := renderClause(t, e1, "owner-1", "8014516591", true, nil)
	if !strings.Contains(nilSQL, "u.screen_name") || len(nilArgs) != 4 {
		t.Fatalf("unexpected nil-lookup sql/args: sql=%s args=%#v", nilSQL, nilArgs)
	}

	// Compile the full Call 1 expression through GORM DryRun to verify every $N::text[] binds a driver.Valuer.
	fullQ := "阿图因 OR AXHlKcEa OR 漏洞奖金 OR 闭源软件 OR BzU7g OR (r00t3r AND NOT 红包 AND NOT 元) OR 工作流 OR 挖洞 OR 挖漏洞"
	fullExpr, err := parseSearch(fullQ)
	if err != nil {
		t.Fatal(err)
	}
	fullLookup := &userMatchLookup{
		account: "8014516591",
		byTerm: map[string]resolvedUserMatch{
			"阿图因":  {resolved: true},
			"AXHlKcEa": {resolved: true},
			"漏洞奖金": {resolved: true},
			"闭源软件": {resolved: true},
			"BzU7g": {resolved: true},
			"r00t3r": {resolved: true, uids: []string{"u-rooter"}},
			"红包":   {resolved: true},
			"元":    {resolved: true, uids: []string{"u-yuan-1", "u-yuan-2"}},
			"工作流":  {resolved: true},
			"挖洞":   {resolved: true},
			"挖漏洞":  {resolved: true},
		},
	}
	inner := dryDB.Session(&gorm.Session{NewDB: true}).
		Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Where("a.owner_user_id = ? AND m.is_deleted = 0", "owner-1").
		Where(fullExpr.conditionClauseWithUsers(dryDB, "owner-1", "8014516591", true, nil, fullLookup)).
		Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS _ord_time, " + models.MessageIDOrder + " AS _ord_mid").
		Offset(0)
	var rows []candidateKey
	stmt := dryDB.Table("(?) AS c", inner).
		Select("c.account_id, c.group_id, c.message_id").
		Order("c._ord_time ASC, c._ord_mid ASC, c.message_id ASC").
		Limit(20).
		Find(&rows).Statement
	if stmt.Error != nil {
		t.Fatalf("dry-run statement error: %v", stmt.Error)
	}
	genSQL := stmt.SQL.String()
	reAny := regexp.MustCompile(`ANY\(\$(\d+)::text\[\]\)`)
	matches := reAny.FindAllStringSubmatch(genSQL, -1)
	if len(matches) != 2 {
		t.Fatalf("expected 2 ANY($N::text[]) placeholders in SQL, got %d: %s", len(matches), genSQL)
	}
	for _, m := range matches {
		var idx int
		if _, err := fmt.Sscanf(m[1], "%d", &idx); err != nil {
			t.Fatalf("parse placeholder index %q: %v", m[1], err)
		}
		if idx < 1 || idx > len(stmt.Vars) {
			t.Fatalf("placeholder $%d out of range (vars=%d)", idx, len(stmt.Vars))
		}
		if _, ok := stmt.Vars[idx-1].(driver.Valuer); !ok {
			t.Fatalf("placeholder $%d::text[] bound to %T (%#v), expected driver.Valuer", idx, stmt.Vars[idx-1], stmt.Vars[idx-1])
		}
	}
}

func TestConditionClauseWithUsersDryRun(t *testing.T) {
	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}

	assertDryRun := func(name, query, account string, lookup *userMatchLookup, wantSubstrs []string, wantNotSubstrs []string) {
		t.Helper()
		e, err := parseSearch(query)
		if err != nil {
			t.Fatalf("%s: parseSearch(%q): %v", name, query, err)
		}
		var scores []clause.Expr
		cond := e.conditionClauseWithUsers(dryDB, "owner-1", account, true, &scores, lookup)
		f := selection{
			owner:      "owner-1",
			accountID:  account,
			expr:       e,
			users:      lookup,
			extraConds: []clause.Expression{cond},
			scoreExpr:  combineScoreExprs(scores),
		}
		var rows []candidateKey
		stmt := f.stage1Query(dryDB, e.usesUsersTableWithLookup(account, lookup)).
			Select("m.account_id, m.group_id, m.message_id, ? AS _score", f.scoreClause()).
			Find(&rows).Statement
		if stmt.Error != nil {
			t.Fatalf("%s: dry-run error: %v", name, stmt.Error)
		}
		sqlStr := stmt.SQL.String()
		for _, want := range wantSubstrs {
			if !strings.Contains(sqlStr, want) {
				t.Fatalf("%s: expected SQL to contain %q\nsql=%s", name, want, sqlStr)
			}
		}
		for _, forbid := range wantNotSubstrs {
			if strings.Contains(sqlStr, forbid) {
				t.Fatalf("%s: unexpected %q in SQL\nsql=%s", name, forbid, sqlStr)
			}
		}
		// Ensure every $N placeholder refers to a bound var and every ANY($N::text[]) binds a driver.Valuer.
		maxIdx := 0
		for _, m := range regexp.MustCompile(`\$(\d+)`).FindAllStringSubmatch(sqlStr, -1) {
			var idx int
			if _, err := fmt.Sscanf(m[1], "%d", &idx); err != nil {
				t.Fatalf("%s: parse $%s: %v", name, m[1], err)
			}
			if idx > maxIdx {
				maxIdx = idx
			}
		}
		if maxIdx != len(stmt.Vars) {
			t.Fatalf("%s: max placeholder $%d != len(stmt.Vars) %d\nsql=%s\nvars=%#v", name, maxIdx, len(stmt.Vars), sqlStr, stmt.Vars)
		}
		for _, m := range regexp.MustCompile(`ANY\(\$(\d+)::text\[\]\)`).FindAllStringSubmatch(sqlStr, -1) {
			var idx int
			_, _ = fmt.Sscanf(m[1], "%d", &idx)
			if _, ok := stmt.Vars[idx-1].(driver.Valuer); !ok {
				t.Fatalf("%s: ANY($%d::text[]) bound to %T, expected driver.Valuer", name, idx, stmt.Vars[idx-1])
			}
		}
	}

	assertDryRun(
		"red_envelope",
		"msgtype:red_envelope",
		"acc-1",
		nil,
		[]string{"m.message_types @> ARRAY['red_envelope']::text[]", "m.message_types <> ARRAY['text']::text[]"},
		[]string{"COALESCE("},
	)

	assertDryRun(
		"not_system",
		"NOT msgtype:system",
		"acc-1",
		nil,
		[]string{"NOT ((m.message_types @> ARRAY['system']::text[]))"},
		[]string{"m.message_types <> ARRAY['text']::text[]"},
	)

	complexLookup := &userMatchLookup{
		account: "acc-1",
		byTerm: map[string]resolvedUserMatch{
			"alice":    {resolved: true, uids: []string{"u-alice"}},
			"100%_off": {resolved: true},
			"风险":       {resolved: true},
			"元":        {resolved: true, uids: []string{"u-yuan"}},
		},
	}
	assertDryRun(
		"complex_and_or_not_2char_3char_1char",
		`from:alice AND ("100%_off" OR msgtype:image) AND NOT 风险 AND 元`,
		"acc-1",
		complexLookup,
		[]string{
			"ANY($",
			"weibogroup_text_bigrams(m.content) @> ARRAY[",
			"m.message_types @> ARRAY['image']::text[]",
			"COALESCE((",
			"NOT (",
			"round((",
			" OR ((m.message_types @> ARRAY['image']::text[]",
		},
		nil,
	)

	// Verify boundary (with and without score) and owner-wide pair IN via DryRun.
	ownerLookup := &userMatchLookup{
		account: "",
		byTerm:  map[string]resolvedUserMatch{"元": {resolved: true, pairs: [][2]string{{"acc-1", "u1"}}}},
	}
	eOwner, err := parseSearch("元")
	if err != nil {
		t.Fatal(err)
	}
	var ownerScores []clause.Expr
	ownerCond := eOwner.conditionClauseWithUsers(dryDB, "owner-1", "", true, &ownerScores, ownerLookup)
	bf := selection{
		owner:      "owner-1",
		expr:       eOwner,
		users:      ownerLookup,
		extraConds: []clause.Expression{ownerCond},
		scoreExpr:  combineScoreExprs(ownerScores),
	}
	bf.boundary("<", 1700000000, "5001", "acc-1", "grp-1", 1.25)
	var bRows []candidateKey
	bStmt := bf.stage1Query(dryDB, false).
		Select("m.account_id, m.group_id, m.message_id, ? AS _score", bf.scoreClause()).
		Find(&bRows).Statement
	if bStmt.Error != nil {
		t.Fatalf("boundary dry-run error: %v", bStmt.Error)
	}
	bSQL := bStmt.SQL.String()
	if !strings.Contains(bSQL, "(m.account_id, m.sender_uid) IN (($") {
		t.Fatalf("expected tuple IN in owner-wide SQL, got: %s", bSQL)
	}
	if !strings.Contains(bSQL, "round((") {
		t.Fatalf("expected rounded score in boundary SQL, got: %s", bSQL)
	}
}

func TestP0TrashOwnershipAndGormZeroValuesDryRun(t *testing.T) {
	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}

	// 1. ownerAccountExistsSubq must qualify messages.account_id instead of inner accounts.account_id.
	var msgs []models.Message
	trashStmt := dryDB.Model(&models.Message{}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "is_deleted"}, Value: 1}).
		Where("EXISTS (?)", ownerAccountExistsSubq(dryDB, "owner-1", "messages.account_id")).
		Find(&msgs).Statement
	if trashStmt.Error != nil {
		t.Fatalf("trash stmt error: %v", trashStmt.Error)
	}
	if !strings.Contains(trashStmt.SQL.String(), "accounts.account_id = messages.account_id") {
		t.Fatalf("expected qualified messages.account_id in EXISTS subquery, got: %s", trashStmt.SQL.String())
	}

	assertInsertVar := func(t *testing.T, stmt *gorm.Statement, col string, want any) {
		t.Helper()
		sqlStr := stmt.SQL.String()
		open := strings.IndexByte(sqlStr, '(')
		closeIdx := strings.IndexByte(sqlStr, ')')
		if open < 0 || closeIdx <= open {
			t.Fatalf("unexpected INSERT SQL shape: %s", sqlStr)
		}
		cols := strings.Split(sqlStr[open+1:closeIdx], ",")
		found := -1
		for i, c := range cols {
			if strings.Trim(strings.TrimSpace(c), `"`) == col {
				found = i
				break
			}
		}
		if found < 0 || found >= len(stmt.Vars) {
			t.Fatalf("column %q not found (idx=%d, vars=%d) in SQL: %s", col, found, len(stmt.Vars), sqlStr)
		}
		if fmt.Sprintf("%#v", stmt.Vars[found]) != fmt.Sprintf("%#v", want) {
			t.Fatalf("column %q bound var = %#v (%T), want %#v (%T); SQL=%s", col, stmt.Vars[found], stmt.Vars[found], want, want, sqlStr)
		}
	}

	// 2. HistoryJob Create with explicit Select must emit zero RequestCount, RequestedPages, DurationSeconds (and nil DurationSeconds -> 0).
	zero := 0
	job := models.HistoryJob{
		AccountID:       "acc-1",
		GroupID:         "grp-1",
		Status:          "queued",
		JobKind:         "backfill",
		RequestCount:    0,
		RequestedPages:  0,
		IntervalSeconds: 6,
		DurationSeconds: &zero,
		CreatedAt:       100,
		UpdatedAt:       100,
	}
	jobStmt := dryDB.Select(
		"account_id", "group_id", "status", "job_kind",
		"request_count", "requested_pages", "interval_seconds", "duration_seconds",
		"created_at", "updated_at",
	).Clauses(clause.OnConflict{DoNothing: true}).Create(&job).Statement
	if jobStmt.Error != nil {
		t.Fatalf("history job insert stmt error: %v", jobStmt.Error)
	}
	assertInsertVar(t, jobStmt, "request_count", 0)
	assertInsertVar(t, jobStmt, "requested_pages", 0)
	var zeroIntPtr = &zero
	if jobStmt.Vars[7] == nil {
		t.Fatalf("expected non-nil duration_seconds bind var")
	}
	_ = zeroIntPtr
	if job.RequestCount != 0 || job.RequestedPages != 0 || job.DurationSeconds == nil || *job.DurationSeconds != 0 {
		t.Fatalf("HistoryJob mutated by Create: %+v", job)
	}

	jobNilDur := models.HistoryJob{
		AccountID:       "acc-1",
		GroupID:         "grp-1",
		Status:          "queued",
		JobKind:         "profile-sync",
		RequestCount:    0,
		RequestedPages:  1,
		IntervalSeconds: 86400,
		DurationSeconds: nil,
		CreatedAt:       100,
		UpdatedAt:       100,
	}
	jobNilStmt := dryDB.Select(
		"account_id", "group_id", "status", "job_kind",
		"request_count", "requested_pages", "interval_seconds", "duration_seconds",
		"created_at", "updated_at",
	).Create(&jobNilDur).Statement
	if jobNilStmt.Error != nil {
		t.Fatalf("history job nil duration stmt error: %v", jobNilStmt.Error)
	}
	assertInsertVar(t, jobNilStmt, "request_count", 0)
	assertInsertVar(t, jobNilStmt, "duration_seconds", int64(0))

	// 3. SpecialFollow Create with explicit Select must emit Enabled=false instead of skipping default:true.
	sf := models.SpecialFollow{
		OwnerUserID: "owner-1",
		UID:         "10001",
		Alias:       "test",
		Enabled:     false,
		CreatedAt:   100,
		UpdatedAt:   100,
	}
	sfStmt := dryDB.Select("owner_user_id", "uid", "alias", "enabled", "created_at", "updated_at").Create(&sf).Statement
	if sfStmt.Error != nil {
		t.Fatalf("special follow insert stmt error: %v", sfStmt.Error)
	}
	assertInsertVar(t, sfStmt, "enabled", false)
	if sf.Enabled {
		t.Fatalf("SpecialFollow.Enabled mutated to true after Create")
	}

	// 4. Flagged int models (Enabled/Tracked = 0) must persist 0 instead of default:1.
	acc := models.Account{AccountID: "a1", OwnerUserID: "o1", ProfileDir: "/tmp/p", Enabled: 0, UpdatedAt: 100}
	accStmt := dryDB.Select("account_id", "owner_user_id", "profile_dir", "enabled", "updated_at").Create(&acc).Statement
	if accStmt.Error != nil {
		t.Fatalf("account insert error: %v", accStmt.Error)
	}
	assertInsertVar(t, accStmt, "enabled", 0)
	if acc.Enabled != 0 {
		t.Fatalf("Account.Enabled mutated to %d", acc.Enabled)
	}

	grp := models.Group{AccountID: "a1", GroupID: "g1", Name: "g", Tracked: 0, UpdatedAt: 100}
	grpStmt := dryDB.Select("account_id", "group_id", "name", "tracked", "updated_at").Create(&grp).Statement
	if grpStmt.Error != nil {
		t.Fatalf("group insert error: %v", grpStmt.Error)
	}
	assertInsertVar(t, grpStmt, "tracked", 0)
	if grp.Tracked != 0 {
		t.Fatalf("Group.Tracked mutated to %d", grp.Tracked)
	}

	rule := models.MonitorRule{OwnerUserID: "o1", Platform: "telegram", Name: "r", Keywords: "[]", Enabled: 0, CreatedBy: "admin", CreatedAt: 100, UpdatedAt: 100}
	ruleStmt := dryDB.Select("owner_user_id", "platform", "name", "keywords", "enabled", "created_by", "created_at", "updated_at").Create(&rule).Statement
	if ruleStmt.Error != nil {
		t.Fatalf("rule insert error: %v", ruleStmt.Error)
	}
	assertInsertVar(t, ruleStmt, "enabled", 0)
	if rule.Enabled != 0 {
		t.Fatalf("MonitorRule.Enabled mutated to %d", rule.Enabled)
	}

	dest := models.MonitorRuleDestination{OwnerUserID: "o1", Platform: "telegram", RuleID: 1, TargetID: 2, Enabled: 0, CreatedAt: 100, UpdatedAt: 100}
	destStmt := dryDB.Select("owner_user_id", "platform", "rule_id", "target_id", "enabled", "created_at", "updated_at").Create(&dest).Statement
	if destStmt.Error != nil {
		t.Fatalf("dest insert error: %v", destStmt.Error)
	}
	assertInsertVar(t, destStmt, "enabled", 0)
	if dest.Enabled != 0 {
		t.Fatalf("MonitorRuleDestination.Enabled mutated to %d", dest.Enabled)
	}

	pt := models.PushTarget{OwnerUserID: "o1", Platform: "telegram", ChannelConfigID: 1, ChatID: "c", Enabled: 0, CreatedAt: 100, UpdatedAt: 100}
	ptStmt := dryDB.Select("owner_user_id", "platform", "channel_config_id", "chat_id", "enabled", "created_at", "updated_at").Create(&pt).Statement
	if ptStmt.Error != nil {
		t.Fatalf("push target insert error: %v", ptStmt.Error)
	}
	assertInsertVar(t, ptStmt, "enabled", 0)
	if pt.Enabled != 0 {
		t.Fatalf("PushTarget.Enabled mutated to %d", pt.Enabled)
	}

	prof := models.LLMSavedProfile{ID: "p1", Name: "n", Provider: "openai", Enabled: 0, BaseURL: "https://example.com", Model: "m", APIKey: "k", CreatedAt: 100, UpdatedAt: 100}
	profStmt := dryDB.Select("id", "name", "provider", "enabled", "base_url", "model", "api_key", "created_at", "updated_at").Create(&prof).Statement
	if profStmt.Error != nil {
		t.Fatalf("llm profile insert error: %v", profStmt.Error)
	}
	assertInsertVar(t, profStmt, "enabled", 0)
	if prof.Enabled != 0 {
		t.Fatalf("LLMSavedProfile.Enabled mutated to %d", prof.Enabled)
	}
}

func TestParsePositiveInt32AnyValidation(t *testing.T) {
	valid := []any{1, int32(42), int64(2147483647), float64(7), json.Number("123"), " 99 "}
	for _, v := range valid {
		if n, ok := parsePositiveInt32Any(v); !ok || n < 1 {
			t.Fatalf("parsePositiveInt32Any(%#v) = (%d, %v), want valid positive int32", v, n, ok)
		}
	}
	invalid := []any{nil, 0, -1, int64(2147483648), float64(1.5), float64(2147483648), "abc", "1.5", "2147483648", "", true}
	for _, v := range invalid {
		if n, ok := parsePositiveInt32Any(v); ok {
			t.Fatalf("parsePositiveInt32Any(%#v) = (%d, true), want invalid", v, n)
		}
	}
}
