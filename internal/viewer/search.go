package viewer

import (
	"slices"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/msgtype"
)

type atom struct{ kind, term string }
type expr struct {
	op          string
	explicit    bool
	atom        atom
	left, right *expr
}
type token struct{ kind, value string }

func syntax(m string) error { return apiError{400, "INVALID_SEARCH", m} }
func lex(raw string) ([]token, error) {
	r := []rune(raw)
	out := []token{}
	delim := func(c rune) bool { return jsvalue.IsSpace(c) || strings.ContainsRune("()&|!", c) }
	for i := 0; i < len(r); {
		c := r[i]
		if jsvalue.IsSpace(c) {
			i++
			continue
		}
		if strings.ContainsRune("()!", c) {
			out = append(out, token{string(c), ""})
			i++
			continue
		}
		if c == '&' || c == '|' {
			if i+1 == len(r) || r[i+1] != c {
				return nil, syntax("expected " + string([]rune{c, c}))
			}
			out = append(out, token{string(c), ""})
			i += 2
			continue
		}
		literal := c == '"'
		quoted := false
		var b strings.Builder
		for i < len(r) && !delim(r[i]) {
			if r[i] != '"' {
				if r[i] == '\\' && i+1 < len(r) && r[i+1] == '"' {
					return nil, syntax("escaped quotes must be inside a quoted phrase")
				}
				b.WriteRune(r[i])
				i++
				continue
			}
			prefix := strings.ToLower(b.String())
			if quoted || (prefix != "" && prefix != "from:" && prefix != "msgtype:") {
				return nil, syntax("quoted phrases must be separated from adjacent terms")
			}
			quoted = true
			i++
			for i < len(r) && r[i] != '"' {
				if r[i] == '\\' {
					i++
					if i == len(r) || r[i] != '"' {
						return nil, syntax(`only \" is a supported quoted escape`)
					}
				}
				b.WriteRune(r[i])
				i++
			}
			if i == len(r) {
				return nil, syntax("unterminated quoted phrase")
			}
			i++
			if i < len(r) && !delim(r[i]) {
				return nil, syntax("quoted phrases must be separated from adjacent terms")
			}
		}
		value := jsvalue.Trim(b.String())
		if value == "" {
			return nil, syntax("empty search term")
		}
		kind := "text"
		if !quoted {
			switch strings.ToUpper(value) {
			case "AND":
				kind = "&"
			case "OR":
				kind = "|"
			case "NOT":
				kind = "!"
			}
		}
		if !literal && kind == "text" {
			low := strings.ToLower(value)
			if strings.HasPrefix(low, "from:") {
				kind = "sender"
				value = jsvalue.Trim(value[5:])
				if value == "" {
					return nil, syntax("from: requires a sender value")
				}
			} else if strings.HasPrefix(low, "msgtype:") {
				kind = "media"
				value = jsvalue.Trim(low[8:])
				if value == "" {
					return nil, syntax("msgtype: requires a media type")
				}
				if mediaTag[value] == "" {
					return nil, syntax("unknown msgtype filter: " + value)
				}
			}
		}
		out = append(out, token{kind, value})
	}
	return out, nil
}

func parseSearch(q string) (*expr, error) {
	tokens, err := lex(q)
	if err != nil {
		return nil, err
	}
	if len(tokens) == 0 {
		return nil, syntax("search query is empty")
	}
	var parse func(int) (*expr, error)
	i := 0
	parse = func(min int) (*expr, error) {
		if i == len(tokens) {
			return nil, syntax("expected a search expression")
		}
		t := tokens[i]
		i++
		var e *expr
		switch t.kind {
		case "!":
			n, err := parse(3)
			if err != nil {
				return nil, err
			}
			e = &expr{op: "not", explicit: true, left: n}
		case "(":
			e, err = parse(0)
			if err != nil {
				return nil, err
			}
			if i == len(tokens) {
				return nil, syntax("expected a search expression")
			}
			if tokens[i].kind != ")" {
				return nil, syntax("missing closing parenthesis")
			}
			i++
			if e != nil {
				e.explicit = true
			}
		case "text", "sender", "media":
			e = &expr{atom: atom{t.kind, t.value}}
		default:
			return nil, syntax("expected a search term")
		}
		for i < len(tokens) && tokens[i].kind != ")" {
			op := "and"
			prec := 2
			explicit := tokens[i].kind == "&" || tokens[i].kind == "|"
			if tokens[i].kind == "|" {
				op = "or"
				prec = 1
			}
			if prec < min {
				break
			}
			if explicit {
				i++
			}
			right, err := parse(prec + 1)
			if err != nil {
				return nil, err
			}
			e = &expr{op: op, explicit: explicit || (e != nil && e.explicit) || (right != nil && right.explicit), left: e, right: right}
		}
		return e, nil
	}
	result, err := parse(0)
	if err == nil && i < len(tokens) {
		return nil, syntax("unexpected closing parenthesis")
	}
	return result, err
}

