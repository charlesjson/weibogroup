package viewer

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

type selection struct {
	// GORM clause expressions with separated filter vs score expressions so two-stage
	// chronological pagination skips similarity(...) during Stage 1 key scans.
	owner      string
	accountID  string
	groupID    string
	senderUID  string
	expr       *expr
	users      *userMatchLookup
	from, to   *int64
	extraConds []clause.Expression
	msgConds   []clause.Expression
	scoreExpr  *clause.Expr
	filterCfg  messageFilterConfig
	startedAt  time.Time
}

func (f selection) applyMessageScope(q *gorm.DB) *gorm.DB {
	q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.is_deleted"}, Value: 0})
	if f.accountID != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.account_id"}, Value: f.accountID})
	}
	if f.groupID != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.group_id"}, Value: f.groupID})
	}
	if f.senderUID != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.sender_uid"}, Value: f.senderUID})
	}
	if f.from != nil {
		q = q.Where(clause.Expr{SQL: "m.message_time >= ?::bigint", Vars: []any{*f.from}})
	}
	if f.to != nil {
		q = q.Where(clause.Expr{SQL: "m.message_time <= ?::bigint", Vars: []any{*f.to}})
	}
	return q
}

func (f selection) scoreClause() clause.Expr {
	if f.scoreExpr != nil {
		return clause.Expr{SQL: "round((?)::numeric,6)::double precision", Vars: []any{*f.scoreExpr}}
	}
	return clause.Expr{SQL: "0::double precision"}
}

func (s *Server) selection(r *request) (selection, error) {
	get := r.q.Get
	f := selection{
		owner:     r.owner,
		accountID: get("accountId"),
		groupID:   get("groupId"),
		senderUID: get("senderUid"),
		startedAt: time.Now(),
	}
	if r.q.Has("q") {
		q := jsvalue.Trim(get("q"))
		if q == "" {
			return f, syntax("q must contain at least one non-whitespace character")
		}
		e, err := parseSearch(q)
		if err != nil {
			return f, err
		}
		f.expr = e
		db := s.gdb(r.Context())
		f.users = resolveSearchUserMatches(db, e, r.owner, get("accountId"))
		var gScores []clause.Expr
		f.extraConds = append(f.extraConds, e.conditionClauseWithUsers(db, r.owner, get("accountId"), true, &gScores, f.users))
		f.scoreExpr = combineScoreExprs(gScores)
	}
	rank, asc, mode := get("sort") == "relevance", get("order") == "asc", get("searchMode")
	if rank && !r.q.Has("q") {
		return f, apiError{400, "SEARCH_QUERY_REQUIRED", "q is required when sort is relevance"}
	}
	if rank && asc {
		return f, apiError{400, "INVALID_SEARCH_ORDER", "relevance sorting only supports descending score order"}
	}
	if mode != "" && mode != "lexical" && !rank {
		return f, apiError{400, "SEARCH_MODE_REQUIRES_RELEVANCE", "semantic and hybrid searchMode require sort=relevance"}
	}
	if err := scope(get("accountId"), get("groupId")); err != nil {
		return f, err
	}
	fromTs, toTs, err := parseCalendarDayRange(get("from"), get("to"), s.location)
	if err != nil {
		return f, err
	}
	f.from = fromTs
	f.to = toTs
	f.filterCfg = s.loadMessageFilterConfig(r.Context(), r.owner)
	if f.expr != nil && f.expr.hasPositiveMediaType("system", "recall") {
		f.filterCfg.HideAllSystem = false
	}
	return f, nil
}

