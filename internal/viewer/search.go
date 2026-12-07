package viewer

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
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
				if mediaSQL[value] == "" {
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

const shareItems = `jsonb_array_elements(case when jsonb_typeof(m.raw_json->'url_objects')='array' then m.raw_json->'url_objects' else '[]'::jsonb end) item`
const packetKinds = `('red_envelope','redpacket','red_packet')`

// Keep these four object-chain levels in step with isPacket and the released SQL.
var mediaSQL = map[string]string{
	"image":         "m.media_type=1",
	"img":           "m.media_type=1",
	"video":         "m.media_type=10",
	"file":          "m.media_type=5",
	"audio":         "audio",
	"voice":         "audio",
	"link":          "m.media_type=11",
	"url":           "m.media_type=11",
	"emoticon":      "m.media_type in (9,15)",
	"emoji":         "m.media_type in (9,15)",
	"text":          "coalesce(m.media_type,0)=0",
	"system":        "m.is_system=1",
	"system_notice": "m.is_system=1",
	"recall":        "m.message_type=344",
	"red_envelope":  "red_envelope",
	"redenvelope":   "red_envelope",
	"hongbao":       "red_envelope",
}

type bindings []any

func (b *bindings) q(x any) string { *b = append(*b, x); return "?" }
func contentPredicate(term, pattern string, b *bindings) string {
	if utf8.RuneCountInString(term) == 2 {
		param := b.q(term)
		pat := b.q(pattern)
		return "(weibogroup_text_bigrams(m.content) @> array[" + param + "]::text[] and m.content like " + pat + ")"
	}
	return "m.content like " + b.q(pattern)
}

func audioAssetExistsSubq(db *gorm.DB) *gorm.DB {
	return db.Session(&gorm.Session{NewDB: true}).
		Model(&models.MessageAsset{}).
		Select("1").
		Where("message_assets.account_id = m.account_id AND message_assets.group_id = m.group_id AND message_assets.message_id = m.message_id").
		Where("(message_assets.asset_type = 'audio' OR (message_assets.asset_type = 'fid' AND message_assets.title = '__weibo_audio__'))")
}

func packetMediaPredicate(db *gorm.DB, b *bindings) string {
	nonEmptyObj := db.Session(&gorm.Session{NewDB: true}).
		Table(shareItems).
		Select("1").
		Where("jsonb_typeof(item) = 'object' AND item <> '{}'::jsonb")
	packetItem := db.Session(&gorm.Session{NewDB: true}).
		Table(shareItems).
		Select("1").
		Where("item->>'object_type' IN " + packetKinds +
			" OR item#>>'{object,object_type}' IN " + packetKinds +
			" OR item#>>'{object,object,object_type}' IN " + packetKinds +
			" OR item#>>'{object,object,object,object_type}' IN " + packetKinds)
	return "m.media_type = 13 AND (jsonb_typeof(m.raw_json->'red_envelope') = 'object' OR jsonb_typeof(m.raw_json->'redpacket') = 'object' OR jsonb_typeof(m.raw_json->'red_packet') = 'object' OR NOT EXISTS (" + b.q(nonEmptyObj) + ") OR EXISTS (" + b.q(packetItem) + "))"
}

func mediaPredicate(db *gorm.DB, term string, b *bindings) string {
	switch term {
	case "audio", "voice":
		return "(m.media_type = 4 OR EXISTS (" + b.q(audioAssetExistsSubq(db)) + "))"
	case "red_envelope", "redenvelope", "hongbao":
		return packetMediaPredicate(db, b)
	}
	return mediaSQL[term]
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

func shortCandidatesGorm(db *gorm.DB, a atom, owner, account, termVal, patVal string, b *bindings) string {
	var contentSQL string
	if a.kind != "sender" {
		contentSQL = contentPredicate(termVal, patVal, b)
	}
	historical := "(weibogroup_text_bigrams(m.sender_name) || weibogroup_text_bigrams(m.sender_uid)) @> ARRAY[" + b.q(termVal) + "]::text[]"
	profilesSub := matchingAccountUsersSubq(db, owner, account, "strpos(users.screen_name, ?) > 0", termVal)
	named := "m.sender_uid = ANY(ARRAY(" + b.q(profilesSub) + "))"
	// Bind '?' left-to-right in the exact SQL order of sender.
	senderNamePat := b.q(patVal)
	senderUIDPat := b.q(patVal)
	var senderScreenExpr string
	if account != "" {
		userMatchesSub := matchingAccountUsersSubq(db, owner, account, "users.screen_name LIKE ?", patVal)
		senderScreenExpr = "m.sender_uid = ANY(ARRAY(" + b.q(userMatchesSub) + "))"
	} else {
		senderScreenExpr = "u.screen_name LIKE " + b.q(patVal)
	}
	sender := "((" + historical + " OR " + named + ") AND (m.sender_name LIKE " + senderNamePat + " OR m.sender_uid LIKE " + senderUIDPat + " OR " + senderScreenExpr + "))"
	if a.kind == "sender" {
		return sender
	}
	return "(" + contentSQL + " OR " + sender + ")"
}

func (e *expr) conditionGorm(db *gorm.DB, b *bindings, owner, account string, positive bool, scores *[]string, sb *bindings) string {
	switch e.op {
	case "and", "or":
		return "(" + e.left.conditionGorm(db, b, owner, account, positive, scores, sb) + " " + e.op + " " + e.right.conditionGorm(db, b, owner, account, positive, scores, sb) + ")"
	case "not":
		return "(NOT " + e.left.conditionGorm(db, b, owner, account, !positive, scores, sb) + ")"
	}
	a := e.atom
	if a.kind == "media" {
		return "COALESCE((" + mediaPredicate(db, a.term, b) + "), false)"
	}
	fields := []string{"m.content", "m.sender_name", "m.sender_uid", "u.screen_name"}
	weights := []string{"3.0", "1.5", "1.0", "1.5"}
	if a.kind == "sender" {
		fields = fields[1:]
		weights = []string{"2.0", "1.5", "2.0"}
	}
	pattern := like(a.term)
	if positive && scores != nil && sb != nil {
		points := make([]string, 0, len(fields))
		sims := make([]string, 0, len(fields))
		for i, f := range fields {
			col := "COALESCE(" + f + ", '')"
			points = append(points, "CASE WHEN "+col+" LIKE "+sb.q(pattern)+" THEN "+weights[i]+" ELSE 0 END")
		}
		for _, f := range fields {
			col := "COALESCE(" + f + ", '')"
			sims = append(sims, "similarity("+col+", "+sb.q(a.term)+")")
		}
		*scores = append(*scores, "("+strings.Join(points, "+")+"+greatest("+strings.Join(sims, ",")+"))")
	}
	if utf8.RuneCountInString(a.term) == 2 {
		filter := shortCandidatesGorm(db, a, owner, account, a.term, pattern, b)
		if !positive {
			return "COALESCE(" + filter + ", false)"
		}
		return filter
	}
	if utf8.RuneCountInString(a.term) >= 3 {
		tests := make([]string, 0, 4)
		if a.kind != "sender" {
			tests = append(tests, "m.content LIKE "+b.q(pattern))
		}
		tests = append(tests, "m.sender_name LIKE "+b.q(pattern), "m.sender_uid LIKE "+b.q(pattern))
		if account != "" {
			userMatchesSub := matchingAccountUsersSubq(db, owner, account, "users.screen_name LIKE ?", pattern)
			tests = append(tests, "m.sender_uid = ANY(ARRAY("+b.q(userMatchesSub)+"))")
		} else {
			tests = append(tests, "u.screen_name LIKE "+b.q(pattern))
		}
		filter := "(" + strings.Join(tests, " OR ") + ")"
		if !positive {
			return "COALESCE(" + filter + ", false)"
		}
		return filter
	}
	tests := make([]string, 0, len(fields))
	for _, f := range fields {
		tests = append(tests, "COALESCE("+f+", '') LIKE "+b.q(pattern))
	}
	return "(" + strings.Join(tests, " OR ") + ")"
}

// hasIndexedTextTerm reports whether the filter guarantees at least one positive
// bigram/trgm-indexed predicate across all disjunctive branches.
func (e *expr) hasIndexedTextTerm() bool {
	if e == nil || e.op == "not" {
		return false
	}
	if e.op == "and" {
		return e.left.hasIndexedTextTerm() || e.right.hasIndexedTextTerm()
	}
	if e.op == "or" {
		return e.left.hasIndexedTextTerm() && e.right.hasIndexedTextTerm()
	}
	return (e.atom.kind == "text" || e.atom.kind == "sender") && utf8.RuneCountInString(e.atom.term) >= 2
}

// usesUsersTable reports whether conditionGorm emits any `u.*` reference.
func (e *expr) usesUsersTable(account string) bool {
	if e == nil {
		return false
	}
	if e.op == "not" {
		return e.left.usesUsersTable(account)
	}
	if e.op != "" {
		return e.left.usesUsersTable(account) || e.right.usesUsersTable(account)
	}
	if e.atom.kind == "media" {
		return false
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
		m := fmt.Sprint(row["mediaType"])
		switch a.term {
		case "image", "img":
			hit = m == "1"
		case "audio", "voice":
			hit = m == "4"
			assets, _ := row["assets"].([]object)
			for _, a := range assets {
				if a["assetType"] == "audio" || a["assetType"] == "fid" && a["title"] == "__weibo_audio__" {
					hit = true
				}
			}
		case "video":
			hit = m == "10"
		case "file":
			hit = m == "5"
		case "link", "url":
			hit = m == "11"
		case "emoticon", "emoji":
			hit = m == "9" || m == "15"
		case "system", "system_notice":
			hit = row["isSystem"] == true
		case "recall":
			hit = fmt.Sprint(row["messageType"]) == "344"
		case "text":
			hit = row["mediaType"] == nil || m == "0"
		default:
			raw := obj(row["rawJson"])
			hit = m == "13" && (len(linked(raw)) == 0 || isPacket(raw))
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
	if len(content) > 0 {
		start, end := 0, len(content)
		if len(content) > 240 {
			if len(hits) > 0 && hits[0].Field == "content" {
				start = min(max(0, hits[0].Start-80), len(content)-240)
				end = start + 240
			} else {
				end = 239
			}
		}
		text := string(utf16.Decode(content[start:end]))
		if start > 0 {
			text = "…" + text
		}
		if end < len(content) {
			text += "…"
		}
		snippet = text
	}
	return object{"score": score, "mode": "lexical", "lexicalScore": score, "semanticScore": nil, "snippet": snippet, "highlights": hits}
}