// Canonical message_types tags matching internal/msgtype and migration 0099.
var mediaTag = map[string]string{
	"image":         "image",
	"img":           "image",
	"图片":            "image",
	"video":         "video",
	"视频":            "video",
	"file":          "file",
	"文件":            "file",
	"audio":         "audio",
	"voice":         "audio",
	"语音":            "audio",
	"link":          "link",
	"url":           "link",
	"链接":            "link",
	"卡片":            "link",
	"emoticon":      "emoticon",
	"emoji":         "emoticon",
	"表情":            "emoticon",
	"text":          "text",
	"文本":            "text",
	"纯文本":           "text",
	"文字":            "text",
	"system":        "system",
	"system_notice": "system",
	"系统":            "system",
	"系统消息":          "system",
	"recall":        "recall",
	"撤回":            "recall",
	"撤回消息":          "recall",
	"red_envelope":  "red_envelope",
	"redenvelope":   "red_envelope",
	"hongbao":       "red_envelope",
	"红包":            "red_envelope",
	"weibo_status":  "weibo_status",
	"微博":            "weibo_status",
	"微博动态":          "weibo_status",
	"微博分享":          "weibo_status",
	"动态":            "weibo_status",
	"转发":            "weibo_status",
}

func contentClause(term, pattern string) clause.Expression {
	if utf8.RuneCountInString(term) == 2 {
		return clause.And(
			clause.Expr{SQL: "weibogroup_text_bigrams(m.content) @> ARRAY[?]::text[]", Vars: []any{term}},
			clause.Like{Column: clause.Column{Raw: true, Name: "m.content"}, Value: pattern},
		)
	}
	return clause.Like{Column: clause.Column{Raw: true, Name: "m.content"}, Value: pattern}
}

func combineScoreExprs(scores []clause.Expr) *clause.Expr {
	if len(scores) == 0 {
		return nil
	}
	parts := make([]string, len(scores))
	var vars []any
	for i, s := range scores {
		parts[i] = "?"
		vars = append(vars, s)
	}
	return &clause.Expr{SQL: strings.Join(parts, "+"), Vars: vars}
}

func mediaPredicate(term string, positive bool) string {
	tag := mediaTag[term]
	if positive && tag != "text" {
		return "(m.message_types @> ARRAY['" + tag + "']::text[] AND m.message_types <> ARRAY['text']::text[])"
	}
	return "(m.message_types @> ARRAY['" + tag + "']::text[])"
}

func matchingAccountUsersSubq(db *gorm.DB, owner, account, cond string, arg any) *gorm.DB {
	q := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.User{}).
		Select("users.uid").
		Joins("JOIN accounts AS pa ON pa.account_id = users.account_id").
		Where("pa.owner_user_id = ?", owner)
	if account != "" {
		q = q.Where("users.account_id = ?", account)
	}
	return q.Where(cond, arg)
}

const maxPreResolvedSearchUsers = 500

type resolvedUserMatch struct {
	resolved bool
	uids     []string
	pairs    [][2]string
}

type userMatchLookup struct {
	account string
	byTerm  map[string]resolvedUserMatch
}

func (e *expr) collectUserTerms(terms map[string]struct{}) {
	if e == nil {
		return
	}
	if e.op == "not" {
		e.left.collectUserTerms(terms)
		return
	}
	if e.op != "" {
		e.left.collectUserTerms(terms)
		e.right.collectUserTerms(terms)
		return
	}
	if e.atom.kind == "text" || e.atom.kind == "sender" {
		terms[e.atom.term] = struct{}{}
	}
}