type MessageHydrateRow struct {
	AccountID        string  `gorm:"column:account_id"`
	GroupID          string  `gorm:"column:group_id"`
	GroupName        *string `gorm:"column:group_name"`
	MessageID        string  `gorm:"column:message_id"`
	MessageTime      *int64  `gorm:"column:message_time"`
	SenderUID        *string `gorm:"column:sender_uid"`
	SenderName       *string `gorm:"column:sender_name"`
	SenderAvatarURL  *string `gorm:"column:sender_avatar_url"`
	SenderProfileURL *string `gorm:"column:sender_profile_url"`
	Content          *string `gorm:"column:content"`
	MessageType      *int    `gorm:"column:message_type"`
	SubType          *int    `gorm:"column:sub_type"`
	MediaType        *int    `gorm:"column:media_type"`
	RecallStatus     *int    `gorm:"column:recall_status"`
	IsRecalled       bool    `gorm:"column:is_recalled"`
	IsSystem         bool           `gorm:"column:is_system"`
	MessageKind      string         `gorm:"column:message_kind"`
	MessageTypes     pq.StringArray `gorm:"column:message_types;type:text[]"`
	RawJSON          []byte         `gorm:"column:raw_json"`
	Quote            []byte  `gorm:"column:quote"`
	Score            float64 `gorm:"column:_score"`
}

func ptrVal[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func (r MessageHydrateRow) toObject() object {
	var rawVal any
	if len(r.RawJSON) > 0 {
		var rawObj object
		if err := json.Unmarshal(r.RawJSON, &rawObj); err == nil {
			rawVal = rawObj
		}
	}
	var quoteVal any
	if len(r.Quote) > 0 {
		_ = json.Unmarshal(r.Quote, &quoteVal)
	}
	return object{
		"accountId":        r.AccountID,
		"groupId":          r.GroupID,
		"groupName":        ptrVal(r.GroupName),
		"messageId":        r.MessageID,
		"messageTime":      ptrVal(r.MessageTime),
		"senderUid":        ptrVal(r.SenderUID),
		"senderName":       ptrVal(r.SenderName),
		"senderAvatarUrl":  ptrVal(r.SenderAvatarURL),
		"senderProfileUrl": ptrVal(r.SenderProfileURL),
		"content":          ptrVal(r.Content),
		"messageType":      ptrVal(r.MessageType),
		"subType":          ptrVal(r.SubType),
		"mediaType":        ptrVal(r.MediaType),
		"recallStatus":     ptrVal(r.RecallStatus),
		"isRecalled":       r.IsRecalled,
		"isSystem":         r.IsSystem,
		"messageKind":      r.MessageKind,
		"_messageTypes":    []string(r.MessageTypes),
		"rawJson":          rawVal,
		"quote":            quoteVal,
		"_score":           r.Score,
	}
}

func (s *Server) fetchMessagesByTuples(r *request, tuples [][]any, raw bool, score *clause.Expr) ([]object, error) {
	if len(tuples) == 0 {
		return []object{}, nil
	}
	sc := clause.Expr{SQL: "0::double precision"}
	if score != nil {
		sc = *score
	}
	q := s.gdb(r.Context()).
		Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.is_deleted"}, Value: 0}).
		Where("(m.account_id, m.group_id, m.message_id) IN ?", tuples)

	rawExpr := "m.raw_json"
	if !raw {
		// When rawJson is not returned to the client, hydrate() only inspects
		// raw_json->'url_objects' to enrich link aliases. Avoid transferring and
		// unmarshaling the full JSONB blob for every message row.
		rawExpr = "CASE WHEN jsonb_typeof(m.raw_json->'url_objects') = 'array' THEN jsonb_build_object('url_objects', m.raw_json->'url_objects') ELSE NULL END AS raw_json"
	}
	selectSQL := `m.account_id, m.group_id, g.name AS group_name, m.message_id, m.message_time,
		m.sender_uid, COALESCE(NULLIF(m.sender_name, ''), NULLIF(u.screen_name, '')) AS sender_name,
		u.avatar_url AS sender_avatar_url, u.profile_url AS sender_profile_url, m.content,
		m.message_type, m.sub_type, m.media_type, m.recall_status,
		m.is_recalled = 1 AS is_recalled, m.is_system = 1 AS is_system,
		m.message_kind, m.message_types, ` + rawExpr + `, m.quote, ? AS _score`
	var scanned []MessageHydrateRow
	if err := q.Select(selectSQL, sc).Scan(&scanned).Error; err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, row := range scanned {
		rows = append(rows, row.toObject())
	}
	return rows, s.hydrate(r, rows, raw)
}

func (f selection) stage1Query(db *gorm.DB, joinUsers bool) *gorm.DB {
	q := db.Session(&gorm.Session{NewDB: true}).
		Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id")
	if joinUsers {
		q = q.Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid")
	}
	q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: f.owner})
	q = f.applyMessageScope(q)
	for _, cond := range f.extraConds {
		q = q.Where(cond)
	}
	return applyMessageFilterToGorm(q, f.filterCfg, "m")
}

