package viewer

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/semantic"
	"weibogroup/internal/workerconfig"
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
	if s.db != nil {
		if gdb, err := workerconfig.OpenGorm(s.db); err == nil {
			indexer = semantic.NewIndexer(gdb, sc, provider)
		}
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
		svc.cacheOrder = svc.cacheOrder[1:]
		delete(svc.cache, oldest)
	}
	return vec, nil
}

func (svc *semanticService) status(ctx context.Context, ownerUserID string) (object, error) {
	var eligible, ready, pending, failed int
	err := svc.server.db.QueryRowContext(ctx, `
		select
			count(*)::int,
			count(*) filter (where
				me.model = $1
				and me.status = 'ready'
				and me.source_revision = m.embedding_revision
				and me.embedding is not null
			)::int,
			count(*) filter (where
				me.account_id is null
				or me.model <> $1
				or me.source_revision <> m.embedding_revision
				or me.status in ('pending', 'processing')
				or (me.status = 'ready' and me.embedding is null)
			)::int,
			count(*) filter (where
				me.model = $1
				and me.source_revision = m.embedding_revision
				and me.status = 'failed'
			)::int
		from messages m
		join accounts a on a.account_id = m.account_id
		left join message_embeddings me on me.account_id = m.account_id and me.group_id = m.group_id and me.message_id = m.message_id
		where a.owner_user_id = $2 and m.is_deleted = 0 and length(btrim(coalesce(m.content, ''))) > 0
	`, svc.cfg.Model, ownerUserID).Scan(&eligible, &ready, &pending, &failed)
	if err != nil {
		return nil, err
	}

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
	var admin bool
	if err := s.db.QueryRowContext(ctx, "select exists(select 1 from app_users where id=$1 and role='admin' and status='active')", owner).Scan(&admin); err != nil {
		return err
	}
	if !admin {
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

func midOrderKey(id string) string {
	if id != "" && strings.IndexFunc(id, func(r rune) bool { return r < '0' || r > '9' }) == -1 {
		trimmed := strings.TrimLeft(id, "0")
		if trimmed == "" {
			trimmed = "0"
		}
		return fmt.Sprintf("0:%010d:%s", len(trimmed), trimmed)
	}
	return "1:" + id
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
	if ka, kb := midOrderKey(a.MessageID), midOrderKey(b.MessageID); ka != kb {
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

	if !s.semantic.cfg.Enabled || s.semantic.provider == nil {
		if hasCursorMode {
			return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
		}
		return fallback("not_configured")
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
		if hasCursorMode {
			return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
		}
		return fallback("provider_error")
	}

	limit := r.num("limit", 100)
	candidateLimit := max(s.cfg.SemanticSearch.CandidateLimit, min(limit+1, 1000))
	candidateFetchLimit := candidateLimit + 1

	allowImplicitTextAnd := !f.expr.explicit && !hasSenderOrMedia
	semArgs := bindings{r.owner}
	semWhere := "a.owner_user_id=$1 and m.is_deleted=0 and length(btrim(coalesce(m.content,'')))>0"
	get := r.q.Get
	for _, pair := range [][2]string{{"accountId", "m.account_id"}, {"groupId", "m.group_id"}, {"senderUid", "m.sender_uid"}} {
		if val := get(pair[0]); val != "" {
			semWhere += " and " + pair[1] + "=" + semArgs.add(val)
		}
	}
	if f.from != nil {
		semWhere += " and m.message_time>=" + semArgs.add(f.from) + "::bigint"
	}
	if f.to != nil {
		semWhere += " and m.message_time<=" + semArgs.add(f.to) + "::bigint"
	}
	if !allowImplicitTextAnd {
		var dummyScores []string
		semWhere += " and " + f.expr.condition(&semArgs, get("accountId"), true, &dummyScores)
	}
	semWhere += " and me.model=" + semArgs.add(s.semantic.cfg.Model) + " and me.status='ready' and me.embedding is not null and me.source_revision=m.embedding_revision"
	vecParam := semArgs.add(semantic.VectorLiteral(embedding)) + "::vector"
	limitParam := semArgs.add(candidateFetchLimit)

	semQuery := `select m.account_id, m.group_id, m.message_id, coalesce(m.message_time, 0),
		(1 - (me.embedding <=> ` + vecParam + `))::double precision as semantic_score
		from message_embeddings me
		join messages m on m.account_id=me.account_id and m.group_id=me.group_id and m.message_id=me.message_id
		join accounts a on a.account_id=m.account_id
		left join users u on u.account_id=m.account_id and u.uid=m.sender_uid
		where ` + semWhere + `
		order by me.embedding <=> ` + vecParam + `, coalesce(m.message_time,0) desc, ` + midOrder("m.message_id") + ` desc, m.message_id desc, m.account_id desc, m.group_id desc
		limit ` + limitParam

	type semRow struct {
		accountID, groupID, messageID string
		messageTime                   int64
		score                         float64
	}
	var semRows []semRow
	tx, err := s.db.BeginTx(r.Context(), &sqlTxReadOnly)
	if err == nil {
		efSearch := strconv.Itoa(max(40, min(candidateFetchLimit*2, 1000)))
		if _, e := tx.ExecContext(r.Context(), "select set_config('hnsw.iterative_scan', 'strict_order', true)"); e == nil {
			_, e = tx.ExecContext(r.Context(), "select set_config('hnsw.ef_search', $1, true)", efSearch)
		}
		var rows interface{ Close() error }
		rs, qerr := tx.QueryContext(r.Context(), semQuery, semArgs...)
		rows = rs
		if qerr != nil {
			err = qerr
		} else {
			for rs.Next() {
				var item semRow
				if serr := rs.Scan(&item.accountID, &item.groupID, &item.messageID, &item.messageTime, &item.score); serr != nil {
					err = serr
					break
				}
				semRows = append(semRows, item)
			}
			if err == nil {
				err = rs.Err()
			}
			_ = rows.Close()
		}
		_ = tx.Rollback()
	}
	if err != nil {
		if hasCursorMode {
			return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
		}
		return fallback("index_error")
	}

	var lexRows []semRow
	if mode == "hybrid" {
		lexArgs := slices.Clone(f.args)
		lexLimit := lexArgs.add(candidateFetchLimit)
		lexQuery := `select m.account_id, m.group_id, m.message_id, coalesce(m.message_time, 0), ` + f.score + ` as lexical_score` +
			messageFrom + ` left join groups g on g.account_id=m.account_id and g.group_id=m.group_id where ` + f.where +
			` order by ` + f.score + ` desc, coalesce(m.message_time,0) desc, ` + midOrder("m.message_id") + ` desc, m.message_id desc, m.account_id desc, m.group_id desc limit ` + lexLimit
		rs, qerr := s.db.QueryContext(r.Context(), lexQuery, lexArgs...)
		if qerr != nil {
			if hasCursorMode {
				return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
			}
			return fallback("index_error")
		}
		for rs.Next() {
			var item semRow
			if serr := rs.Scan(&item.accountID, &item.groupID, &item.messageID, &item.messageTime, &item.score); serr != nil {
				rs.Close()
				if hasCursorMode {
					return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
				}
				return fallback("index_error")
			}
			lexRows = append(lexRows, item)
		}
		rs.Close()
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
		k := keyFor(item.accountID, item.groupID, item.messageID)
		scoreCopy := item.score
		byKey[k] = &combinedEntry{
			cand: rankedCandidate{
				AccountID:    item.accountID,
				GroupID:      item.groupID,
				MessageID:    item.messageID,
				MessageTime:  item.messageTime,
				LexicalScore: &scoreCopy,
			},
			lexRank: i + 1,
		}
	}
	for i, item := range semRows {
		k := keyFor(item.accountID, item.groupID, item.messageID)
		scoreCopy := item.score
		entry, exists := byKey[k]
		if !exists {
			entry = &combinedEntry{
				cand: rankedCandidate{
					AccountID:   item.accountID,
					GroupID:     item.groupID,
					MessageID:   item.messageID,
					MessageTime: item.messageTime,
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
		fetchArgs := bindings{r.owner}
		tuples := make([]string, len(pageCandidates))
		scoreByKey := make(map[string]rankedCandidate, len(pageCandidates))
		for i, c := range pageCandidates {
			tuples[i] = fmt.Sprintf("(%s,%s,%s)", fetchArgs.add(c.AccountID), fetchArgs.add(c.GroupID), fetchArgs.add(c.MessageID))
			scoreByKey[keyFor(c.AccountID, c.GroupID, c.MessageID)] = c
		}
		fetchQuery := `select ` + messageFields + messageFrom + ` left join groups g on g.account_id=m.account_id and g.group_id=m.group_id where a.owner_user_id=$1 and m.is_deleted=0 and (m.account_id,m.group_id,m.message_id) in (` + strings.Join(tuples, ",") + `)`
		fetched, ferr := s.rows(r.Context(), fetchQuery, fetchArgs...)
		if ferr != nil {
			return nil, ferr
		}
		if herr := s.hydrate(r, fetched, true); herr != nil {
			return nil, herr
		}
		rowByKey := make(map[string]object, len(fetched))
		for _, row := range fetched {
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
