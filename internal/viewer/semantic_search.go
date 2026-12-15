package viewer

import (
	"container/list"
	"context"
	"database/sql"
	"errors"
	"log"
	"math"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/semantic"
)

const (
	semanticRRFK            = 60.0
	semanticQueryCacheLimit = 500
	semanticQueryCacheTTL   = 15 * time.Minute
	semanticStatusCacheTTL  = 15 * time.Second
	semanticRankCacheLimit  = 64
	semanticRankCacheTTL    = 45 * time.Second
)

var sqlTxReadOnly = sql.TxOptions{ReadOnly: true}

type queryCacheEntry struct {
	embedding []float64
	expiresAt time.Time
	elem      *list.Element
}

type embedCall struct {
	done      chan struct{}
	cancel    context.CancelFunc
	waiters   int
	embedding []float64
	err       error
}

type semanticStatusCounts struct {
	Eligible int `gorm:"column:eligible"`
	Ready    int `gorm:"column:ready"`
	Pending  int `gorm:"column:pending"`
	Failed   int `gorm:"column:failed"`
}

type cachedSemanticCounts struct {
	counts    semanticStatusCounts
	coverage  float64
	expiresAt time.Time
}

type statusCall struct {
	done   chan struct{}
	counts semanticStatusCounts
	err    error
}

type rankCacheKey struct {
	owner           string
	filterKey       string
	model           string
	filterUpdatedAt int64
	candidateLimit  int
}

type cachedRankedResults struct {
	ranked         []rankedCandidate
	semCount       int
	lexCount       int
	candidateLimit int
	truncated      bool
	expiresAt      time.Time
	elem           *list.Element
}

type semanticService struct {
	server   *Server
	cfg      semantic.Config
	indexer  *semantic.Indexer
	provider semantic.EmbeddingProvider

	mu               sync.Mutex
	cache            map[string]queryCacheEntry
	cacheLRU         *list.List
	inflight         map[string]*embedCall
	statusCache      map[string]cachedSemanticCounts
	statusInflight   map[string]*statusCall
	rankCache        map[rankCacheKey]cachedRankedResults
	rankLRU          *list.List
	lastRunAt        *int64
	lastIndexedCount int
	lastError        *string

	// 0 = unknown, 1 = iterative_scan + ef_search supported, 2 = ef_search only, 3 = neither supported
	hnswIterSupport atomic.Int32

	stopLoop context.CancelFunc
	loopDone chan struct{}
}

func newSemanticService(s *Server) *semanticService {
	sc := semantic.Config{
		Enabled:            s.cfg.SemanticSearch.Enabled,
		BaseURL:            s.cfg.SemanticSearch.BaseURL,
		APIKey:             s.cfg.SemanticSearch.APIKey,
		Model:              s.cfg.SemanticSearch.Model,
		Dimensions:         s.cfg.SemanticSearch.Dimensions,
		BatchSize:          s.cfg.SemanticSearch.BatchSize,
		ReconcileLimit:     s.cfg.SemanticSearch.ReconcileLimit,
		PollIntervalMs:     s.cfg.SemanticSearch.PollIntervalMS,
		RequestTimeoutMs:   s.cfg.SemanticSearch.RequestTimeoutMS,
		MaxInputCharacters: s.cfg.SemanticSearch.MaxInputCharacters,
	}
	var provider semantic.EmbeddingProvider
	if sc.Enabled && strings.TrimSpace(sc.APIKey) != "" {
		provider = semantic.NewOpenAIEmbeddingClient(sc)
	}
	var indexer *semantic.Indexer
	if s.orm != nil {
		indexer = semantic.NewIndexer(s.orm, sc, provider)
	}
	svc := &semanticService{
		server:      s,
		cfg:         sc,
		indexer:     indexer,
		provider:    provider,
		cache:       map[string]queryCacheEntry{},
		cacheLRU:    list.New(),
		inflight:    map[string]*embedCall{},
		statusCache: map[string]cachedSemanticCounts{},
		rankCache:   map[rankCacheKey]cachedRankedResults{},
		rankLRU:     list.New(),
	}
	// Single-scheduler invariant: only start the local background indexer loop when
	// worker.sock is NOT configured and semantic search is enabled.
	if s.workerRPC == nil && indexer != nil && indexer.IsActive() {
		ctx, cancel := context.WithCancel(context.Background())
		svc.stopLoop = cancel
		svc.loopDone = make(chan struct{})
		go func() {
			defer close(svc.loopDone)
			indexer.RunLoop(ctx)
		}()
	}
	return svc
}

func (svc *semanticService) Close() {
	if svc == nil || svc.stopLoop == nil {
		return
	}
	svc.stopLoop()
	<-svc.loopDone
}

func (svc *semanticService) clearCache() {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	svc.cache = map[string]queryCacheEntry{}
	svc.cacheLRU = list.New()
	svc.statusCache = map[string]cachedSemanticCounts{}
	svc.rankCache = map[rankCacheKey]cachedRankedResults{}
	svc.rankLRU = list.New()
}