type candidateKey struct {
	AccountID string  `gorm:"column:account_id"`
	GroupID   string  `gorm:"column:group_id"`
	MessageID string  `gorm:"column:message_id"`
	Score     float64 `gorm:"column:_score"`
}

func (f selection) selectCandidateKeys(s *Server, r *request, limit int, asc, rank bool) ([]candidateKey, error) {
	if limit <= 0 {
		return nil, nil
	}
	direction := " DESC"
	if asc {
		direction = " ASC"
	}
	orderKeys := []string{"COALESCE(m.message_time, 0)", models.MessageIDOrder, "m.message_id", "m.account_id", "m.group_id"}
	if rank {
		orderKeys = append([]string{"_score"}, orderKeys...)
	}
	for i := range orderKeys {
		orderKeys[i] += direction
	}

	db := s.gdb(r.Context())
	var candidates []candidateKey
	var err error
	needsUsers := f.expr != nil && f.expr.usesUsersTableWithLookup(f.accountID, f.users)
	if !rank && f.groupID == "" && f.expr == nil && f.senderUID == "" {
		// Account-wide or owner-wide timeline without groupId: take top-K per group
		// via idx_messages_visible_order and merge-sort the tiny per-group heads.
		latOrderKeys := []string{"COALESCE(m.message_time, 0)" + direction, models.MessageIDOrder + direction, "m.message_id" + direction}
		lateralBase := db.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS _ord_time, "+models.MessageIDOrder+" AS _ord_mid").
			Where("m.account_id = g.account_id AND m.group_id = g.group_id")
		lateralBase = f.applyMessageScope(lateralBase)
		for _, cond := range f.msgConds {
			lateralBase = lateralBase.Where(cond)
		}
		lateral := applyMessageFilterToGorm(lateralBase, f.filterCfg, "m").
			Order(strings.Join(latOrderKeys, ", ")).
			Limit(limit)
		groupsQ := db.Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Joins("CROSS JOIN LATERAL (?) AS t", lateral).
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: f.owner})
		if f.accountID != "" {
			groupsQ = groupsQ.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "g.account_id"}, Value: f.accountID})
		}
		outerOrder := []string{"t._ord_time" + direction, "t._ord_mid" + direction, "t.message_id" + direction, "t.account_id" + direction, "t.group_id" + direction}
		err = groupsQ.Select("t.account_id, t.group_id, t.message_id").
			Order(strings.Join(outerOrder, ", ")).
			Limit(limit).
			Scan(&candidates).Error
	} else if !rank && f.expr != nil && f.expr.hasIndexedFilter() && !needsUsers {
		// Fence indexed lexical search with OFFSET 0 so PostgreSQL plans a GIN
		// BitmapOr before sorting surviving candidates chronologically (covers both
		// account-scoped and owner-wide searches when user matches are pre-resolved).
		inner := f.stage1Query(db, false).
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS _ord_time, " + models.MessageIDOrder + " AS _ord_mid").
			Offset(0)
		outerOrder := []string{"c._ord_time" + direction, "c._ord_mid" + direction, "c.message_id" + direction, "c.account_id" + direction, "c.group_id" + direction}
		err = db.Table("(?) AS c", inner).
			Select("c.account_id, c.group_id, c.message_id").
			Order(strings.Join(outerOrder, ", ")).
			Limit(limit).
			Scan(&candidates).Error
	} else {
		joinUsers := rank || needsUsers
		q := f.stage1Query(db, joinUsers)
		if rank {
			q = q.Select("m.account_id, m.group_id, m.message_id, ? AS _score", f.scoreClause())
		} else {
			q = q.Select("m.account_id, m.group_id, m.message_id")
		}
		err = q.Order(strings.Join(orderKeys, ", ")).Limit(limit).Scan(&candidates).Error
	}
	return candidates, err
}

