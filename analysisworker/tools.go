package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

func definition(name, description string, fields object, required ...string) object {
	schema := object{"type": "object", "additionalProperties": false, "properties": fields}
	if len(required) > 0 {
		schema["required"] = required
	}
	return object{"type": "function", "name": name, "description": description, "parameters": schema}
}
func (a *analysis) tools() []object {
	if a.j.kind != "ask" {
		return nil
	}
	date := object{"type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"}
	fields := object{}
	rangeHint := "仅限当前账号和群。"
	if a.scope.mode != "unsupported" {
		fields["from"] = date
		fields["to"] = date
		rangeHint += " 日期必须成对提供。"
	}
	if a.scope.mode == "approved" {
		rangeHint += "批准范围为 " + a.start + " 至 " + a.end + "，省略日期使用批准范围。"
	}
	if a.scope.mode == "group-archive" {
		rangeHint += "省略日期时搜索当前群的整个归档，搜索必须给出主题关键词。"
	}
	defs := []object{definition("count_chat_messages", "精确统计数据库中已归档消息数量。"+rangeHint, fields)}
	if !(a.report && a.scope.mode == "approved" && !a.truncated) {
		props := object{"sender": object{"type": "string", "maxLength": 200}, "query": object{"type": "string", "maxLength": 500}, "limit": object{"type": "integer", "minimum": 1, "maximum": 50}, "cursor": object{"type": "string", "maxLength": 4096}}
		for k, v := range fields {
			props[k] = v
		}
		var required []string
		if a.scope.mode == "group-archive" {
			required = []string{"query"}
		}
		defs = append(defs, definition("search_chat_messages", "检索归档中的原文、发送者和引用。关键词使用相关性排序，没有关键词则按时间。返回 nextCursor 时保持筛选条件继续。"+rangeHint, props, required...))
	}
	if a.j.write {
		defs = append(defs, definition("send_chat_message", "仅当用户明确要求时，向当前分析的群组发送用户指定的原文；账号和群组由服务端固定。", object{"content": object{"type": "string", "minLength": 1, "maxLength": 5000}}, "content"))
	}
	return defs
}
func (a *analysis) complete(ctx context.Context, s *modelSession) (string, error) {
	allowed := map[string]bool{}
	for _, d := range s.definitions {
		allowed[str(d["name"])] = true
	}
	toolWindow := max(30*time.Minute, time.Duration(a.c.Timeout)*time.Millisecond*3)
	deadline := time.Now().Add(toolWindow)
	turnNum := 0
	for {
		turnNum++
		header := ""
		if a.chunks > 1 || turnNum > 1 {
			header = "综合推理"
		}
		t, err := a.runTurn(ctx, s, header, true)
		if err != nil {
			return "", err
		}
		if len(t.calls) == 0 {
			return t.text, nil
		}
		if len(allowed) == 0 {
			return "", errors.New("provider returned unexpected tool call")
		}
		results := make([]string, 0, len(t.calls))
		for _, c := range t.calls {
			result := ""
			if !allowed[c.name] {
				result = encode(object{"error": "tool is not available"})
			} else if a.budget <= 0 || time.Now().After(deadline) {
				result = encode(object{"error": "tool budget exhausted"})
			} else {
				v, err := a.runTool(ctx, c)
				if err != nil {
					var f *failure
					if errors.As(err, &f) {
						return "", f
					}
					result = encode(object{"error": err.Error()})
				} else {
					result = encode(v)
				}
			}
			if nchars(result) > a.budget {
				result = encode(object{"truncated": true, "error": "Tool result exceeded remaining evidence budget"})
			}
			a.budget -= nchars(result)
			results = append(results, result)
		}
		s.continueWith(t, results)
		if a.budget <= 0 || time.Now().After(deadline) {
			s.definitions = nil
			clear(allowed)
		}
	}
}
func (a *analysis) runTool(ctx context.Context, c toolCall) (object, error) {
	var args object
	if json.Unmarshal([]byte(c.args), &args) != nil || args == nil {
		return nil, errors.New("expected tool argument object")
	}
	if c.name == "send_chat_message" {
		text := strings.TrimSpace(str(args["content"]))
		if !a.j.write || a.j.kind != "ask" || len(args) != 1 || text == "" || nchars(text) > 5000 {
			return nil, errors.New("invalid message content or scope")
		}
		return a.send(ctx, text)
	}
	for key, v := range args {
		switch key {
		case "from", "to":
			if a.scope.mode == "unsupported" {
				return nil, errors.New("date override is not allowed in this scope")
			}
		case "query", "limit", "sender", "cursor":
			if c.name != "search_chat_messages" {
				return nil, errors.New("unsupported count filter")
			}
		default:
			return nil, errors.New("unknown tool argument")
		}
		if key != "limit" {
			s, ok := v.(string)
			if !ok || nchars(s) > map[string]int{"from": 10, "to": 10, "sender": 200, "query": 500, "cursor": 4096}[key] {
				return nil, errors.New("invalid tool string")
			}
		}
	}
	from, to := str(args["from"]), str(args["to"])
	if (from == "") != (to == "") {
		return nil, errors.New("from and to must be provided together")
	}
	if from == "" {
		if a.scope.mode != "group-archive" {
			from, to = a.start, a.end
		}
	} else if a.scope.mode == "approved" && (from < a.start || to > a.end) || a.end != "" && to > a.end {
		return nil, errors.New("dates outside approved history range")
	}
	lo, hi, bad := dayRange(from, to, a.z)
	if bad != nil {
		return nil, errors.New(bad.Error)
	}
	gdb, err := a.w.orm()
	if err != nil {
		return nil, err
	}
	out := object{"effectiveRange": object{"fromEpochSeconds": lo, "toEpochSeconds": hi}, "timezone": a.z.String(), "rangeMode": "group-history"}
	if a.scope.mode == "unsupported" {
		out["rangeMode"] = "selected-range"
	}
	if c.name == "count_chat_messages" {
		var n int64
		err := ownedMessageScope(gdb.WithContext(ctx), a.j.owner, a.j.account, a.j.group, lo, hi).Count(&n).Error
		out["messageCount"] = int(n)
		out["appliedDates"] = object{"from": from, "to": to}
		return out, err
	}
	query, sender := strings.TrimSpace(str(args["query"])), strings.TrimSpace(str(args["sender"]))
	if query == "" && a.scope.mode == "group-archive" {
		return nil, errors.New("query is required for whole-group topic search")
	}
	limit := 50
	auto := query == "" && args["limit"] == nil
	if auto {
		limit = 20000
	}
	if n, ok := args["limit"]; ok {
		f, ok := n.(float64)
		if !ok || f != math.Trunc(f) || f < 1 || f > 50 {
			return nil, errors.New("invalid page limit")
		}
		limit = int(f)
	}
	filter := encode([]any{lo, hi, query, sender})
	page := continuation{filter: filter, mode: "lexical"}
	continuing := str(args["cursor"])
	if continuing != "" {
		var ok bool
		page, ok = a.next[continuing]
		if !ok || filter != page.filter {
			return nil, errors.New("invalid continuation for this query")
		}
	}
	results := page.results
	if query == "" {
		var err error
		results, err = readRecordsGorm(applySenderFilter(ownedMessageQuery(gdb.WithContext(ctx), a.j.owner, a.j.account, a.j.group, lo, hi), a.j.account, sender).
			Order(orderBy(false)).
			Limit(limit + 1).
			Offset(page.at))
		if err != nil {
			return nil, err
		}
	} else if continuing == "" || page.mode == "lexical" {
		var err error
		results, page.mode, page.bounded, err = a.ranked(ctx, gdb, lo, hi, sender, query, limit, page.at, continuing != "")
		if err != nil {
			return nil, err
		}
		if page.mode == "hybrid" {
			page.results = results
		}
	} else {
		results = results[page.at:]
	}
	messages := []object{}
	size := 0
	budget := max(5000, a.c.MaxInput/7-100)
	for _, r := range results {
		if len(messages) >= limit {
			break
		}
		m := object{"messageId": r.ID, "messageTime": r.At, "senderUid": r.UID, "senderName": r.Sender, "content": clip(r.Text, 4000), "messageKind": r.Kind}
		if r.At != nil {
			m["messageTimeLocal"] = time.Unix(*r.At, 0).In(a.z).Format("2006-01-02 15:04")
		}
		if r.Quote != nil {
			m["quote"] = r.Quote
		}
		if nchars(r.Text) > 4000 {
			m["contentTruncated"] = true
		}
		n := nchars(encode(m))
		if size+n > min(budget, max(0, a.budget-1100)) {
			break
		}
		size += n
		messages = append(messages, m)
		a.ids[r.ID] = true
	}
	more := len(messages) < len(results)
	var next any
	if more && len(messages) > 0 {
		page.at += len(messages)
		token := uuid.NewString()
		a.next[token] = page
		next = token
	}
	out["messages"] = messages
	out["returnedMessageCount"] = len(messages)
	out["nextCursor"] = next
	out["hasMore"] = more
	out["autoPaginated"] = auto
	out["pagesFetched"] = max(1, (len(messages)+49)/50)
	out["paginationComplete"] = !more && !page.bounded
	out["paginationTruncated"] = more || page.bounded
	out["candidateSetTruncated"] = page.bounded
	out["appliedFilters"] = object{"sender": optionalString(sender), "query": optionalString(query), "from": optionalString(first(str(args["from"]), a.scope.from)), "to": optionalString(first(str(args["to"]), a.scope.to)), "selectedRangeDefaulted": args["from"] == nil && a.scope.mode != "approved" && a.scope.mode != "group-archive"}
	out["search"] = object{"appliedMode": page.mode, "semanticApplied": page.mode == "hybrid"}
	if query != "" {
		out["ordering"] = "relevance_descending"
		out["resultScope"] = "lexical_relevance_page"
		if page.mode == "hybrid" {
			out["resultScope"] = "bounded_candidate_discovery"
		}
	} else {
		out["ordering"] = "chronological_ascending"
		out["resultScope"] = "chronological_archive_page"
		if auto && !more {
			out["resultScope"] = "complete_chronological_archive"
		}
	}
	return out, nil
}
func applySenderFilter(q *gorm.DB, accountID, sender string) *gorm.DB {
	if sender == "" {
		return q
	}
	pat := "%" + escapeLike.Replace(sender) + "%"
	userSub := "u.screen_name LIKE ?"
	userArgs := []any{pat}
	if accountID != "" {
		userSub = "m.sender_uid = ANY(ARRAY(SELECT uid FROM users WHERE account_id = ? AND screen_name LIKE ?))"
		userArgs = []any{accountID, pat}
	}
	if utf8.RuneCountInString(sender) == 2 {
		args := append([]any{sender, pat, pat}, userArgs...)
		return q.Where(
			"((weibogroup_text_bigrams(m.sender_name) || weibogroup_text_bigrams(m.sender_uid)) @> ARRAY[?]::text[] AND (m.sender_name LIKE ? OR m.sender_uid LIKE ?)) OR "+userSub,
			args...,
		)
	}
	args := append([]any{pat, pat}, userArgs...)
	return q.Where("m.sender_uid LIKE ? OR m.sender_name LIKE ? OR "+userSub, args...)
}