func (e *expr) hasPositiveMediaType(targets ...string) bool {
	var walk func(node *expr, positive bool) bool
	walk = func(node *expr, positive bool) bool {
		if node == nil {
			return false
		}
		if node.op == "not" {
			return walk(node.left, !positive)
		}
		if node.op != "" {
			return walk(node.left, positive) || walk(node.right, positive)
		}
		if !positive || node.atom.kind != "media" {
			return false
		}
		return slices.Contains(targets, mediaTag[node.atom.term])
	}
	return walk(e, true)
}

// resolveSearchUserMatches resolves users matching each unique text/sender term
// once before Stage 1. When 0 users match (common for content keywords), Stage 1
// omits the users branch and LEFT JOIN users completely; when 1..500 match, Stage 1
// uses a constant IN/ANY predicate so PostgreSQL can plan a pure messages BitmapOr.
func resolveSearchUserMatches(db *gorm.DB, e *expr, owner, account string) *userMatchLookup {
	if db == nil || e == nil || owner == "" {
		return nil
	}
	terms := map[string]struct{}{}
	e.collectUserTerms(terms)
	if len(terms) == 0 {
		return nil
	}
	lookup := &userMatchLookup{
		account: account,
		byTerm:  make(map[string]resolvedUserMatch, len(terms)),
	}
	type userPairRow struct {
		AccountID string `gorm:"column:account_id"`
		UID       string `gorm:"column:uid"`
	}
	for term := range terms {
		pat := like(term)
		q := db.Session(&gorm.Session{NewDB: true}).
			Model(&models.User{}).
			Joins("JOIN accounts AS pa ON pa.account_id = users.account_id").
			Where("pa.owner_user_id = ?", owner).
			Where("users.screen_name LIKE ?", pat)
		if account != "" {
			q = q.Where("users.account_id = ?", account)
			var uids []string
			if err := q.Select("users.uid").Limit(maxPreResolvedSearchUsers + 1).Pluck("users.uid", &uids).Error; err != nil {
				continue
			}
			if len(uids) <= maxPreResolvedSearchUsers {
				lookup.byTerm[term] = resolvedUserMatch{resolved: true, uids: uids}
			}
		} else {
			var rows []userPairRow
			if err := q.Select("users.account_id, users.uid").Limit(maxPreResolvedSearchUsers + 1).Scan(&rows).Error; err != nil {
				continue
			}
			if len(rows) <= maxPreResolvedSearchUsers {
				pairs := make([][2]string, len(rows))
				for i, row := range rows {
					pairs[i] = [2]string{row.AccountID, row.UID}
				}
				lookup.byTerm[term] = resolvedUserMatch{resolved: true, pairs: pairs}
			}
		}
	}
	return lookup
}

func userMatchClause(users *userMatchLookup, term, account string) (clause.Expression, bool) {
	if users == nil {
		return nil, false
	}
	m, ok := users.byTerm[term]
	if !ok || !m.resolved {
		return nil, false
	}
	if account != "" {
		if len(m.uids) == 0 {
			return nil, true
		}
		return clause.Expr{SQL: "m.sender_uid = ANY(?::text[])", Vars: []any{pq.Array(m.uids)}}, true
	}
	if len(m.pairs) == 0 {
		return nil, true
	}
	tuples := make([][]any, len(m.pairs))
	for i, p := range m.pairs {
		tuples[i] = []any{p[0], p[1]}
	}
	return clause.Expr{SQL: "(m.account_id, m.sender_uid) IN ?", Vars: []any{tuples}}, true
}

func shortCandidatesClause(db *gorm.DB, a atom, owner, account, termVal, patVal string, users *userMatchLookup) clause.Expression {
	historical := clause.Expr{
		SQL:  "(weibogroup_text_bigrams(m.sender_name) || weibogroup_text_bigrams(m.sender_uid)) @> ARRAY[?]::text[]",
		Vars: []any{termVal},
	}
	histMatch := clause.And(
		historical,
		clause.Or(
			clause.Like{Column: clause.Column{Raw: true, Name: "m.sender_name"}, Value: patVal},
			clause.Like{Column: clause.Column{Raw: true, Name: "m.sender_uid"}, Value: patVal},
		),
	)

	var senderBranches []clause.Expression
	senderBranches = append(senderBranches, histMatch)
	if userExpr, resolved := userMatchClause(users, termVal, account); resolved {
		if userExpr != nil {
			senderBranches = append(senderBranches, userExpr)
		}
	} else if account != "" {
		userMatchesSub := matchingAccountUsersSubq(db, owner, account, "users.screen_name LIKE ?", patVal)
		senderBranches = append(senderBranches, clause.Expr{SQL: "m.sender_uid = ANY(ARRAY(?))", Vars: []any{userMatchesSub}})
	} else {
		senderBranches = append(senderBranches, clause.Like{Column: clause.Column{Raw: true, Name: "u.screen_name"}, Value: patVal})
	}
	var sender clause.Expression
	if len(senderBranches) == 1 {
		sender = senderBranches[0]
	} else {
		sender = clause.Or(senderBranches...)
	}
	if a.kind == "sender" {
		return sender
	}
	return clause.Or(contentClause(termVal, patVal), sender)
}