func (f selection) hydrateCandidates(s *Server, r *request, candidates []candidateKey, rank, raw bool) ([]object, error) {
	if len(candidates) == 0 {
		return []object{}, nil
	}
	tuples := make([][]any, len(candidates))
	for i, c := range candidates {
		tuples[i] = []any{c.AccountID, c.GroupID, c.MessageID}
	}
	// Compute similarity score in Stage 2 only for <= limit surviving rows when chronological sort needs metadata.
	var stage2Score *clause.Expr
	if !rank && f.expr != nil && r.q.Get("includeSearchMetadata") != "false" {
		sc := f.scoreClause()
		stage2Score = &sc
	}
	hydrated, err := s.fetchMessagesByTuples(r, tuples, raw, stage2Score)
	if err != nil {
		return nil, err
	}
	byKey := make(map[messageKey]object, len(hydrated))
	for _, row := range hydrated {
		byKey[key(row)] = row
	}
	ordered := make([]object, 0, len(candidates))
	for _, c := range candidates {
		if row := byKey[messageKey{c.AccountID, c.GroupID, c.MessageID}]; row != nil {
			if rank {
				row["_score"] = c.Score
			}
			ordered = append(ordered, row)
		}
	}
	return ordered, nil
}

func (f selection) selectRows(s *Server, r *request, limit int, asc, rank, raw bool) ([]object, error) {
	candidates, err := f.selectCandidateKeys(s, r, limit, asc, rank)
	if err != nil {
		return nil, err
	}
	return f.hydrateCandidates(s, r, candidates, rank, raw)
}

func (f *selection) boundary(op string, t, mid, account, group, score any) {
	k := []string{"COALESCE(m.message_time, 0)", models.MessageIDOrderFor("m.message_id"), "m.message_id"}
	msgK := []string{"COALESCE(m.message_time, 0)", models.MessageIDOrderFor("m.message_id"), "m.message_id"}
	if account != nil {
		k = append(k, "m.account_id", "m.group_id")
		msgK = append(msgK, "m.account_id", "m.group_id")
	}
	gPlaceholders := make([]string, 0, 6)
	gVars := make([]any, 0, 6)
	if score != nil {
		k = append([]string{"?"}, k...)
		gVars = append(gVars, f.scoreClause())
		gPlaceholders = append(gPlaceholders, "?::double precision")
	}
	gPlaceholders = append(gPlaceholders, "?::int", "?", "?::text")
	gVars = append(gVars, t, models.MessageIDOrderKey(txt(mid)), mid)
	if account != nil {
		gPlaceholders = append(gPlaceholders, "?", "?")
		gVars = append(gVars, account, group)
	}
	f.extraConds = append(f.extraConds, clause.Expr{
		SQL:  "(" + strings.Join(k, ",") + ")" + op + "(" + strings.Join(gPlaceholders, ",") + ")",
		Vars: gVars,
	})

	if score == nil {
		mPlaceholders := make([]string, 0, 5)
		mVars := make([]any, 0, 5)
		mPlaceholders = append(mPlaceholders, "?::int", "?", "?::text")
		mVars = append(mVars, t, models.MessageIDOrderKey(txt(mid)), mid)
		if account != nil {
			mPlaceholders = append(mPlaceholders, "?", "?")
			mVars = append(mVars, account, group)
		}
		f.msgConds = append(f.msgConds, clause.Expr{
			SQL:  "(" + strings.Join(msgK, ",") + ")" + op + "(" + strings.Join(mPlaceholders, ",") + ")",
			Vars: mVars,
		})
	}
}

func (f selection) anchor(s *Server, r *request, id string) (int, error) {
	var t int
	err := f.stage1Query(s.gdb(r.Context()), f.expr != nil && f.expr.usesUsersTableWithLookup(f.accountID, f.users)).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.message_id"}, Value: id}).
		Select("COALESCE(m.message_time, 0)").
		Take(&t).Error
	return t, err
}

