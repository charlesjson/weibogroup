package main

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm/clause"
)

// Compile only SQL structure here; every archive search term stays a bound
// parameter. The media predicates are emitted by the shared Drizzle catalog.
type token struct {
	kind, value string
	quoted      bool
}

func lex(raw string) ([]token, error) {
	chars := []rune(raw)
	var tokens []token
	delimiter := func(r rune) bool { return unicode.IsSpace(r) || strings.ContainsRune("()!&|", r) }
	for i := 0; i < len(chars); {
		r := chars[i]
		if unicode.IsSpace(r) {
			i++
			continue
		}
		if strings.ContainsRune("()!", r) {
			tokens = append(tokens, token{kind: string(r)})
			i++
			continue
		}
		if r == '&' || r == '|' {
			if i+1 >= len(chars) || chars[i+1] != r {
				return nil, errors.New("invalid Boolean operator")
			}
			tokens = append(tokens, token{kind: string(r)})
			i += 2
			continue
		}
		var s strings.Builder
		quoted := r == '"'
		hasQuote := false
		for i < len(chars) && !delimiter(chars[i]) {
			if chars[i] != '"' {
				s.WriteRune(chars[i])
				i++
				continue
			}
			prefix := strings.ToLower(s.String())
			if hasQuote || prefix != "" && prefix != "from:" && prefix != "msgtype:" {
				return nil, errors.New("invalid quoted search term")
			}
			hasQuote = true
			i++
			for i < len(chars) && chars[i] != '"' {
				if chars[i] == '\\' {
					i++
					if i >= len(chars) || chars[i] != '"' {
						return nil, errors.New("invalid quoted escape")
					}
				}
				s.WriteRune(chars[i])
				i++
			}
			if i == len(chars) {
				return nil, errors.New("unterminated quoted term")
			}
			i++
			if i < len(chars) && !delimiter(chars[i]) {
				return nil, errors.New("quoted phrase must be separated")
			}
		}
		value := strings.TrimSpace(s.String())
		if value == "" {
			return nil, errors.New("empty search term")
		}
		kind := "term"
		if !hasQuote {
			switch strings.ToUpper(value) {
			case "NOT":
				kind = "!"
			case "AND":
				kind = "&"
			case "OR":
				kind = "|"
			}
		}
		tokens = append(tokens, token{kind, value, quoted})
	}
	return tokens, nil
}

type expression struct {
	accountID                  string
	tokens                     []token
	pos                        int
	predArgs, scoreArgs        []any
	scores, terms              []string
	explicit, complex, filters bool
}

func (e *expression) peek() string {
	if e.pos == len(e.tokens) {
		return ""
	}
	return e.tokens[e.pos].kind
}

var escapeLike = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")