func (e *expr) conditionClauseWithUsers(db *gorm.DB, owner, account string, positive bool, scores *[]clause.Expr, users *userMatchLookup) clause.Expression {
	return e.conditionClauseWithUsersRec(db, owner, account, positive, !positive, scores, users)
}

func (e *expr) conditionClauseWithUsersRec(db *gorm.DB, owner, account string, positive, inNeg bool, scores *[]clause.Expr, users *userMatchLookup) clause.Expression {
	switch e.op {
	case "and":
		return clause.And(
			e.left.conditionClauseWithUsersRec(db, owner, account, positive, inNeg, scores, users),
			e.right.conditionClauseWithUsersRec(db, owner, account, positive, inNeg, scores, users),
		)
	case "or":
		return clause.Or(
			e.left.conditionClauseWithUsersRec(db, owner, account, positive, inNeg, scores, users),
			e.right.conditionClauseWithUsersRec(db, owner, account, positive, inNeg, scores, users),
		)
	case "not":
		return clause.Expr{
			SQL:  "(NOT (?))",
			Vars: []any{e.left.conditionClauseWithUsersRec(db, owner, account, !positive, true, scores, users)},
		}
	}
	a := e.atom
	if a.kind == "media" {
		return clause.Expr{SQL: mediaPredicate(a.term, positive)}
	}
	fields := []string{"m.content", "m.sender_name", "m.sender_uid", "u.screen_name"}
	weights := []string{"3.0", "1.5", "1.0", "1.5"}
	if a.kind == "sender" {
		fields = fields[1:]
		weights = []string{"2.0", "1.5", "2.0"}
	}
	pattern := like(a.term)
	if positive && scores != nil {
		points := make([]string, 0, len(fields))
		sims := make([]string, 0, len(fields))
		scoreVars := make([]any, 0, len(fields)*2)
		for i, f := range fields {
			col := "COALESCE(" + f + ", '')"
			points = append(points, "CASE WHEN "+col+" LIKE ? THEN "+weights[i]+" ELSE 0 END")
			scoreVars = append(scoreVars, pattern)
		}
		for _, f := range fields {
			col := "COALESCE(" + f + ", '')"
			sims = append(sims, "similarity("+col+", ?)")
			scoreVars = append(scoreVars, a.term)
		}
		*scores = append(*scores, clause.Expr{
			SQL:  "(" + strings.Join(points, "+") + "+greatest(" + strings.Join(sims, ",") + "))",
			Vars: scoreVars,
		})
	}
	if utf8.RuneCountInString(a.term) == 2 {
		filter := shortCandidatesClause(db, a, owner, account, a.term, pattern, users)
		if inNeg {
			return clause.Expr{SQL: "COALESCE(?, false)", Vars: []any{filter}}
		}
		return filter
	}
	if utf8.RuneCountInString(a.term) >= 3 {
		tests := make([]clause.Expression, 0, 4)
		if a.kind != "sender" {
			tests = append(tests, clause.Like{Column: clause.Column{Raw: true, Name: "m.content"}, Value: pattern})
		}
		tests = append(tests,
			clause.Like{Column: clause.Column{Raw: true, Name: "m.sender_name"}, Value: pattern},
			clause.Like{Column: clause.Column{Raw: true, Name: "m.sender_uid"}, Value: pattern},
		)
		if userExpr, resolved := userMatchClause(users, a.term, account); resolved {
			if userExpr != nil {
				tests = append(tests, userExpr)
			}
		} else if account != "" {
			userMatchesSub := matchingAccountUsersSubq(db, owner, account, "users.screen_name LIKE ?", pattern)
			tests = append(tests, clause.Expr{SQL: "m.sender_uid = ANY(ARRAY(?))", Vars: []any{userMatchesSub}})
		} else {
			tests = append(tests, clause.Like{Column: clause.Column{Raw: true, Name: "u.screen_name"}, Value: pattern})
		}
		filter := clause.Or(tests...)
		if inNeg {
			return clause.Expr{SQL: "COALESCE(?, false)", Vars: []any{filter}}
		}
		return filter
	}
	tests := make([]clause.Expression, 0, len(fields))
	for _, f := range fields {
		if f == "u.screen_name" {
			if userExpr, resolved := userMatchClause(users, a.term, account); resolved {
				if userExpr != nil {
					tests = append(tests, clause.Expr{SQL: "COALESCE(?, false)", Vars: []any{userExpr}})
				}
				continue
			}
		}
		tests = append(tests, clause.Like{Column: clause.Column{Raw: true, Name: "COALESCE(" + f + ", '')"}, Value: pattern})
	}
	return clause.Or(tests...)
}

