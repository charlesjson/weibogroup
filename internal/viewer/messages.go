package viewer

import (
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

const messageFrom = ` from messages m join accounts a on a.account_id=m.account_id left join users u on u.account_id=m.account_id and u.uid=m.sender_uid `
const messageFields = `
 m.account_id "accountId",m.group_id "groupId",g.name "groupName",m.message_id "messageId",
 m.message_time "messageTime",
 m.sender_uid "senderUid",coalesce(nullif(m.sender_name,''),nullif(u.screen_name,'')) "senderName",
 u.avatar_url "senderAvatarUrl",u.profile_url "senderProfileUrl",m.content,
 m.message_type "messageType",m.sub_type "subType",m.media_type "mediaType",
 m.recall_status "recallStatus",m.is_recalled=1 "isRecalled",m.is_system=1 "isSystem",
 m.message_kind "messageKind",m.raw_json "rawJson",m.quote`

type selection struct {
	// GORM '?' bindings with separated filter vs score expressions so two-stage
	// chronological pagination skips similarity(...) during Stage 1 key scans.
	gArgs      bindings
	gWhere     string
	msgArgs    bindings
	msgWhere   string
	gScore     string
	gScoreArgs bindings
	owner      string
	accountID  string
	groupID    string
	senderUID  string
	expr       *expr
	from, to   any
}

func (s *Server) selection(r *request) (selection, error) {
	get := r.q.Get
	f := selection{
		gArgs:     bindings{r.owner},
		gWhere:    "a.owner_user_id = ? AND m.is_deleted = 0",
		msgWhere:  "m.is_deleted = 0",
		gScore:    "0::double precision",
		owner:     r.owner,
		accountID: get("accountId"),
		groupID:   get("groupId"),
		senderUID: get("senderUid"),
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
		gScores := []string{}
		f.gWhere += " AND " + e.conditionGorm(&f.gArgs, r.owner, get("accountId"), true, &gScores, &f.gScoreArgs)
		if len(gScores) > 0 {
			f.gScore = "round((" + strings.Join(gScores, "+") + ")::numeric,6)::double precision"
		}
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
	for _, pair := range [][2]string{{"accountId", "m.account_id"}, {"groupId", "m.group_id"}, {"senderUid", "m.sender_uid"}} {
		if val := get(pair[0]); val != "" {
			f.gWhere += " AND " + pair[1] + " = " + f.gArgs.q(val)
			f.msgWhere += " AND " + pair[1] + " = " + f.msgArgs.q(val)
		}
	}
	for _, day := range []string{"from", "to"} {
		if get(day) == "" {
			continue
		}
		d, err := time.Parse("2006-01-02", get(day))
		if err != nil {
			return f, apiError{400, "INVALID_DATE", "from and to must be valid calendar dates in YYYY-MM-DD format"}
		}
		if d.Year() < 100 {
			d = d.AddDate(1900, 0, 0)
		}
		if day == "to" {
			d = d.Add(24*time.Hour - time.Second)
		}
		_, off := d.In(s.location).Zone()
		_, off = d.Add(-time.Duration(off) * time.Second).In(s.location).Zone()
		epoch := d.Unix() - int64(off)
		op := ">="
		if day == "from" {
			f.from = epoch
		} else {
			op = "<="
			f.to = epoch
		}
		f.gWhere += " AND m.message_time " + op + " " + f.gArgs.q(epoch) + "::bigint"
		f.msgWhere += " AND m.message_time " + op + " " + f.msgArgs.q(epoch) + "::bigint"
	}
	if f.from != nil && f.to != nil && f.from.(int64) > f.to.(int64) {
		return f, apiError{400, "INVALID_RANGE", "from must be earlier than or equal to to"}
	}
	return f, nil
}

type messageHydrateRow struct {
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
	IsSystem         bool    `gorm:"column:is_system"`
	MessageKind      string  `gorm:"column:message_kind"`
	RawJSON          []byte  `gorm:"column:raw_json"`
	Quote            []byte  `gorm:"column:quote"`
	Score            float64 `gorm:"column:_score"`
}

func ptrStr(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

func ptrInt64(p *int64) any {
	if p == nil {
		return nil
	}
	return *p
}

func ptrInt(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

func (r messageHydrateRow) toObject() object {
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
		"groupName":        ptrStr(r.GroupName),
		"messageId":        r.MessageID,
		"messageTime":      ptrInt64(r.MessageTime),
		"senderUid":        ptrStr(r.SenderUID),
		"senderName":       ptrStr(r.SenderName),
		"senderAvatarUrl":  ptrStr(r.SenderAvatarURL),
		"senderProfileUrl": ptrStr(r.SenderProfileURL),
		"content":          ptrStr(r.Content),
		"messageType":      ptrInt(r.MessageType),
		"subType":          ptrInt(r.SubType),
		"mediaType":        ptrInt(r.MediaType),
		"recallStatus":     ptrInt(r.RecallStatus),
		"isRecalled":       r.IsRecalled,
		"isSystem":         r.IsSystem,
		"messageKind":      r.MessageKind,
		"rawJson":          rawVal,
		"quote":            quoteVal,
		"_score":           r.Score,
	}
}

func (s *Server) fetchMessagesByTuples(r *request, tuples [][]any, raw bool, scoreExpr string, scoreArgs []any) ([]object, error) {
	if len(tuples) == 0 {
		return []object{}, nil
	}
	if scoreExpr == "" {
		scoreExpr = "0::double precision"
		scoreArgs = nil
	}
	q := s.gdb(r.Context()).
		Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
		Where("a.owner_user_id = ? AND m.is_deleted = 0 AND (m.account_id, m.group_id, m.message_id) IN ?", r.owner, tuples)

	selectSQL := `m.account_id, m.group_id, g.name AS group_name, m.message_id, m.message_time,
		m.sender_uid, COALESCE(NULLIF(m.sender_name, ''), NULLIF(u.screen_name, '')) AS sender_name,
		u.avatar_url AS sender_avatar_url, u.profile_url AS sender_profile_url, m.content,
		m.message_type, m.sub_type, m.media_type, m.recall_status,
		m.is_recalled = 1 AS is_recalled, m.is_system = 1 AS is_system,
		m.message_kind, m.raw_json, m.quote, ` + scoreExpr + ` AS _score`
	var scanned []messageHydrateRow
	if err := q.Select(selectSQL, scoreArgs...).Scan(&scanned).Error; err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, row := range scanned {
		rows = append(rows, row.toObject())
	}
	return rows, s.hydrate(r, rows, raw)
}

func (f selection) stage1Query(db *gorm.DB, joinUsers bool) *gorm.DB {
	q := db.Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id")
	if joinUsers {
		q = q.Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid")
	}
	return q.Where(f.gWhere, f.gArgs...)
}

func (f selection) selectRows(s *Server, r *request, limit int, asc, rank, raw bool) ([]object, error) {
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

	type candidateKey struct {
		AccountID string  `gorm:"column:account_id"`
		GroupID   string  `gorm:"column:group_id"`
		MessageID string  `gorm:"column:message_id"`
		Score     float64 `gorm:"column:_score"`
	}
	db := s.gdb(r.Context())
	var candidates []candidateKey
	var err error
	if !rank && f.groupID == "" && f.expr == nil && f.senderUID == "" {
		// Account-wide or owner-wide timeline without groupId: take top-K per group
		// via idx_messages_visible_order and merge-sort the tiny per-group heads.
		latOrderKeys := []string{"COALESCE(m.message_time, 0)" + direction, models.MessageIDOrder + direction, "m.message_id" + direction}
		lateral := db.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS _ord_time, "+models.MessageIDOrder+" AS _ord_mid").
			Where("m.account_id = g.account_id AND m.group_id = g.group_id").
			Where(f.msgWhere, f.msgArgs...).
			Order(strings.Join(latOrderKeys, ", ")).
			Limit(limit)
		groupsQ := db.Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Joins("CROSS JOIN LATERAL (?) AS t", lateral).
			Where("a.owner_user_id = ?", f.owner)
		if f.accountID != "" {
			groupsQ = groupsQ.Where("g.account_id = ?", f.accountID)
		}
		outerOrder := []string{"t._ord_time" + direction, "t._ord_mid" + direction, "t.message_id" + direction, "t.account_id" + direction, "t.group_id" + direction}
		err = groupsQ.Select("t.account_id, t.group_id, t.message_id").
			Order(strings.Join(outerOrder, ", ")).
			Limit(limit).
			Scan(&candidates).Error
	} else if !rank && f.expr != nil && f.expr.hasIndexedTextTerm() && f.accountID != "" {
		// Fence indexed lexical search with OFFSET 0 so PostgreSQL plans a GIN
		// BitmapOr before sorting surviving candidates chronologically.
		joinUsers := f.expr.usesUsersTable(f.accountID)
		inner := f.stage1Query(db, joinUsers).
			Select("m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS _ord_time, " + models.MessageIDOrder + " AS _ord_mid").
			Offset(0)
		outerOrder := []string{"c._ord_time" + direction, "c._ord_mid" + direction, "c.message_id" + direction, "c.account_id" + direction, "c.group_id" + direction}
		err = db.Table("(?) AS c", inner).
			Select("c.account_id, c.group_id, c.message_id").
			Order(strings.Join(outerOrder, ", ")).
			Limit(limit).
			Scan(&candidates).Error
	} else {
		joinUsers := rank || (f.expr != nil && f.expr.usesUsersTable(f.accountID))
		q := f.stage1Query(db, joinUsers)
		if rank {
			q = q.Select("m.account_id, m.group_id, m.message_id, "+f.gScore+" AS _score", f.gScoreArgs...)
		} else {
			q = q.Select("m.account_id, m.group_id, m.message_id")
		}
		err = q.Order(strings.Join(orderKeys, ", ")).Limit(limit).Scan(&candidates).Error
	}
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return []object{}, nil
	}

	tuples := make([][]any, len(candidates))
	for i, c := range candidates {
		tuples[i] = []any{c.AccountID, c.GroupID, c.MessageID}
	}
	// Compute similarity score in Stage 2 only for <= limit surviving rows when chronological sort needs metadata.
	stage2Score, stage2ScoreArgs := "", []any(nil)
	if !rank && f.expr != nil && r.q.Get("includeSearchMetadata") != "false" {
		stage2Score, stage2ScoreArgs = f.gScore, f.gScoreArgs
	}
	hydrated, err := s.fetchMessagesByTuples(r, tuples, raw, stage2Score, stage2ScoreArgs)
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

func (f *selection) boundary(op string, t, mid, account, group, score any) {
	k := []string{"COALESCE(m.message_time, 0)", models.MessageIDOrderFor("m.message_id"), "m.message_id"}
	msgK := []string{"COALESCE(m.message_time, 0)", models.MessageIDOrderFor("m.message_id"), "m.message_id"}
	if account != nil {
		k = append(k, "m.account_id", "m.group_id")
		msgK = append(msgK, "m.account_id", "m.group_id")
	}
	if score != nil {
		k = append([]string{f.gScore}, k...)
		f.gArgs = append(f.gArgs, f.gScoreArgs...)
	}
	v := make([]string, 0, 6)
	if score != nil {
		v = append(v, f.gArgs.q(score)+"::double precision")
	}
	v = append(v, f.gArgs.q(t)+"::int", f.gArgs.q(models.MessageIDOrderKey(txt(mid))), f.gArgs.q(mid)+"::text")
	if account != nil {
		v = append(v, f.gArgs.q(account), f.gArgs.q(group))
	}
	f.gWhere += " AND (" + strings.Join(k, ",") + ")" + op + "(" + strings.Join(v, ",") + ")"

	if score == nil {
		mv := make([]string, 0, 5)
		mv = append(mv, f.msgArgs.q(t)+"::int", f.msgArgs.q(models.MessageIDOrderKey(txt(mid))), f.msgArgs.q(mid)+"::text")
		if account != nil {
			mv = append(mv, f.msgArgs.q(account), f.msgArgs.q(group))
		}
		f.msgWhere += " AND (" + strings.Join(msgK, ",") + ")" + op + "(" + strings.Join(mv, ",") + ")"
	}
}

func (f selection) anchor(s *Server, r *request, id string) (int, error) {
	var t int
	err := f.stage1Query(s.gdb(r.Context()), f.expr != nil && f.expr.usesUsersTable(f.accountID)).
		Where("m.message_id = ?", id).
		Select("COALESCE(m.message_time, 0)").
		Take(&t).Error
	return t, err
}

func removeScore(rows []object) []object {
	for _, m := range rows {
		delete(m, "_score")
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
		err := f.stage1Query(s.gdb(r.Context()), f.expr != nil && f.expr.usesUsersTable(f.accountID)).
			Select("m.message_id").
			Order(orderMID).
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
		older := f
		older.gArgs = slices.Clone(f.gArgs)
		older.msgArgs = slices.Clone(f.msgArgs)
		older.boundary("<=", t, id, nil, nil, nil)
		rows, err := older.selectRows(s, r, r.num("before", 30)+1, false, false, get("raw") == "1")
		if err != nil {
			return nil, err
		}
		slices.Reverse(rows)
		f.boundary(">", t, id, nil, nil, nil)
		rest, err := f.selectRows(s, r, r.num("after", 30), true, false, get("raw") == "1")
		return object{"messages": removeScore(append(rows, rest...)), "targetMessageId": id}, err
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
		matchesFilter := e.Version == 2 && e.Filter == key || e.Version == 1 && e.Filter == filter(f.from, f.to)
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
	get := r.q.Get
	rank := get("sort") == "relevance"
	limit := r.num("limit", 100)
	rows, err := f.selectRows(s, r, limit+1, asc, rank, f.expr != nil || get("raw") == "1")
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
		execution = object{"requestedMode": mode, "appliedMode": "lexical", "semanticApplied": false, "fallbackReason": reason, "embeddingModel": nil, "candidateLimit": nil, "semanticCandidateCount": 0, "candidateSetTruncated": false}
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
	joinUsers := f.expr != nil && f.expr.usesUsersTable(f.accountID)
	var scanned []slotRow
	err := f.stage1Query(s.gdb(r.Context()), joinUsers).
		Where("m.message_time IS NOT NULL").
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

// Eligible semantic/hybrid requests that cannot use vector ranking stay on the
// native lexical path. Validation and cursor binding still run in messages.
func requiresVectorService(q url.Values) bool {
	if q.Get("sort") != "relevance" || q.Get("order") == "asc" {
		return false
	}
	text := q.Get("q")
	if len(text) > 2000 {
		return false
	}
	if c := q.Get("cursor"); c != "" {
		if len(c) > 4096 {
			return false
		}
		_, p, ok := unpack(c)
		if !ok || p["searchMode"] == "lexical" {
			return false
		}
	}
	e, err := parseSearch(text)
	return err == nil && e.fallbackReason() == ""
}
