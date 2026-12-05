package viewer

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"weibogroup/internal/jsvalue"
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

const audioSQL = `(m.media_type=4 or exists(select 1 from message_assets ma where ma.account_id=m.account_id and ma.group_id=m.group_id and ma.message_id=m.message_id and (ma.asset_type='audio' or (ma.asset_type='fid' and ma.title='__weibo_audio__'))))`
const shareItems = `jsonb_array_elements(case when jsonb_typeof(m.raw_json->'url_objects')='array' then m.raw_json->'url_objects' else '[]'::jsonb end) item`
const packetKinds = `('red_envelope','redpacket','red_packet')`

// Keep these four object-chain levels in step with isPacket and the released SQL.
const packetSQL = `m.media_type=13 and (jsonb_typeof(m.raw_json->'red_envelope')='object' or jsonb_typeof(m.raw_json->'redpacket')='object' or jsonb_typeof(m.raw_json->'red_packet')='object'
 or not exists(select 1 from ` + shareItems + ` where jsonb_typeof(item)='object' and item<>'{}'::jsonb)
 or exists(select 1 from ` + shareItems + ` where item->>'object_type' in ` + packetKinds + `
 or item#>>'{object,object_type}' in ` + packetKinds + ` or item#>>'{object,object,object_type}' in ` + packetKinds + ` or item#>>'{object,object,object,object_type}' in ` + packetKinds + `))`

var mediaSQL = map[string]string{"image": "m.media_type=1", "img": "m.media_type=1", "video": "m.media_type=10", "file": "m.media_type=5", "audio": audioSQL, "voice": audioSQL, "link": "m.media_type=11", "url": "m.media_type=11", "emoticon": "m.media_type in (9,15)", "emoji": "m.media_type in (9,15)", "text": "coalesce(m.media_type,0)=0", "system": "m.is_system=1", "system_notice": "m.is_system=1", "recall": "m.message_type=344", "red_envelope": packetSQL, "redenvelope": packetSQL, "hongbao": packetSQL}

type bindings []any

func (b *bindings) add(x any) string { *b = append(*b, x); return fmt.Sprintf("$%d", len(*b)) }
func contentPredicate(term, pattern, param string) string {
	exact := "m.content like " + pattern
	if utf8.RuneCountInString(term) == 2 {
		return "(weibogroup_text_bigrams(m.content) @> array[" + param + "]::text[] and " + exact + ")"
	}
	return exact
}

// As in scopedBigramCandidateKeys, known profile names resolve to a small
// UID array before the message scan. This permits a BitmapOr over all three
// candidate indexes. Sender names and UID matches remain account-local.
func shortCandidates(a atom, account, pattern, term string, b *bindings) string {
	// With no account filter a UID can occur in multiple accounts. Restrict
	// the candidate UID array to the owner, and recheck the joined profile
	// so a matching name in one account does not qualify another account's row.
	profiles := "select p.uid from users p join accounts pa using(account_id) where pa.owner_user_id=$1"
	if account != "" {
		profiles += " and p.account_id=" + b.add(account)
	}
	profiles += " and strpos(p.screen_name," + term + ")>0"
	named := "m.sender_uid=any(array(" + profiles + "))"
	historical := "(weibogroup_text_bigrams(m.sender_name)||weibogroup_text_bigrams(m.sender_uid)) @> array[" + term + "]::text[]"
	// The bigram indexes supply candidates; keep the same literal tests for
	// both historical and profile names, including within a negated expression.
	sender := "((" + historical + " or " + named + ") and (m.sender_name like " + pattern + " or m.sender_uid like " + pattern + " or u.screen_name like " + pattern + "))"
	if a.kind == "sender" {
		return sender
	}
	return "(" + contentPredicate(a.term, pattern, term) + " or " + sender + ")"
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

func (e *expr) condition(b *bindings, account string, positive bool, scores *[]string) string {
	switch e.op {
	case "and", "or":
		return "(" + e.left.condition(b, account, positive, scores) + " " + e.op + " " + e.right.condition(b, account, positive, scores) + ")"
	case "not":
		return "(not " + e.left.condition(b, account, !positive, scores) + ")"
	}
	a := e.atom
	if a.kind == "media" {
		return "coalesce((" + mediaSQL[a.term] + "),false)"
	}
	fields := []string{"m.content", "m.sender_name", "m.sender_uid", "u.screen_name"}
	weights := []string{"3.0", "1.5", "1.0", "1.5"}
	if a.kind == "sender" {
		fields = fields[1:]
		weights = []string{"2.0", "1.5", "2.0"}
	}
	tests, points, sims := []string{}, []string{}, []string{}
	pattern := b.add(like(a.term))
	term := ""
	shortTerm := utf8.RuneCountInString(a.term) == 2
	if positive || shortTerm {
		term = b.add(a.term)
	}
	for i, f := range fields {
		col := "coalesce(" + f + ",'')"
		test := col + " like " + pattern
		tests = append(tests, test)
		if positive {
			points = append(points, "case when "+test+" then "+weights[i]+" else 0 end")
			sims = append(sims, "similarity("+col+","+term+")")
		}
	}
	if positive {
		*scores = append(*scores, "("+strings.Join(points, "+")+"+greatest("+strings.Join(sims, ",")+"))")
	}
	if shortTerm {
		filter := shortCandidates(a, account, pattern, term, b)
		if !positive {
			return "coalesce(" + filter + ",false)"
		}
		return filter
	}
	return "(" + strings.Join(tests, " or ") + ")"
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
