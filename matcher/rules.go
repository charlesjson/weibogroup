package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	js "github.com/buke/quickjs-go"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// JavaScript trim() accepts BOM and excludes NEL.
func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return r == '\ufeff' || (r != '\u0085' && unicode.IsSpace(r)) })
}

func lower(s string) string { return cases.Lower(language.Und).String(s) }

type rule struct {
	ID                                                                                         int
	MatchType                                                                                  string
	Keywords, SourceAccounts, SourceGroups, SourceSenderUids, SourceSenderNames, IngestSources []string
	lowerKeywords, lowerSenderNames                                                            []string
}

func (r *rule) prepare() {
	if len(r.Keywords) > 0 && r.MatchType != "regex" {
		r.lowerKeywords = make([]string, len(r.Keywords))
		for i, k := range r.Keywords {
			r.lowerKeywords[i] = lower(k)
		}
	} else {
		r.lowerKeywords = nil
	}
	if len(r.SourceSenderNames) > 0 {
		r.lowerSenderNames = make([]string, len(r.SourceSenderNames))
		for i, s := range r.SourceSenderNames {
			r.lowerSenderNames[i] = lower(s)
		}
	} else {
		r.lowerSenderNames = nil
	}
}

type event struct {
	ID                                     int
	Account, Group, Message, Source, Owner string
}
type payload struct {
	Content, SenderUID, SenderName, GroupName string
	MessageTime                               *int64
}

func parsePayload(raw string) payload {
	var fields map[string]any
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if !json.Valid([]byte(raw)) || dec.Decode(&fields) != nil {
		return payload{}
	}
	asString := func(k string) string { v, _ := fields[k].(string); return v }
	p := payload{Content: trim(asString("content")), SenderUID: asString("senderUid"), SenderName: asString("senderName"), GroupName: asString("groupName")}
	if n, ok := fields["senderUid"].(json.Number); ok {
		p.SenderUID = n.String()
	}
	if n, ok := fields["messageTime"].(json.Number); ok {
		if i, err := n.Int64(); err == nil {
			p.MessageTime = &i
		}
	}
	return p
}

// Only the RegExp primitive uses an embedded ECMAScript engine. Rule text is
// passed as string data, including lookbehind and backreferences.
type regexEngine struct {
	rt   *js.Runtime
	ctx  *js.Context
	test *js.Value
}

func newRegexEngine() *regexEngine {
	rt := js.NewRuntime(js.WithModuleImport(false))
	ctx := rt.NewBareContext()
	fn := ctx.Eval(`(function() {
		var cache = new Map();
		var maxSize = 512;
		return function(pattern, text) {
			var re = cache.get(pattern);
			if (re === undefined) {
				try {
					re = new RegExp(pattern, "i");
				} catch {
					re = null;
				}
				if (cache.size >= maxSize) {
					cache.delete(cache.keys().next().value);
				}
				cache.set(pattern, re);
			}
			if (re === null) return false;
			return re.test(text);
		};
	})()`)
	return &regexEngine{rt, ctx, fn}
}
func (r *regexEngine) close() { r.test.Free(); r.ctx.Close(); r.rt.Close() }
func (r *regexEngine) matches(pattern, text string) bool {
	p := r.ctx.NewString(pattern)
	defer p.Free()
	t := r.ctx.NewString(text)
	defer t.Free()
	this := r.ctx.NewUndefined()
	defer this.Free()
	result := r.test.Execute(this, p, t)
	defer result.Free()
	return result.IsBool() && result.Bool()
}

func clean(values []string) []string {
	out := make([]string, 0, len(values))
	for _, v := range values {
		if s := trim(v); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// A legacy original without provenance can only satisfy a rule that allows
// every selectable source. Empty or partial allow-lists remain restrictive.
func allowsSource(sources []string, source string) bool {
	if source != "unknown" {
		return slices.Contains(sources, source)
	}
	for _, s := range []string{"realtime", "latest-poll", "startup", "catchup", "backfill", "manual-history", "viewer-sync", "viewer-older"} {
		if !slices.Contains(sources, s) {
			return false
		}
	}
	return true
}

// nil means no match. An empty slice is a successful sender-only match.
func (r rule) match(e event, p payload, regex *regexEngine) []string {
	if !allowsSource(r.IngestSources, e.Source) || len(r.SourceAccounts) > 0 && !slices.Contains(r.SourceAccounts, e.Account) || len(r.SourceGroups) > 0 && !slices.Contains(r.SourceGroups, e.Group) {
		return nil
	}
	bySender := len(r.SourceSenderUids)+len(r.SourceSenderNames) > 0
	if bySender {
		uid := trim(p.SenderUID)
		found := slices.Contains(r.SourceSenderUids, uid)
		if uid == "" {
			senderName := lower(trim(p.SenderName))
			if len(r.lowerSenderNames) == len(r.SourceSenderNames) {
				found = slices.Contains(r.lowerSenderNames, senderName)
			} else {
				found = slices.ContainsFunc(r.SourceSenderNames, func(s string) bool { return lower(s) == senderName })
			}
		}
		if !found {
			return nil
		}
	}
	matched := []string{}
	var content string
	if len(r.Keywords) > 0 && r.MatchType != "regex" {
		content = lower(p.Content)
	}
	hasLowerKeywords := len(r.lowerKeywords) == len(r.Keywords)
	for i, k := range r.Keywords {
		var ok bool
		switch r.MatchType {
		case "regex":
			ok = utf16Length(k) <= 200 && regex.matches(k, p.Content)
		case "exact":
			lk := ""
			if hasLowerKeywords {
				lk = r.lowerKeywords[i]
			} else {
				lk = lower(k)
			}
			ok = content == lk
		default:
			lk := ""
			if hasLowerKeywords {
				lk = r.lowerKeywords[i]
			} else {
				lk = lower(k)
			}
			ok = strings.Contains(content, lk)
		}
		if ok {
			matched = append(matched, k)
		}
	}
	if len(matched) == 0 && !(bySender && len(r.Keywords) == 0) {
		return nil
	}
	return matched
}

func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}

var clockPattern = regexp.MustCompile(`^(\d{1,2})(?::(\d{2}))?$`)

func minute(v any) int {
	m := clockPattern.FindStringSubmatch(trim(fmt.Sprint(v)))
	if m == nil {
		return -1
	}
	h, _ := strconv.Atoi(m[1])
	n, _ := strconv.Atoi(m[2])
	if h > 23 || n > 59 {
		return -1
	}
	return h*60 + n
}

type strategy map[string]any

func (s strategy) limits() (throttle, maximum float64) {
	throttle, _ = strconv.ParseFloat(fmt.Sprint(s["throttleSec"]), 64)
	maximum, _ = strconv.ParseFloat(fmt.Sprint(s["maxPerHour"]), 64)
	return throttle, maximum
}

func (s strategy) allows(now time.Time, last, count int64) bool {
	throttle, maximum := s.limits()
	if last != 0 && throttle > 0 && float64(now.Unix()-last) < throttle || maximum > 0 && float64(count) >= maximum {
		return false
	}
	from, to := minute(s["silentFrom"]), minute(s["silentTo"])
	m := now.Hour()*60 + now.Minute()
	if from < 0 || to < 0 || from == to {
		return true
	}
	if from < to {
		return m < from || m >= to
	}
	return m >= to && m < from
}
