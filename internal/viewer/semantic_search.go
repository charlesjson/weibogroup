package viewer

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/semantic"
)

const (
	semanticRRFK            = 60.0
	semanticQueryCacheLimit = 100
	semanticQueryCacheTTL   = 5 * time.Minute
)

var sqlTxReadOnly = sql.TxOptions{ReadOnly: true}

type queryCacheEntry struct {
	embedding []float64
	expiresAt time.Time
}

type semanticService struct {
	server   *Server
	cfg      semantic.Config
	indexer  *semantic.Indexer
	provider semantic.EmbeddingProvider

	mu               sync.Mutex
	cache            map[string]queryCacheEntry
	cacheOrder       []string
	lastRunAt        *int64
	lastIndexedCount int
	lastError        *string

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
		server:   s,
		cfg:      sc,
		indexer:  indexer,
		provider: provider,
		cache:    map[string]queryCacheEntry{},
	}
	// Single-scheduler invariant: only start the local background indexer loop when
	// worker.sock is NOT configured, semantic search is enabled, and not in shadow mode.
	if !s.shadow && s.workerRPC == nil && indexer != nil && indexer.IsActive() {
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
	svc.cacheOrder = nil
}

func (svc *semanticService) embedQuery(ctx context.Context, text string) ([]float64, error) {
	if svc.provider == nil {
		return nil, errors.New("semantic search is not configured")
	}
	svc.mu.Lock()
	if entry, ok := svc.cache[text]; ok && entry.expiresAt.After(time.Now()) {
		svc.mu.Unlock()
		return entry.embedding, nil
	}
	svc.mu.Unlock()

	clipped := bounded(text, svc.cfg.MaxInputCharacters)
	vecs, err := svc.provider.Embed(ctx, []string{clipped})
	if err != nil {
		return nil, err
	}
	if len(vecs) == 0 {
		return nil, errors.New("embedding provider returned empty result")
	}
	vec, err := semantic.ValidateEmbedding(vecs[0], svc.cfg.Dimensions)
	if err != nil {
		return nil, err
	}

	svc.mu.Lock()
	defer svc.mu.Unlock()
	if _, exists := svc.cache[text]; !exists {
		svc.cacheOrder = append(svc.cacheOrder, text)
	}
	svc.cache[text] = queryCacheEntry{embedding: vec, expiresAt: time.Now().Add(semanticQueryCacheTTL)}
	for len(svc.cacheOrder) > semanticQueryCacheLimit {
		oldest := svc.cacheOrder[0]
		copy(svc.cacheOrder, svc.cacheOrder[1:])
		svc.cacheOrder[len(svc.cacheOrder)-1] = ""
		svc.cacheOrder = svc.cacheOrder[:len(svc.cacheOrder)-1]
		delete(svc.cache, oldest)
	}
	return vec, nil
}