func (svc *semanticService) invalidateStatus(ownerUserID string) {
	if svc == nil {
		return
	}
	svc.mu.Lock()
	if svc.statusCache != nil {
		delete(svc.statusCache, ownerUserID+"\x00"+svc.cfg.Model)
	}
	svc.mu.Unlock()
}

func (svc *semanticService) cachedCoverage(ownerUserID string) (float64, bool) {
	if svc == nil || !svc.cfg.Enabled || ownerUserID == "" {
		return 0, false
	}
	key := ownerUserID + "\x00" + svc.cfg.Model
	now := time.Now()
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if svc.statusCache == nil {
		return 0, false
	}
	entry, ok := svc.statusCache[key]
	if !ok || !entry.expiresAt.After(now) {
		return 0, false
	}
	return entry.coverage, true
}

func normalizeQueryCacheKey(text string, maxChars int) string {
	norm := strings.Join(strings.Fields(text), " ")
	if maxChars > 0 {
		norm = bounded(norm, maxChars)
	}
	return norm
}

func (svc *semanticService) embedQuery(ctx context.Context, text string) ([]float64, error) {
	vec, _, err := svc.embedQueryWithMeta(ctx, text)
	return vec, err
}

func (svc *semanticService) embedQueryWithMeta(ctx context.Context, text string) ([]float64, bool, error) {
	if svc.provider == nil {
		return nil, false, errors.New("semantic search is not configured")
	}
	key := normalizeQueryCacheKey(text, svc.cfg.MaxInputCharacters)
	if key == "" {
		key = bounded(text, svc.cfg.MaxInputCharacters)
	}

	now := time.Now()
	svc.mu.Lock()
	if svc.cache == nil {
		svc.cache = map[string]queryCacheEntry{}
	}
	if svc.cacheLRU == nil {
		svc.cacheLRU = list.New()
	}
	if entry, ok := svc.cache[key]; ok {
		if entry.expiresAt.After(now) {
			if entry.elem != nil {
				svc.cacheLRU.MoveToBack(entry.elem)
			}
			svc.mu.Unlock()
			return entry.embedding, true, nil
		}
		if entry.elem != nil {
			svc.cacheLRU.Remove(entry.elem)
		}
		delete(svc.cache, key)
	}

	if svc.inflight == nil {
		svc.inflight = map[string]*embedCall{}
	}
	call, joined := svc.inflight[key]
	if joined {
		call.waiters++
		svc.mu.Unlock()
	} else {
		callCtx, callCancel := context.WithCancel(context.Background())
		call = &embedCall{
			done:    make(chan struct{}),
			cancel:  callCancel,
			waiters: 1,
		}
		svc.inflight[key] = call
		svc.mu.Unlock()

		go func() {
			defer callCancel()
			vecs, err := svc.provider.Embed(callCtx, []string{key})
			var vec []float64
			if err == nil {
				if len(vecs) == 0 {
					err = errors.New("embedding provider returned empty result")
				} else {
					vec, err = semantic.ValidateEmbedding(vecs[0], svc.cfg.Dimensions)
				}
			}

			svc.mu.Lock()
			call.embedding = vec
			call.err = err
			if svc.inflight[key] == call {
				delete(svc.inflight, key)
			}
			if err == nil {
				if svc.cache == nil {
					svc.cache = map[string]queryCacheEntry{}
				}
				if svc.cacheLRU == nil {
					svc.cacheLRU = list.New()
				}
				if existing, exists := svc.cache[key]; exists && existing.elem != nil {
					svc.cacheLRU.MoveToBack(existing.elem)
					svc.cache[key] = queryCacheEntry{
						embedding: vec,
						expiresAt: time.Now().Add(semanticQueryCacheTTL),
						elem:      existing.elem,
					}
				} else {
					elem := svc.cacheLRU.PushBack(key)
					svc.cache[key] = queryCacheEntry{
						embedding: vec,
						expiresAt: time.Now().Add(semanticQueryCacheTTL),
						elem:      elem,
					}
				}
				for svc.cacheLRU.Len() > semanticQueryCacheLimit {
					front := svc.cacheLRU.Front()
					if front == nil {
						break
					}
					svc.cacheLRU.Remove(front)
					if oldestKey, ok := front.Value.(string); ok {
						delete(svc.cache, oldestKey)
					}
				}
			}
			close(call.done)
			svc.mu.Unlock()
		}()
	}

	select {
	case <-call.done:
		return call.embedding, false, call.err
	case <-ctx.Done():
		svc.mu.Lock()
		call.waiters--
		if call.waiters <= 0 {
			if svc.inflight[key] == call {
				delete(svc.inflight, key)
			}
			call.cancel()
		}
		svc.mu.Unlock()
		return nil, false, ctx.Err()
	}
}