// hasIndexedFilter reports whether the filter guarantees a positive GIN-indexed
// predicate (2+ char text/sender or non-text message_types) across all branches.
func (e *expr) hasIndexedFilter() bool {
	if e == nil || e.op == "not" {
		return false
	}
	if e.op == "and" {
		return e.left.hasIndexedFilter() || e.right.hasIndexedFilter()
	}
	if e.op == "or" {
		return e.left.hasIndexedFilter() && e.right.hasIndexedFilter()
	}
	if e.atom.kind == "media" {
		tag := mediaTag[e.atom.term]
		return tag != "" && tag != "text"
	}
	return (e.atom.kind == "text" || e.atom.kind == "sender") && utf8.RuneCountInString(e.atom.term) >= 2
}

func (e *expr) usesUsersTableWithLookup(account string, users *userMatchLookup) bool {
	if e == nil {
		return false
	}
	if e.op == "not" {
		return e.left.usesUsersTableWithLookup(account, users)
	}
	if e.op != "" {
		return e.left.usesUsersTableWithLookup(account, users) || e.right.usesUsersTableWithLookup(account, users)
	}
	if e.atom.kind == "media" {
		return false
	}
	if users != nil {
		if m, ok := users.byTerm[e.atom.term]; ok && m.resolved {
			return false
		}
	}
	if account == "" {
		return true
	}
	return utf8.RuneCountInString(e.atom.term) < 2
}
func (e *expr) semanticTerms(positive bool) (text, complex bool) {
	if e.op == "" {
		return positive && e.atom.kind == "text", false
	}
	if e.op == "not" {
		text, _ = e.left.semanticTerms(!positive)
		return text, true
	}
	lt, lc := e.left.semanticTerms(positive)
	rt, rc := e.right.semanticTerms(positive)
	return lt || rt, lc || rc || e.op == "or"
}
func (e *expr) fallbackReason() string {
	text, complex := e.semanticTerms(true)
	if !text {
		return "no_semantic_terms"
	}
	if complex {
		return "complex_expression"
	}
	return ""
}

func (e *expr) collectSemanticInfo(texts *[]string, hasSenderOrMedia *bool) {
	if e == nil {
		return
	}
	if e.op == "" {
		switch e.atom.kind {
		case "text":
			*texts = append(*texts, e.atom.term)
		case "sender", "media":
			*hasSenderOrMedia = true
		}
		return
	}
	e.left.collectSemanticInfo(texts, hasSenderOrMedia)
	e.right.collectSemanticInfo(texts, hasSenderOrMedia)
}