func (svc *semanticService) status(ctx context.Context, ownerUserID string) (object, error) {
	var counts struct {
		Eligible int `gorm:"column:eligible"`
		Ready    int `gorm:"column:ready"`
		Pending  int `gorm:"column:pending"`
		Failed   int `gorm:"column:failed"`
	}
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
		coverage = float64(ready) / float64(eligible)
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

func setLocalHNSWConfig(tx *gorm.DB, efSearch string) {
	if err := tx.Transaction(func(sub *gorm.DB) error {
		return sub.Exec("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)").Error
	}); err == nil {
		_ = tx.Transaction(func(sub *gorm.DB) error {
			return sub.Exec("SELECT set_config('hnsw.ef_search', ?, true)", efSearch).Error
		})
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
	hasCursorMode := cursorMode != ""
	fallback := func(reason string) (any, error) {
		return s.lexicalMessagesPage(r, f, mode, key, asc, reason)
	}
	unavailableOrFallback := func(reason string) (any, error) {
		if hasCursorMode {
			return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
		}
		return fallback(reason)
	}

	if s.semantic == nil || !s.semantic.cfg.Enabled || s.semantic.provider == nil {
		return unavailableOrFallback("not_configured")
	}

	if f.expr == nil {
		if hasCursorMode {
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
		}
		return fallback("no_semantic_terms")
	}

	if reason := f.expr.fallbackReason(); reason != "" {
		if hasCursorMode {
			if reason == "no_semantic_terms" {
				return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
			}
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor cannot continue a complex Boolean expression"}
		}
		return fallback(reason)
	}

	var positiveTexts []string
	var hasSenderOrMedia bool
	f.expr.collectSemanticInfo(&positiveTexts, &hasSenderOrMedia)
	semanticText := jsvalue.Trim(strings.Join(positiveTexts, " "))
	if semanticText == "" {
		if hasCursorMode {
			return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
		}
		return fallback("no_semantic_terms")
	}

	embedding, err := s.semantic.embedQuery(r.Context(), semanticText)
	if err != nil {
		return unavailableOrFallback("provider_error")
	}

	limit := r.num("limit", 100)
	if limit <= 0 {
		limit = 100
	}
	candidateLimit := max(s.cfg.SemanticSearch.CandidateLimit, min(limit+1, 1000))
	candidateFetchLimit := candidateLimit + 1

	allowImplicitTextAnd := !f.expr.explicit && !hasSenderOrMedia
	semArgs := bindings{r.owner}
	semWhere := "a.owner_user_id = ? AND m.is_deleted = 0 AND length(btrim(coalesce(m.content, ''))) > 0"
	get := r.q.Get
	for _, pair := range [][2]string{{"accountId", "m.account_id"}, {"groupId", "m.group_id"}, {"senderUid", "m.sender_uid"}} {
		if val := get(pair[0]); val != "" {
			semWhere += " AND " + pair[1] + " = " + semArgs.q(val)
		}
	}
	if f.from != nil {
		semWhere += " AND m.message_time >= " + semArgs.q(f.from) + "::bigint"
	}
	if f.to != nil {
		semWhere += " AND m.message_time <= " + semArgs.q(f.to) + "::bigint"
	}
	db := s.gdb(r.Context())
	if !allowImplicitTextAnd {
		var dummyScores []string
		semWhere += " AND " + f.expr.conditionGorm(db, &semArgs, r.owner, get("accountId"), true, &dummyScores, nil)
	}
	semWhere += " AND me.model = " + semArgs.q(s.semantic.cfg.Model) + " AND me.status = 'ready' AND me.embedding IS NOT NULL AND me.source_revision = m.embedding_revision"
	vecLit := semantic.VectorLiteral(embedding)

	type semRow struct {
		AccountID   string  `gorm:"column:account_id"`
		GroupID     string  `gorm:"column:group_id"`
		MessageID   string  `gorm:"column:message_id"`
		MessageTime int64   `gorm:"column:message_time"`
		Score       float64 `gorm:"column:score"`
	}
	var semRows []semRow
	tx := db.Begin(&sqlTxReadOnly)
	err = tx.Error
	if err == nil {
		efSearch := strconv.Itoa(max(40, min(candidateFetchLimit*2, 1000)))
		setLocalHNSWConfig(tx, efSearch)
		semQ := tx.Table("message_embeddings AS me").
			Joins("JOIN messages AS m ON m.account_id = me.account_id AND m.group_id = me.group_id AND m.message_id = me.message_id").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Where(semWhere, semArgs...)
		semQ = applyMessageFilterToGorm(semQ, f.filterCfg, "m")
		err = semQ.
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS message_time, (1 - (me.embedding <=> ?::vector))::double precision AS score", vecLit).
			Clauses(clause.OrderBy{Expression: clause.Expr{SQL: "me.embedding <=> ?::vector, COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrderFor("m.message_id") + " DESC, m.message_id DESC, m.account_id DESC, m.group_id DESC", Vars: []any{vecLit}}}).
			Limit(candidateFetchLimit).
			Scan(&semRows).Error
		_ = tx.Rollback().Error
	}
	if err != nil {
		return unavailableOrFallback("index_error")
	}

	var lexRows []semRow
	if mode == "hybrid" {
		lexQ := s.gdb(r.Context()).Table("messages AS m").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
			Where(f.gWhere, f.gArgs...)
		lexQ = applyMessageFilterToGorm(lexQ, f.filterCfg, "m")
		err = lexQ.
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS message_time, ("+f.gScore+")::double precision AS score", f.gScoreArgs...).
			Clauses(clause.OrderBy{Expression: clause.Expr{SQL: f.gScore + " DESC, COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrderFor("m.message_id") + " DESC, m.message_id DESC, m.account_id DESC, m.group_id DESC", Vars: f.gScoreArgs}}).
			Limit(candidateFetchLimit).
			Scan(&lexRows).Error
		if err != nil {
			return unavailableOrFallback("index_error")
		}
	}

	if len(semRows) == 0 && !hasCursorMode {
		return fallback("index_empty")
	}

	candidateSetTruncated := len(semRows) > candidateLimit || len(lexRows) > candidateLimit
	if len(semRows) > candidateLimit {
		semRows = semRows[:candidateLimit]
	}
	if len(lexRows) > candidateLimit {
		lexRows = lexRows[:candidateLimit]
	}

	type combinedEntry struct {
		cand    rankedCandidate
		lexRank int
		semRank int
	}
	byKey := map[string]*combinedEntry{}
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

	ranked := make([]rankedCandidate, 0, len(byKey))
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
		ranked = filtered
	}

	pageCandidates := ranked
	hasMore := false
	if len(pageCandidates) > limit {
		hasMore = true
		pageCandidates = pageCandidates[:limit]
	}

	rows := []object{}
	if len(pageCandidates) > 0 {
		tuples := make([][]any, len(pageCandidates))
		for i, c := range pageCandidates {
			tuples[i] = []any{c.AccountID, c.GroupID, c.MessageID}
		}
		fetched, ferr := s.fetchMessagesByTuples(r, tuples, true, "", nil)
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
		"semanticCandidateCount": len(semRows),
		"candidateSetTruncated":  candidateSetTruncated,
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
