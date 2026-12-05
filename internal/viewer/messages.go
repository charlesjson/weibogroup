package viewer

import (
	"database/sql"
	"errors"
	"net/url"
	"slices"
	"strings"
	"time"

	"weibogroup/internal/jsvalue"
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
	args         bindings
	where, score string
	expr         *expr
	from, to     any
}

func (s *Server) selection(r *request) (selection, error) {
	get := r.q.Get
	f := selection{args: bindings{r.owner}, where: "a.owner_user_id=$1 and m.is_deleted=0", score: "0::double precision"}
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
		scores := []string{}
		f.where += " and " + e.condition(&f.args, get("accountId"), true, &scores)
		if len(scores) > 0 {
			f.score = "round((" + strings.Join(scores, "+") + ")::numeric,6)::double precision"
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
			f.where += " and " + pair[1] + "=" + f.args.add(val)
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
		f.where += " and m.message_time" + op + f.args.add(epoch) + "::bigint"
	}
	if f.from != nil && f.to != nil && f.from.(int64) > f.to.(int64) {
		return f, apiError{400, "INVALID_RANGE", "from must be earlier than or equal to to"}
	}
	return f, nil
}

func (f selection) selectRows(s *Server, r *request, limit int, asc, rank, raw bool) ([]object, error) {
	direction := " desc"
	if asc {
		direction = " asc"
	}
	keys := []string{"coalesce(m.message_time,0)", midOrder("m.message_id"), "m.message_id", "m.account_id", "m.group_id"}
	if rank {
		keys = append([]string{f.score}, keys...)
	}
	for i := range keys {
		keys[i] += direction
	}
	query := "select " + messageFields + "," + f.score + ` as "_score" ` + messageFrom + " left join groups g on g.account_id=m.account_id and g.group_id=m.group_id where " + f.where + " order by " + strings.Join(keys, ",") + " limit " + f.args.add(limit)
	rows, err := s.rows(r.Context(), query, f.args...)
	if err != nil {
		return nil, err
	}
	return rows, s.hydrate(r, rows, raw)
}

func (f *selection) boundary(op string, t, mid, account, group, score any) {
	k := []string{"coalesce(m.message_time,0)", midOrder("m.message_id"), "m.message_id"}
	timeParam := f.args.add(t) + "::int"
	midParam := f.args.add(mid) + "::text"
	v := []string{timeParam, midOrder(midParam), midParam}
	if account != nil {
		k = append(k, "m.account_id", "m.group_id")
		v = append(v, f.args.add(account), f.args.add(group))
	}
	if score != nil {
		k = append([]string{f.score}, k...)
		v = append([]string{f.args.add(score) + "::double precision"}, v...)
	}
	f.where += " and (" + strings.Join(k, ",") + ")" + op + "(" + strings.Join(v, ",") + ")"
}

func (f selection) anchor(s *Server, r *request, id string) (int, error) {
	var t int
	err := s.db.QueryRowContext(r.Context(), "select coalesce(m.message_time,0)"+messageFrom+" where "+f.where+" and m.message_id="+f.args.add(id), f.args...).Scan(&t)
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
		err := s.db.QueryRowContext(r.Context(), "select m.message_id"+messageFrom+" where "+f.where+" order by "+orderMID+" limit 1", f.args...).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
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
				if errors.Is(err, sql.ErrNoRows) {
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
		if errors.Is(err, sql.ErrNoRows) {
			return nil, apiError{404, "MESSAGE_NOT_FOUND", "target message was not found"}
		}
		if err != nil {
			return nil, err
		}
		older := f
		older.args = slices.Clone(f.args)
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
	format := "YYYY-MM-DD"
	switch r.q.Get("period") {
	case "weekly":
		format = `IYYY-"W"IW`
	case "monthly":
		format = "YYYY-MM"
	}
	tz := f.args.add(s.cfg.Timezone)
	query := "select label,count(*) count from(select to_char(to_timestamp(m.message_time) at time zone " + tz + ",'" + format + "') label," + f.score + " score" + messageFrom + " where " + f.where + ") t where label is not null group by label order by label"
	rows, err := s.rows(r.Context(), query, f.args...)
	return object{"buckets": rows}, err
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