func (e *expression) atom(neg, inNeg bool) (string, error) {
	if e.peek() == "" {
		return "", errors.New("missing search operand")
	}
	t := e.tokens[e.pos]
	e.pos++
	switch t.kind {
	case "!":
		e.complex = true
		p, err := e.atom(!neg, true)
		return "NOT (" + p + ")", err
	case "(":
		p, err := e.parse(1, neg, inNeg)
		if err != nil || e.peek() != ")" {
			return "", errors.New("invalid search parentheses")
		}
		e.pos++
		return "(" + p + ")", nil
	case "term":
	default:
		return "", errors.New("expected search term")
	}
	term := t.value
	low := strings.ToLower(term)
	sender := !t.quoted && strings.HasPrefix(low, "from:")
	if !t.quoted && strings.HasPrefix(low, "msgtype:") {
		p, ok := catalog.Media[strings.TrimSpace(low[8:])]
		if !ok {
			return "", errors.New("unknown msgtype filter")
		}
		e.filters = true
		if !neg && !strings.Contains(p, "ARRAY['text']") {
			return "(" + p + " AND m.\"message_types\" <> ARRAY['text']::text[])", nil
		}
		return "(" + p + ")", nil
	}
	if sender {
		term = strings.TrimSpace(term[5:])
		e.filters = true
		if term == "" {
			return "", errors.New("empty sender filter")
		}
	} else if !neg {
		e.terms = append(e.terms, term)
	}
	fields := []string{"m.sender_name", "m.sender_uid", "u.screen_name"}
	weights := []string{"2", "1.5", "2"}
	if !sender {
		fields = append([]string{"m.content"}, fields...)
		weights = []string{"3", "1.5", "1", "1.5"}
	}
	pat := "%" + escapeLike.Replace(term) + "%"
	var predicates, score, similar []string
	for i, f := range fields {
		if !neg {
			e.scoreArgs = append(e.scoreArgs, pat)
			score = append(score, "CASE WHEN coalesce("+f+" LIKE ?,false) THEN "+weights[i]+" ELSE 0 END")
		}
	}
	if !neg {
		for _, f := range fields {
			e.scoreArgs = append(e.scoreArgs, term)
			similar = append(similar, "similarity(coalesce("+f+",''),?)")
		}
		e.scores = append(e.scores, "("+strings.Join(score, "+")+"+greatest("+strings.Join(similar, ",")+"))")
	}
	if utf8.RuneCountInString(term) == 2 {
		parts := make([]string, 0, 3)
		if !sender {
			e.predArgs = append(e.predArgs, term, pat)
			cond := "(weibogroup_text_bigrams(m.content) @> ARRAY[?]::text[] AND m.content LIKE ?)"
			if inNeg {
				cond = "coalesce(" + cond + ",false)"
			}
			parts = append(parts, cond)
		}
		e.predArgs = append(e.predArgs, term, pat, pat)
		senderLocal := "((weibogroup_text_bigrams(m.sender_name) || weibogroup_text_bigrams(m.sender_uid)) @> ARRAY[?]::text[] AND (m.sender_name LIKE ? OR m.sender_uid LIKE ?))"
		var userCond string
		if e.accountID != "" {
			e.predArgs = append(e.predArgs, e.accountID, pat)
			userCond = "m.sender_uid = ANY(ARRAY(SELECT uid FROM users WHERE account_id = ? AND screen_name LIKE ?))"
		} else {
			e.predArgs = append(e.predArgs, pat)
			userCond = "u.screen_name LIKE ?"
		}
		if inNeg {
			senderLocal = "coalesce(" + senderLocal + ",false)"
			userCond = "coalesce(" + userCond + ",false)"
		}
		parts = append(parts, senderLocal, userCond)
		return "(" + strings.Join(parts, " OR ") + ")", nil
	}
	for _, f := range fields {
		var clauseStr string
		if f == "u.screen_name" && e.accountID != "" {
			e.predArgs = append(e.predArgs, e.accountID, pat)
			clauseStr = "m.sender_uid = ANY(ARRAY(SELECT uid FROM users WHERE account_id = ? AND screen_name LIKE ?))"
		} else {
			e.predArgs = append(e.predArgs, pat)
			clauseStr = f + " LIKE ?"
		}
		if inNeg {
			clauseStr = "coalesce(" + clauseStr + ",false)"
		}
		predicates = append(predicates, clauseStr)
	}
	return "(" + strings.Join(predicates, " OR ") + ")", nil
}
func (e *expression) parse(minimum int, neg, inNeg bool) (string, error) {
	left, err := e.atom(neg, inNeg)
	if err != nil {
		return "", err
	}
	for {
		k := e.peek()
		prec := 2
		op := "AND"
		switch k {
		case "|":
			prec = 1
			op = "OR"
		case "&", "term", "!", "(":
		default:
			return left, nil
		}
		if prec < minimum {
			return left, nil
		}
		if k == "&" || k == "|" {
			e.pos++
			e.explicit = true
			if k == "|" {
				e.complex = true
			}
		}
		right, err := e.parse(prec+1, neg, inNeg)
		if err != nil {
			return "", err
		}
		left = "(" + left + " " + op + " " + right + ")"
	}
}
func compileExpression(query, accountID string) (*expression, clause.Expr, clause.Expr, error) {
	tokens, err := lex(query)
	if err != nil {
		return nil, clause.Expr{}, clause.Expr{}, err
	}
	e := &expression{accountID: accountID, tokens: tokens}
	where, err := e.parse(1, false, false)
	if err != nil || e.pos != len(tokens) {
		return nil, clause.Expr{}, clause.Expr{}, errors.New("invalid search expression")
	}
	score := strings.Join(e.scores, "+")
	if score == "" {
		score = "0.0"
	}
	return e, clause.Expr{SQL: where, Vars: e.predArgs}, clause.Expr{SQL: "round((" + score + ")::numeric,6)", Vars: e.scoreArgs}, nil
}