func removeScore(rows []object) []object {
	for _, m := range rows {
		delete(m, "_score")
		delete(m, "_messageTypes")
	}
	return rows
}

func (s *Server) messages(r *request) (any, error) {
	q := r.q
	get := q.Get
	f, err := s.selection(r)
	if err != nil {
		return nil, err
	}
	rank := get("sort") == "relevance"
	asc := get("order") == "asc"
	mode := get("searchMode")
	if mode == "" {
		mode = "lexical"
	}

	switch {
	case strings.HasSuffix(r.URL.Path, "/timeline"):
		return s.buckets(r, f)
	case strings.HasSuffix(r.URL.Path, "/jump"):
		var id string
		err := f.stage1Query(s.gdb(r.Context()), f.expr != nil && f.expr.usesUsersTableWithLookup(f.accountID, f.users)).
			Select("m.message_id").
			Order(messageOrderExpr("m.")).
			Limit(1).
			Take(&id).Error
		if isNotFound(err) {
			err = nil
		}
		return object{"messageId": opt(id)}, err
	case strings.HasSuffix(r.URL.Path, "/window"):
		before, after := get("beforeMessageId"), get("afterMessageId")
		if q.Has("afterMessageTime") && after == "" {
			return nil, apiError{400, "INVALID_CURSOR", "afterMessageTime requires afterMessageId"}
		}
		if before != "" && after != "" {
			return nil, apiError{400, "AMBIGUOUS_CURSOR", "beforeMessageId and afterMessageId are mutually exclusive"}
		}
		if before != "" || after != "" {
			id := after
			op := ">"
			if before != "" {
				id = before
				op = "<"
			}
			t := r.num("afterMessageTime", 0)
			if !q.Has("afterMessageTime") {
				t, err = f.anchor(s, r, id)
				if isNotFound(err) {
					return object{"messages": []object{}}, nil
				}
				if err != nil {
					return nil, err
				}
			}
			f.boundary(op, t, id, nil, nil, nil)
		}
		rows, err := f.selectRows(s, r, r.num("limit", 80), after != "", false, false)
		if after == "" {
			slices.Reverse(rows)
		}
		return object{"messages": removeScore(rows)}, err
	case strings.HasSuffix(r.URL.Path, "/context"):
		id := get("messageId")
		t, err := f.anchor(s, r, id)
		if isNotFound(err) {
			return nil, apiError{404, "MESSAGE_NOT_FOUND", "target message was not found"}
		}
		if err != nil {
			return nil, err
		}
		beforeLim := r.num("before", 30) + 1
		afterLim := r.num("after", 30)
		older := f
		older.extraConds = slices.Clone(f.extraConds)
		older.msgConds = slices.Clone(f.msgConds)
		older.boundary("<=", t, id, nil, nil, nil)

		newer := f
		newer.extraConds = slices.Clone(f.extraConds)
		newer.msgConds = slices.Clone(f.msgConds)
		newer.boundary(">", t, id, nil, nil, nil)

		var olderKeys, newerKeys []candidateKey
		var olderErr, newerErr error
		if afterLim > 0 {
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				newerKeys, newerErr = newer.selectCandidateKeys(s, r, afterLim, true, false)
			}()
			olderKeys, olderErr = older.selectCandidateKeys(s, r, beforeLim, false, false)
			wg.Wait()
		} else {
			olderKeys, olderErr = older.selectCandidateKeys(s, r, beforeLim, false, false)
		}
		if olderErr != nil {
			return nil, olderErr
		}
		if newerErr != nil {
			return nil, newerErr
		}
		slices.Reverse(olderKeys)
		combined := make([]candidateKey, 0, len(olderKeys)+len(newerKeys))
		combined = append(combined, olderKeys...)
		combined = append(combined, newerKeys...)
		rows, err := f.hydrateCandidates(s, r, combined, false, get("raw") == "1")
		return object{"messages": removeScore(rows), "targetMessageId": id}, err
	}
	order := "desc"
	if asc {
		order = "asc"
	}
	filter := func(from, to any) string {
		values := []any{opt(get("accountId")), opt(get("groupId")), opt(get("senderUid")), opt(jsvalue.Trim(get("q"))), from, to, order}
		if rank {
			values = append(values, "relevance")
			if mode != "lexical" {
				values = append(values, mode)
			}
		}
		return string(jsonBytes(values))
	}
	key := filter(opt(get("from")), opt(get("to")))
	var reason any
	if mode != "lexical" {
		reason = "not_configured"
		if s.cfg.ViewerSemanticEnabled {
			reason = f.expr.fallbackReason()
		}
	}
	var cursorMode string
	var cursorPos object
	if cursor := get("cursor"); cursor != "" {
		e, p, ok := unpack(cursor)
		sm := p["searchMode"]
		emb := p["embeddingModel"]
		semantic := sm == "semantic" || sm == "hybrid"
		var fromVal, toVal any
		if f.from != nil {
			fromVal = *f.from
		}
		if f.to != nil {
			toVal = *f.to
		}
		matchesFilter := e.Version == 2 && e.Filter == key || e.Version == 1 && e.Filter == filter(fromVal, toVal)
		if !ok || !matchesFilter || !validPosition(p, rank) {
			return nil, apiError{400, "INVALID_CURSOR", "cursor is not a valid message-page cursor"}
		}
		if mode != "lexical" && sm == "lexical" {
			reason = "cursor_pinned_lexical"
		}
		if semantic && mode != "lexical" && sm != mode {
			return nil, apiError{400, "INVALID_CURSOR", "search cursor mode does not match the requested mode"}
		}
		if semantic && mode != "lexical" && txt(emb) != s.cfg.ViewerEmbeddingModel {
			return nil, apiError{400, "INVALID_CURSOR", "search cursor embedding model no longer matches the server configuration"}
		}
		if semantic && mode != "lexical" {
			if s.groups["semantic-search"] && s.semantic != nil && rank {
				cursorMode = txt(sm)
				cursorPos = p
			} else {
				if reason == "no_semantic_terms" {
					return nil, apiError{400, "INVALID_CURSOR", "semantic cursor has no semantic query terms"}
				}
				if reason == "complex_expression" {
					return nil, apiError{400, "INVALID_CURSOR", "semantic cursor cannot continue a complex Boolean expression"}
				}
				return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
			}
		} else {
			op := "<"
			if asc {
				op = ">"
			}
			f.boundary(op, p["messageTime"], p["messageId"], p["accountId"], p["groupId"], p["relevance"])
		}
	}
	if s.groups["semantic-search"] && s.semantic != nil && rank && (mode == "semantic" || mode == "hybrid") && reason != "cursor_pinned_lexical" {
		return s.executeSemanticMessages(r, f, mode, key, asc, cursorMode, cursorPos)
	}
	if mode != "lexical" && reason == "" {
		return nil, apiError{503, "SEMANTIC_SEARCH_UNAVAILABLE", "Semantic search is temporarily unavailable; retry this cursor later"}
	}
	return s.lexicalMessagesPage(r, f, mode, key, asc, reason)
}