func (svc *semanticService) getRankedCache(key rankCacheKey) (cachedRankedResults, bool) {
	if svc == nil {
		return cachedRankedResults{}, false
	}
	now := time.Now()
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if svc.rankCache == nil {
		return cachedRankedResults{}, false
	}
	entry, ok := svc.rankCache[key]
	if !ok {
		return cachedRankedResults{}, false
	}
	if !entry.expiresAt.After(now) {
		if entry.elem != nil && svc.rankLRU != nil {
			svc.rankLRU.Remove(entry.elem)
		}
		delete(svc.rankCache, key)
		return cachedRankedResults{}, false
	}
	if entry.elem != nil && svc.rankLRU != nil {
		svc.rankLRU.MoveToBack(entry.elem)
	}
	return entry, true
}

func (svc *semanticService) putRankedCache(key rankCacheKey, val cachedRankedResults) {
	if svc == nil {
		return
	}
	val.expiresAt = time.Now().Add(semanticRankCacheTTL)
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if svc.rankCache == nil {
		svc.rankCache = map[rankCacheKey]cachedRankedResults{}
	}
	if svc.rankLRU == nil {
		svc.rankLRU = list.New()
	}
	if existing, ok := svc.rankCache[key]; ok && existing.elem != nil {
		svc.rankLRU.MoveToBack(existing.elem)
		val.elem = existing.elem
		svc.rankCache[key] = val
		return
	}
	val.elem = svc.rankLRU.PushBack(key)
	svc.rankCache[key] = val
	for svc.rankLRU.Len() > semanticRankCacheLimit {
		front := svc.rankLRU.Front()
		if front == nil {
			break
		}
		svc.rankLRU.Remove(front)
		if oldestKey, ok := front.Value.(rankCacheKey); ok {
			delete(svc.rankCache, oldestKey)
		}
	}
}

func classifyEmbeddingError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	var ne net.Error
	if errors.As(err, &ne) {
		if ne.Timeout() {
			return "timeout"
		}
		return "network_error"
	}
	low := strings.ToLower(err.Error())
	switch {
	case strings.Contains(low, "http 429") || strings.Contains(low, "rate limit") || strings.Contains(low, "too many requests"):
		return "rate_limited"
	case strings.Contains(low, "http 401") || strings.Contains(low, "http 403") || strings.Contains(low, "unauthorized") || strings.Contains(low, "invalid api key"):
		return "auth_error"
	case strings.Contains(low, "timeout") || strings.Contains(low, "deadline exceeded"):
		return "timeout"
	case strings.Contains(low, "connection refused") || strings.Contains(low, "no such host") || strings.Contains(low, "eof") || strings.Contains(low, "connection reset"):
		return "network_error"
	}
	return ""
}

func (svc *semanticService) fetchStatusCounts(ctx context.Context, ownerUserID string) (semanticStatusCounts, error) {
	cacheKey := ownerUserID + "\x00" + svc.cfg.Model
	now := time.Now()

	svc.mu.Lock()
	if svc.statusCache != nil {
		if entry, ok := svc.statusCache[cacheKey]; ok && entry.expiresAt.After(now) {
			counts := entry.counts
			svc.mu.Unlock()
			return counts, nil
		}
	}
	if svc.statusInflight == nil {
		svc.statusInflight = map[string]*statusCall{}
	}
	if call, ok := svc.statusInflight[cacheKey]; ok {
		svc.mu.Unlock()
		select {
		case <-call.done:
			return call.counts, call.err
		case <-ctx.Done():
			return semanticStatusCounts{}, ctx.Err()
		}
	}
	call := &statusCall{done: make(chan struct{})}
	svc.statusInflight[cacheKey] = call
	svc.mu.Unlock()

	var counts semanticStatusCounts
	err := svc.server.gdb(ctx).Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN message_embeddings AS me ON me.account_id = m.account_id AND me.group_id = m.group_id AND me.message_id = m.message_id").
		Where("a.owner_user_id = ? AND m.is_deleted = 0 AND length(btrim(coalesce(m.content, ''))) > 0", ownerUserID).
		Select(`COUNT(*)::int AS eligible,
			COUNT(*) FILTER (WHERE me.model = ? AND me.status = 'ready' AND me.source_revision = m.embedding_revision AND me.embedding IS NOT NULL)::int AS ready,
			COUNT(*) FILTER (WHERE me.account_id IS NULL OR me.model <> ? OR me.source_revision <> m.embedding_revision OR me.status IN ('pending', 'processing') OR (me.status = 'ready' AND me.embedding IS NULL))::int AS pending,
			COUNT(*) FILTER (WHERE me.model = ? AND me.source_revision = m.embedding_revision AND me.status = 'failed')::int AS failed`,
			svc.cfg.Model, svc.cfg.Model, svc.cfg.Model).
		Scan(&counts).Error

	svc.mu.Lock()
	call.counts = counts
	call.err = err
	delete(svc.statusInflight, cacheKey)
	if err == nil {
		if svc.statusCache == nil {
			svc.statusCache = map[string]cachedSemanticCounts{}
		}
		cov := 0.0
		if counts.Eligible > 0 {
			cov = min(1.0, max(0.0, float64(counts.Ready)/float64(counts.Eligible)))
		}
		svc.statusCache[cacheKey] = cachedSemanticCounts{
			counts:    counts,
			coverage:  cov,
			expiresAt: time.Now().Add(semanticStatusCacheTTL),
		}
	}
	close(call.done)
	svc.mu.Unlock()

	return counts, err
}