func (a *analysis) ranked(ctx context.Context, gdb *gorm.DB, lo, hi *int64, sender, query string, limit, offset int, lexicalOnly bool) ([]record, string, bool, error) {
	cfg := a.w.cfg.Semantic
	cap := min(2000, max(1, cfg.CandidateLimit))
	expr, predExpr, scoreExpr, err := compileExpression(query, a.j.account)
	if err != nil {
		return nil, "", false, err
	}
	lexical := func(n, skip int) ([]record, error) {
		q := applySenderFilter(ownedMessageQuery(gdb.WithContext(ctx), a.j.owner, a.j.account, a.j.group, lo, hi), a.j.account, sender).
			Where(predExpr).
			Order(clause.Expr{SQL: scoreExpr.SQL + " DESC", Vars: scoreExpr.Vars}).
			Order(orderBy(true)).
			Limit(n).
			Offset(skip)
		return readRecordsGorm(q)
	}
	fallback := func() ([]record, string, bool, error) {
		rows, err := lexical(limit+1, offset)
		return rows, "lexical", false, err
	}
	if lexicalOnly || !cfg.Enabled || cfg.APIKey == "" || expr.complex || len(expr.terms) == 0 {
		return fallback()
	}
	address, err := endpoint(cfg.BaseURL, "embeddings")
	if err != nil {
		return fallback()
	}
	dims := cfg.Dimensions
	if dims <= 0 {
		dims = 1536
	}
	fetch, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	r, err := postJSON(fetch, address, map[string]string{"Authorization": "Bearer " + cfg.APIKey}, object{"model": cfg.Model, "input": []string{strings.Join(expr.terms, " ")}, "dimensions": dims}, 2<<20)
	if err != nil {
		return fallback()
	}
	items := array(r["data"])
	if len(items) == 0 {
		return fallback()
	}
	vec := array(obj(items[0])["embedding"])
	if len(vec) != dims {
		return fallback()
	}
	// An exact Boolean or metadata filter must also constrain vector candidates.
	semQ := gdb.WithContext(ctx).Table("message_embeddings AS e").
		Joins("JOIN messages AS m ON m.account_id = e.account_id AND m.group_id = e.group_id AND m.message_id = e.message_id").
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0", a.j.account, a.j.group).
		Where("EXISTS (?)", ownedAccountExists(gdb, a.j.owner)).
		Where("e.model = ? AND e.status = ? AND e.source_revision = m.embedding_revision AND e.embedding IS NOT NULL", cfg.Model, "ready")
	semQ = applySenderFilter(applyDateBounds(semQ, lo, hi), a.j.account, sender)
	if expr.explicit || expr.filters || sender != "" {
		semQ = semQ.Where(predExpr)
	}
	semQ = semQ.Order(clause.Expr{SQL: "e.embedding <=> ?::vector", Vars: []any{encode(vec)}}).Limit(cap + 1)
	sem, err := readRecordsGorm(semQ)
	if err != nil {
		return nil, "", false, err
	}
	if len(sem) == 0 {
		return fallback()
	}
	lex, err := lexical(cap+1, 0)
	if err != nil {
		return nil, "", false, err
	}
	truncated := false
	scores := map[string]float64{}
	records := map[string]record{}
	lw, sw := cfg.LexicalWeight, cfg.SemanticWeight
	if lw+sw == 0 {
		lw, sw = .45, .55
	}
	for idx, list := range [][]record{lex, sem} {
		if len(list) > cap {
			truncated = true
			list = list[:cap]
		}
		for n, m := range list {
			weight := lw
			if idx == 1 {
				weight = sw
			}
			scores[m.ID] += weight / float64(61+n)
			records[m.ID] = m
		}
	}
	out := make([]record, 0, len(records))
	for _, m := range records {
		out = append(out, m)
	}
	slices.SortFunc(out, func(x, y record) int {
		if scores[x.ID] > scores[y.ID] {
			return -1
		}
		if scores[x.ID] < scores[y.ID] {
			return 1
		}
		if x.At != nil && y.At != nil {
			if *x.At > *y.At {
				return -1
			}
			if *x.At < *y.At {
				return 1
			}
		}
		return -strings.Compare(models.MessageIDOrderKey(x.ID), models.MessageIDOrderKey(y.ID))
	})
	return out, "hybrid", truncated, nil
}

func optionalString(s string) any {
	if s == "" {
		return nil
	}
	return s
}