func (s *Server) lexicalMessagesPage(r *request, f selection, mode, key string, asc bool, reason any) (any, error) {
	return s.lexicalMessagesPageWithDetail(r, f, mode, key, asc, reason, "")
}

func (s *Server) lexicalMessagesPageWithDetail(r *request, f selection, mode, key string, asc bool, reason any, fallbackDetail string) (any, error) {
	get := r.q.Get
	rank := get("sort") == "relevance"
	limit := r.num("limit", 100)
	needFullRaw := get("raw") == "1"
	rows, err := f.selectRows(s, r, limit+1, asc, rank, needFullRaw)
	if err != nil {
		return nil, err
	}
	var next any
	if len(rows) > limit {
		rows = rows[:limit]
		last := rows[limit-1]
		pos := struct {
			Time    any    `json:"messageTime"`
			ID      any    `json:"messageId"`
			Account any    `json:"accountId"`
			Group   any    `json:"groupId"`
			Score   any    `json:"relevance,omitempty"`
			Mode    string `json:"searchMode,omitempty"`
		}{Time: last["messageTime"], ID: last["messageId"], Account: last["accountId"], Group: last["groupId"]}
		if pos.Time == nil {
			pos.Time = 0
		}
		if rank {
			pos.Score = last["_score"]
			pos.Mode = "lexical"
		}
		next = encode(struct {
			Version  int    `json:"version"`
			Position any    `json:"position"`
			Filter   string `json:"filterKey"`
		}{2, pos, key})
	}
	var execution any
	if f.expr != nil {
		tookMs := int64(0)
		if !f.startedAt.IsZero() {
			tookMs = time.Since(f.startedAt).Milliseconds()
		}
		execObj := object{
			"requestedMode":          mode,
			"appliedMode":            "lexical",
			"semanticApplied":        false,
			"fallbackReason":         reason,
			"embeddingModel":         nil,
			"candidateLimit":         nil,
			"semanticCandidateCount": 0,
			"lexicalCandidateCount":  len(rows),
			"candidateSetTruncated":  false,
			"tookMs":                 tookMs,
		}
		if fallbackDetail != "" {
			execObj["fallbackDetail"] = fallbackDetail
		}
		if s.semantic != nil {
			if cov, ok := s.semantic.cachedCoverage(r.owner); ok {
				execObj["indexCoverage"] = cov
			}
		}
		execution = execObj
		if get("includeSearchMetadata") != "false" {
			for _, row := range rows {
				row["search"] = f.expr.presentation(row, row["_score"])
			}
		}
	}
	if get("raw") != "1" {
		for _, row := range rows {
			delete(row, "rawJson")
		}
	}
	return object{"messages": removeScore(rows), "nextCursor": next, "search": execution, "pagination": object{"complete": next == nil, "pagesFetched": 1, "returnedMessageCount": len(rows), "truncated": false}}, nil
}