func (svc *semanticService) status(ctx context.Context, ownerUserID string) (object, error) {
	counts, err := svc.fetchStatusCounts(ctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	eligible, ready, pending, failed := counts.Eligible, counts.Ready, counts.Pending, counts.Failed

	svc.mu.Lock()
	var lastRunAt any
	if svc.lastRunAt != nil {
		lastRunAt = *svc.lastRunAt
	}
	lastIndexedCount := svc.lastIndexedCount
	var lastError any
	if svc.lastError != nil {
		lastError = *svc.lastError
	}
	svc.mu.Unlock()

	if svc.indexer != nil {
		st := svc.indexer.Status()
		if st.LastRunAt != nil {
			lastRunAt = *st.LastRunAt
			lastIndexedCount = st.LastIndexedCount
			if st.LastError != nil {
				lastError = *st.LastError
			} else {
				lastError = nil
			}
		}
	}

	if svc.server.workerRPC != nil && svc.server.workerRPC.Available() {
		if remote, rerr := svc.server.workerRPC.SemanticStatus(ctx); rerr == nil {
			if remote.LastRunAt != nil {
				lastRunAt = *remote.LastRunAt
			} else {
				lastRunAt = nil
			}
			lastIndexedCount = remote.LastIndexedCount
			if remote.LastError != nil {
				lastError = *remote.LastError
			} else {
				lastError = nil
			}
		}
	}

	coverage := 0.0
	if eligible > 0 {
		coverage = min(1.0, max(0.0, float64(ready)/float64(eligible)))
	}
	return object{
		"enabled":          svc.cfg.Enabled,
		"model":            svc.cfg.Model,
		"dimensions":       svc.cfg.Dimensions,
		"eligible":         eligible,
		"ready":            ready,
		"pending":          pending,
		"failed":           failed,
		"coverage":         coverage,
		"lastRunAt":        lastRunAt,
		"lastIndexedCount": lastIndexedCount,
		"lastError":        lastError,
	}, nil
}

func (s *Server) requireAdmin(ctx context.Context, owner string) error {
	var count int64
	if err := s.gdb(ctx).Model(&models.AppUser{}).
		Where("id = ? AND role = 'admin' AND status = 'active'", owner).
		Limit(1).
		Count(&count).Error; err != nil {
		return err
	}
	if count == 0 {
		return apiError{403, "ADMINISTRATOR_REQUIRED", "Administrator role is required"}
	}
	return nil
}

func (s *Server) registerSemanticSearch() {
	if !s.groups["semantic-search"] {
		return
	}
	s.route("semantic-search", "GET", "/api/admin/semantic-search", s.getSemanticSearchStatus)
	s.route("semantic-search", "POST", "/api/admin/semantic-search/run", s.runSemanticSearchIndex)
	s.route("semantic-search", "POST", "/api/admin/semantic-search/reindex", s.reindexSemanticSearch)
}

func (s *Server) getSemanticSearchStatus(r *request) (any, error) {
	return s.semantic.status(r.Context(), r.owner)
}

func (s *Server) runSemanticSearchIndex(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	indexed := 0
	usedRPC := false
	if s.workerRPC != nil && s.workerRPC.Available() {
		n, st, err := s.workerRPC.SemanticRun(r.Context())
		if err == nil {
			usedRPC = true
			indexed = n
			if st != nil {
				s.semantic.mu.Lock()
				s.semantic.lastRunAt = st.LastRunAt
				s.semantic.lastIndexedCount = st.LastIndexedCount
				s.semantic.lastError = st.LastError
				s.semantic.mu.Unlock()
			}
		} else if !errors.Is(err, errWorkerRPCUnavailable) {
			msg := bounded(err.Error(), 500)
			s.semantic.mu.Lock()
			s.semantic.lastError = &msg
			s.semantic.mu.Unlock()
			usedRPC = true
			indexed = 0
		}
	}
	if !usedRPC && s.semantic.indexer != nil {
		n, err := s.semantic.indexer.RunBatch(r.Context())
		if err != nil {
			log.Printf("viewer semantic indexer run failed: %v", err)
		}
		indexed = n
	}
	s.semantic.invalidateStatus(r.owner)
	st, err := s.semantic.status(r.Context(), r.owner)
	if err != nil {
		return nil, err
	}
	return object{"indexed": indexed, "status": st}, nil
}

func (s *Server) reindexSemanticSearch(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	s.semantic.clearCache()
	s.semantic.mu.Lock()
	s.semantic.lastError = nil
	s.semantic.lastIndexedCount = 0
	s.semantic.mu.Unlock()

	var reset int64
	usedRPC := false
	if s.workerRPC != nil && s.workerRPC.Available() {
		n, _, err := s.workerRPC.SemanticReset(r.Context())
		if err == nil {
			usedRPC = true
			reset = n
		} else if !errors.Is(err, errWorkerRPCUnavailable) {
			return nil, err
		}
	}
	if !usedRPC && s.semantic.indexer != nil {
		n, err := s.semantic.indexer.Reset(r.Context())
		if err != nil {
			return nil, err
		}
		reset = n
	}
	st, err := s.semantic.status(r.Context(), r.owner)
	if err != nil {
		return nil, err
	}
	return object{"reset": reset, "status": st}, nil
}

type rankedCandidate struct {
	AccountID     string
	GroupID       string
	MessageID     string
	MessageTime   int64
	Score         float64
	LexicalScore  *float64
	SemanticScore *float64
}

func compareRankedCandidates(a, b rankedCandidate) int {
	if a.Score != b.Score {
		if a.Score > b.Score {
			return -1
		}
		return 1
	}
	if a.MessageTime != b.MessageTime {
		if a.MessageTime > b.MessageTime {
			return -1
		}
		return 1
	}
	if ka, kb := models.MessageIDOrderKey(a.MessageID), models.MessageIDOrderKey(b.MessageID); ka != kb {
		return strings.Compare(kb, ka)
	}
	if a.MessageID != b.MessageID {
		return strings.Compare(b.MessageID, a.MessageID)
	}
	if a.AccountID != b.AccountID {
		return strings.Compare(b.AccountID, a.AccountID)
	}
	return strings.Compare(b.GroupID, a.GroupID)
}

func roundScore12(v float64) float64 {
	return math.Round(v*1_000_000_000_000) / 1_000_000_000_000
}

func setLocalHNSWConfig(tx *gorm.DB, svc *semanticService, efSearch string) {
	if svc != nil {
		switch svc.hnswIterSupport.Load() {
		case 1:
			_ = tx.Exec("SELECT set_config('hnsw.iterative_scan', 'strict_order', true), set_config('hnsw.ef_search', ?, true)", efSearch).Error
			return
		case 2:
			_ = tx.Exec("SELECT set_config('hnsw.ef_search', ?, true)", efSearch).Error
			return
		case 3:
			return
		}
	}
	txCanceled := func() bool {
		return tx.Statement != nil && tx.Statement.Context != nil && tx.Statement.Context.Err() != nil
	}
	if err := tx.Transaction(func(sub *gorm.DB) error {
		return sub.Exec("SELECT set_config('hnsw.iterative_scan', 'strict_order', true), set_config('hnsw.ef_search', ?, true)", efSearch).Error
	}); err == nil {
		if svc != nil {
			svc.hnswIterSupport.Store(1)
		}
		return
	}
	if txCanceled() {
		return
	}
	if err := tx.Transaction(func(sub *gorm.DB) error {
		return sub.Exec("SELECT set_config('hnsw.ef_search', ?, true)", efSearch).Error
	}); err == nil {
		if svc != nil {
			svc.hnswIterSupport.Store(2)
		}
		return
	}
	if txCanceled() {
		return
	}
	if svc != nil {
		svc.hnswIterSupport.Store(3)
	}
}

func (s *Server) executeSemanticMessages(
	r *request,
	f selection,
	mode, key string,
	asc bool,
	cursorMode string,
	cursorPos object,
) (any, error) {
	if f.startedAt.IsZero() {
		f.startedAt = time.Now()
	}
	hasCursorMode := cursorMode != ""
	fallback := func(reason, detail string) (any, error) {
		return s.lexicalMessagesPageWithDetail(r, f, mode, key, asc, reason, detail)
	}
	unavailableOrFallback := func(reason, detail string) (any, error) {
		if hasCursorMode {
			return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
		}
		return fallback(reason, detail)
	}

	if s.semantic == nil || !s.semantic.cfg.Enabled || s.semantic.provider == nil {
		return unavailableOrFallback("not_configured", "")
	}

	if f.expr == nil {
		if hasCursorMode {
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
		}
		return fallback("no_semantic_terms", "")
	}

	if reason := f.expr.fallbackReason(); reason != "" {
		if hasCursorMode {
			if reason == "no_semantic_terms" {
				return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
			}
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor cannot continue a complex Boolean expression"}
		}
		return fallback(reason, "")
	}

	var positiveTexts []string
	var hasSenderOrMedia bool
	f.expr.collectSemanticInfo(&positiveTexts, &hasSenderOrMedia)
	semanticText := jsvalue.Trim(strings.Join(positiveTexts, " "))
	if semanticText == "" {
		if hasCursorMode {
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
		}
		return fallback("no_semantic_terms", "")
	}

	if err := r.Context().Err(); err != nil {
		return nil, err
	}

	var get func(string) string
	if r.q != nil {
		get = r.q.Get
	} else {
		get = func(string) string { return "" }
	}

	limit := r.num("limit", 100)
	if limit <= 0 {
		limit = 100
	}
	candidateLimit := max(s.cfg.SemanticSearch.CandidateLimit, min(limit+1, 1000))
	candidateFetchLimit := candidateLimit + 1

	rKey := rankCacheKey{
		owner:           r.owner,
		filterKey:       key,
		model:           s.semantic.cfg.Model,
		filterUpdatedAt: f.filterCfg.UpdatedAt,
		candidateLimit:  candidateLimit,
	}

	var (
		ranked                []rankedCandidate
		semCount              int
		lexCount              int
		candidateSetTruncated bool
		embeddingMs           int64
		embeddingCached       bool
		usedRankCache         bool
	)

	// Reuse ranked candidate set on cursor pagination (page 2..N) to avoid
	// repeating HNSW + lexical fusion scans on every page turn.
	if cursorPos != nil {
		if cached, ok := s.semantic.getRankedCache(rKey); ok && cached.candidateLimit >= candidateLimit {
			ranked = cached.ranked
			semCount = cached.semCount
			lexCount = cached.lexCount
			candidateLimit = cached.candidateLimit
			candidateSetTruncated = cached.truncated
			embeddingCached = true
			usedRankCache = true
		}
	}

	type semRow struct {
		AccountID   string  `gorm:"column:account_id"`
		GroupID     string  `gorm:"column:group_id"`
		MessageID   string  `gorm:"column:message_id"`
		MessageTime int64   `gorm:"column:message_time"`
		Score       float64 `gorm:"column:score"`
	}

	if !usedRankCache {
		// In hybrid mode, start lexical Stage 1 immediately in parallel with the
		// embedding API call + HNSW scan (lexical does not depend on the vector).
		var (
			lexRows   []semRow
			lexErr    error
			lexWg     sync.WaitGroup
			cancelLex context.CancelFunc
		)
		runLexParallel := mode == "hybrid" && s.orm != nil
		if runLexParallel {
			var lexCtx context.Context
			lexCtx, cancelLex = context.WithCancel(r.Context())
			lexWg.Add(1)
			go func() {
				defer lexWg.Done()
				lexQ := s.gdb(lexCtx).Table("messages AS m").
					Joins("JOIN accounts AS a ON a.account_id = m.account_id").
					Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
					Where(f.gWhere, f.gArgs...)
				lexQ = applyMessageFilterToGorm(lexQ, f.filterCfg, "m")
				lexErr = lexQ.
					Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS message_time, ("+f.gScore+")::double precision AS score", f.gScoreArgs...).
					Clauses(clause.OrderBy{Expression: clause.Expr{SQL: "score DESC, COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrderFor("m.message_id") + " DESC, m.message_id DESC, m.account_id DESC, m.group_id DESC"}}).
					Limit(candidateFetchLimit).
					Scan(&lexRows).Error
			}()
		}

		embStart := time.Now()
		embedding, fromCache, err := s.semantic.embedQueryWithMeta(r.Context(), semanticText)
		embeddingMs = time.Since(embStart).Milliseconds()
		embeddingCached = fromCache
		if err != nil {
			if cancelLex != nil {
				cancelLex()
				lexWg.Wait()
			}
			if r.Context().Err() != nil {
				return nil, r.Context().Err()
			}
			return unavailableOrFallback("provider_error", classifyEmbeddingError(err))
		}

		allowImplicitTextAnd := !f.expr.explicit && !hasSenderOrMedia
		db := s.gdb(r.Context())
		needSemUsers := false
		var exprCond string
		var exprArgs bindings
		if !allowImplicitTextAnd {
			var dummyScores []string
			exprCond = f.expr.conditionGormWithUsers(db, &exprArgs, r.owner, get("accountId"), true, &dummyScores, nil, f.users)
			needSemUsers = f.expr.usesUsersTableWithLookup(get("accountId"), f.users)
		}
		vecLit := semantic.VectorLiteral(embedding)

		var semRows []semRow
		tx := db.Begin(&sqlTxReadOnly)
		semErr := tx.Error
		if semErr == nil {
			efSearch := strconv.Itoa(max(40, min(candidateFetchLimit*2, 1000)))
			setLocalHNSWConfig(tx, s.semantic, efSearch)
			semQ := tx.Table("message_embeddings AS me").
				Joins("JOIN messages AS m ON m.account_id = me.account_id AND m.group_id = me.group_id AND m.message_id = me.message_id").
				Joins("JOIN accounts AS a ON a.account_id = m.account_id")
			if needSemUsers {
				semQ = semQ.Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid")
			}
			semQ = semQ.
				Where("a.owner_user_id = ? AND m.is_deleted = 0 AND length(btrim(coalesce(m.content, ''))) > 0", r.owner).
				Where("me.model = ? AND me.status = ? AND me.embedding IS NOT NULL AND me.source_revision = m.embedding_revision", s.semantic.cfg.Model, "ready")
			if val := get("accountId"); val != "" {
				semQ = semQ.Where("m.account_id = ?", val)
			}
			if val := get("groupId"); val != "" {
				semQ = semQ.Where("m.group_id = ?", val)
			}
			if val := get("senderUid"); val != "" {
				semQ = semQ.Where("m.sender_uid = ?", val)
			}
			if f.from != nil {
				semQ = semQ.Where("m.message_time >= ?::bigint", f.from)
			}
			if f.to != nil {
				semQ = semQ.Where("m.message_time <= ?::bigint", f.to)
			}
			if exprCond != "" {
				semQ = semQ.Where(exprCond, exprArgs...)
			}
			semQ = applyMessageFilterToGorm(semQ, f.filterCfg, "m")
			semErr = semQ.
				Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS message_time, (1 - (me.embedding <=> ?::vector))::double precision AS score", vecLit).
				Clauses(clause.OrderBy{Expression: clause.Expr{SQL: "me.embedding <=> ?::vector, COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrderFor("m.message_id") + " DESC, m.message_id DESC, m.account_id DESC, m.group_id DESC", Vars: []any{vecLit}}}).
				Limit(candidateFetchLimit).
				Scan(&semRows).Error
			_ = tx.Rollback().Error
		}
		if semErr != nil && cancelLex != nil {
			cancelLex()
		}
		if runLexParallel {
			lexWg.Wait()
			cancelLex()
		}
		if r.Context().Err() != nil {
			return nil, r.Context().Err()
		}
		if semErr != nil || lexErr != nil {
			return unavailableOrFallback("index_error", "")
		}

		if len(semRows) == 0 && !hasCursorMode {
			return fallback("index_empty", "")
		}

		candidateSetTruncated = len(semRows) > candidateLimit || len(lexRows) > candidateLimit
		if len(semRows) > candidateLimit {
			semRows = semRows[:candidateLimit]
		}
		if len(lexRows) > candidateLimit {
			lexRows = lexRows[:candidateLimit]
		}
		semCount = len(semRows)
		lexCount = len(lexRows)

		type combinedEntry struct {
			cand    rankedCandidate
			lexRank int
			semRank int
		}
		byKey := make(map[string]*combinedEntry, len(lexRows)+len(semRows))
		keyFor := func(a, g, m string) string { return a + "\x00" + g + "\x00" + m }

		for i, item := range lexRows {
			k := keyFor(item.AccountID, item.GroupID, item.MessageID)
			scoreCopy := item.Score
			byKey[k] = &combinedEntry{
				cand: rankedCandidate{
					AccountID:    item.AccountID,
					GroupID:      item.GroupID,
					MessageID:    item.MessageID,
					MessageTime:  item.MessageTime,
					LexicalScore: &scoreCopy,
				},
				lexRank: i + 1,
			}
		}
		for i, item := range semRows {
			k := keyFor(item.AccountID, item.GroupID, item.MessageID)
			scoreCopy := item.Score
			entry, exists := byKey[k]
			if !exists {
				entry = &combinedEntry{
					cand: rankedCandidate{
						AccountID:   item.AccountID,
						GroupID:     item.GroupID,
						MessageID:   item.MessageID,
						MessageTime: item.MessageTime,
					},
				}
				byKey[k] = entry
			}
			entry.cand.SemanticScore = &scoreCopy
			entry.semRank = i + 1
		}

		lw := s.cfg.SemanticSearch.LexicalWeight
		sw := s.cfg.SemanticSearch.SemanticWeight
		totalW := lw + sw
		if totalW <= 0 {
			lw, sw = 0.45, 0.55
		} else {
			lw /= totalW
			sw /= totalW
		}

		ranked = make([]rankedCandidate, 0, len(byKey))
		for _, entry := range byKey {
			c := entry.cand
			var score float64
			if mode == "semantic" {
				if c.SemanticScore != nil {
					score = *c.SemanticScore
				} else {
					score = -1
				}
			} else {
				if entry.lexRank > 0 {
					score += lw / (semanticRRFK + float64(entry.lexRank))
				}
				if entry.semRank > 0 {
					score += sw / (semanticRRFK + float64(entry.semRank))
				}
			}
			c.Score = roundScore12(score)
			ranked = append(ranked, c)
		}
		slices.SortFunc(ranked, compareRankedCandidates)

		if len(ranked) > 0 {
			s.semantic.putRankedCache(rKey, cachedRankedResults{
				ranked:         ranked,
				semCount:       semCount,
				lexCount:       lexCount,
				candidateLimit: candidateLimit,
				truncated:      candidateSetTruncated,
			})
		}
	}

	pageSource := ranked
	if cursorPos != nil {
		cursorTime := int64(0)
		if t, ok := cursorPos["messageTime"].(float64); ok {
			cursorTime = int64(t)
		}
		cursorScore, _ := cursorPos["relevance"].(float64)
		cursorCand := rankedCandidate{
			AccountID:   txt(cursorPos["accountId"]),
			GroupID:     txt(cursorPos["groupId"]),
			MessageID:   txt(cursorPos["messageId"]),
			MessageTime: cursorTime,
			Score:       cursorScore,
		}
		filtered := make([]rankedCandidate, 0, len(ranked))
		for _, c := range ranked {
			if compareRankedCandidates(c, cursorCand) > 0 {
				filtered = append(filtered, c)
			}
		}
		pageSource = filtered
	}

	pageCandidates := pageSource
	hasMore := false
	if len(pageCandidates) > limit {
		hasMore = true
		pageCandidates = pageCandidates[:limit]
	}

	keyFor := func(a, g, m string) string { return a + "\x00" + g + "\x00" + m }
	rows := []object{}
	if len(pageCandidates) > 0 {
		tuples := make([][]any, len(pageCandidates))
		for i, c := range pageCandidates {
			tuples[i] = []any{c.AccountID, c.GroupID, c.MessageID}
		}
		needFullRaw := get("raw") == "1" || f.expr.hasPacketMedia()
		fetched, ferr := s.fetchMessagesByTuples(r, tuples, needFullRaw, "", nil)
		if ferr != nil {
			return nil, ferr
		}
		rowByKey := make(map[string]object, len(fetched))
		for _, row := range fetched {
			delete(row, "_score")
			rowByKey[keyFor(txt(row["accountId"]), txt(row["groupId"]), txt(row["messageId"]))] = row
		}
		for _, c := range pageCandidates {
			row, ok := rowByKey[keyFor(c.AccountID, c.GroupID, c.MessageID)]
			if !ok {
				continue
			}
			if get("includeSearchMetadata") != "false" {
				pres := f.expr.presentation(row, c.Score)
				pres["mode"] = mode
				switch {
				case c.LexicalScore != nil && c.SemanticScore != nil:
					pres["matchSource"] = "hybrid"
				case c.SemanticScore != nil:
					pres["matchSource"] = "semantic"
				default:
					pres["matchSource"] = "lexical"
				}
				if c.LexicalScore != nil {
					pres["lexicalScore"] = *c.LexicalScore
				} else {
					pres["lexicalScore"] = nil
				}
				if c.SemanticScore != nil {
					pres["semanticScore"] = *c.SemanticScore
				} else {
					pres["semanticScore"] = nil
				}
				row["search"] = pres
			}
			if get("raw") != "1" {
				delete(row, "rawJson")
			}
			rows = append(rows, row)
		}
	}

	var next any
	if hasMore && len(pageCandidates) > 0 {
		last := pageCandidates[len(pageCandidates)-1]
		pos := struct {
			Time           int64   `json:"messageTime"`
			ID             string  `json:"messageId"`
			Account        string  `json:"accountId"`
			Group          string  `json:"groupId"`
			Score          float64 `json:"relevance"`
			Mode           string  `json:"searchMode"`
			EmbeddingModel string  `json:"embeddingModel"`
		}{
			Time:           last.MessageTime,
			ID:             last.MessageID,
			Account:        last.AccountID,
			Group:          last.GroupID,
			Score:          last.Score,
			Mode:           mode,
			EmbeddingModel: s.semantic.cfg.Model,
		}
		next = encode(struct {
			Version  int    `json:"version"`
			Position any    `json:"position"`
			Filter   string `json:"filterKey"`
		}{2, pos, key})
	}

	execution := object{
		"requestedMode":          mode,
		"appliedMode":            mode,
		"semanticApplied":        true,
		"fallbackReason":         nil,
		"embeddingModel":         s.semantic.cfg.Model,
		"candidateLimit":         candidateLimit,
		"semanticCandidateCount": semCount,
		"lexicalCandidateCount":  lexCount,
		"candidateSetTruncated":  candidateSetTruncated,
		"tookMs":                 time.Since(f.startedAt).Milliseconds(),
		"embeddingMs":            embeddingMs,
		"embeddingCached":        embeddingCached,
	}
	if cov, ok := s.semantic.cachedCoverage(r.owner); ok {
		execution["indexCoverage"] = cov
	}
	return object{
		"messages":   rows,
		"nextCursor": next,
		"search":     execution,
		"pagination": object{
			"complete":             next == nil && !candidateSetTruncated,
			"pagesFetched":         1,
			"returnedMessageCount": len(rows),
			"truncated":            candidateSetTruncated,
		},
	}, nil
}