func (e *expr) matches(row object, positive bool) (bool, []atom) {
	if e.op == "not" {
		return e.left.matches(row, !positive)
	}
	if e.op != "" {
		l, a := e.left.matches(row, positive)
		r, b := e.right.matches(row, positive)
		if (e.op == "and") == positive && (!l || !r) {
			return false, nil
		}
		if !l {
			a = nil
		}
		if !r {
			b = nil
		}
		return l || r, append(a, b...)
	}
	a := e.atom
	hit := strings.Contains(txt(row["senderName"]), a.term) || strings.Contains(txt(row["senderUid"]), a.term)
	if a.kind == "text" {
		hit = hit || strings.Contains(txt(row["content"]), a.term)
	}
	if a.kind == "media" {
		tag := mediaTag[a.term]
		if types, ok := row["_messageTypes"].([]string); ok && len(types) > 0 {
			hit = slices.Contains(types, tag)
		} else {
			intPtr := func(v any) *int {
				switch n := v.(type) {
				case int:
					return &n
				case int64:
					iv := int(n)
					return &iv
				case float64:
					iv := int(n)
					return &iv
				}
				return nil
			}
			isSys := 0
			if row["isSystem"] == true {
				isSys = 1
			}
			isRec := 0
			if row["isRecalled"] == true {
				isRec = 1
			}
			hasAudio := false
			assets, _ := row["assets"].([]object)
			for _, asset := range assets {
				if asset["assetType"] == "audio" || (asset["assetType"] == "fid" && asset["title"] == "__weibo_audio__") {
					hasAudio = true
					break
				}
			}
			types := msgtype.Classify(
				intPtr(row["mediaType"]),
				intPtr(row["messageType"]),
				intPtr(row["subType"]),
				isSys,
				isRec,
				txt(row["messageKind"]),
				txt(row["content"]),
				obj(row["rawJson"]),
				hasAudio,
			)
			hit = slices.Contains(types, tag)
		}
	}
	if hit && positive && a.kind != "media" {
		return true, []atom{a}
	}
	return hit == positive, nil
}

type highlight struct {
	Field string `json:"field"`
	Start int    `json:"start"`
	End   int    `json:"end"`
	Text  string `json:"matchedText"`
}

type snippetHighlight struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

func isLowSurrogate(u uint16) bool  { return u >= 0xDC00 && u <= 0xDFFF }
func isHighSurrogate(u uint16) bool { return u >= 0xD800 && u <= 0xDBFF }

func units(s string) int { return len(utf16.Encode([]rune(s))) }
func (e *expr) presentation(row object, score any) object {
	_, atoms := e.matches(row, true)
	hits := []highlight{}
	seen := map[highlight]bool{}
	for _, a := range atoms {
		for _, f := range []string{"content", "senderName", "senderUid"} {
			if a.kind == "sender" && f == "content" {
				continue
			}
			s := txt(row[f])
			base := 0
			for {
				pos := strings.Index(s, a.term)
				if pos < 0 {
					break
				}
				start := base + units(s[:pos])
				h := highlight{f, start, start + units(a.term), a.term}
				if !seen[h] {
					hits = append(hits, h)
					seen[h] = true
				}
				base = h.End
				s = s[pos+len(a.term):]
			}
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.Field != b.Field {
			return a.Field < b.Field
		}
		if a.Start != b.Start {
			return a.Start < b.Start
		}
		return a.End < b.End
	})
	content := utf16.Encode([]rune(txt(row["content"])))
	var snippet any
	snipHits := []snippetHighlight{}
	if len(content) > 0 {
		start, end := 0, len(content)
		if len(content) > 240 {
			if len(hits) > 0 && hits[0].Field == "content" {
				start = min(max(0, hits[0].Start-80), len(content)-240)
				end = start + 240
			} else {
				end = 239
			}
			// Keep UTF-16 surrogate pairs intact so utf16.Decode never emits U+FFFD.
			if start > 0 && start < len(content) && isLowSurrogate(content[start]) {
				start--
			}
			if end > start && end < len(content) && isHighSurrogate(content[end-1]) {
				end--
			}
		}
		text := string(utf16.Decode(content[start:end]))
		prefixUnits := 0
		if start > 0 {
			text = "…" + text
			prefixUnits = 1
		}
		if end < len(content) {
			text += "…"
		}
		snippet = text
		for _, h := range hits {
			if h.Field != "content" {
				continue
			}
			cs := max(h.Start, start)
			ce := min(h.End, end)
			if ce <= cs {
				continue
			}
			sh := snippetHighlight{Start: prefixUnits + (cs - start), End: prefixUnits + (ce - start)}
			if n := len(snipHits); n > 0 && sh.Start <= snipHits[n-1].End {
				if sh.End > snipHits[n-1].End {
					snipHits[n-1].End = sh.End
				}
			} else {
				snipHits = append(snipHits, sh)
			}
		}
	}
	return object{
		"score":             score,
		"mode":              "lexical",
		"matchSource":       "lexical",
		"lexicalScore":      score,
		"semanticScore":     nil,
		"snippet":           snippet,
		"highlights":        hits,
		"snippetHighlights": snipHits,
	}
}