func validPosition(p object, ranked bool) bool {
	if !cursorInt(p["messageTime"]) || txt(p["messageId"]) == "" || txt(p["accountId"]) == "" || txt(p["groupId"]) == "" {
		return false
	}
	score, hasScore := p["relevance"]
	mode, hasMode := p["searchMode"]
	model, hasModel := p["embeddingModel"]
	if !ranked {
		return !hasScore && !hasMode && !hasModel
	}
	if _, ok := score.(float64); !ok {
		return false
	}
	if !hasMode || mode == "lexical" {
		return !hasModel
	}
	return (mode == "semantic" || mode == "hybrid") && txt(model) != ""
}

func (s *Server) buckets(r *request, f selection) (any, error) {
	period := r.q.Get("period")
	type slotRow struct {
		Slot  int64 `gorm:"column:slot"`
		Count int64 `gorm:"column:count"`
	}
	joinUsers := f.expr != nil && f.expr.usesUsersTableWithLookup(f.accountID, f.users)
	var scanned []slotRow
	err := f.stage1Query(s.gdb(r.Context()), joinUsers).
		Where(clause.Neq{Column: clause.Column{Raw: true, Name: "m.message_time"}, Value: nil}).
		Select("FLOOR(m.message_time::double precision / 900.0)::bigint AS slot, COUNT(*) AS count").
		Group("slot").
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int64, len(scanned))
	for _, b := range scanned {
		t := time.Unix(b.Slot*900, 0).In(s.location)
		var label string
		switch period {
		case "weekly":
			isoYear, isoWeek := t.ISOWeek()
			label = fmt.Sprintf("%04d-W%02d", isoYear, isoWeek)
		case "monthly":
			label = t.Format("2006-01")
		default:
			label = t.Format("2006-01-02")
		}
		counts[label] += b.Count
	}
	labels := make([]string, 0, len(counts))
	for label := range counts {
		labels = append(labels, label)
	}
	slices.Sort(labels)
	rows := make([]object, 0, len(labels))
	for _, label := range labels {
		rows = append(rows, object{"label": label, "count": counts[label]})
	}
	return object{"buckets": rows}, nil
}
