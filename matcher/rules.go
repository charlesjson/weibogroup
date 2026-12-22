package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	js "github.com/buke/quickjs-go"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"

	"weibogroup/internal/msgtype"
)

// JavaScript trim() accepts BOM and excludes NEL.
func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return r == '\ufeff' || (r != '\u0085' && unicode.IsSpace(r)) })
}

func lower(s string) string { return cases.Lower(language.Und).String(s) }

type rule struct {
	ID                                                                                                       int
	MatchType                                                                                                string
	Keywords, MessageTypes, SourceAccounts, SourceGroups, SourceSenderUids, SourceSenderNames, IngestSources []string
	lowerKeywords, lowerMessageTypes, lowerSenderNames                                                       []string
}

func lowerSlice(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = lower(v)
	}
	return out
}

func (r *rule) prepare() {
	if r.MatchType != "regex" {
		r.lowerKeywords = lowerSlice(r.Keywords)
	} else {
		r.lowerKeywords = nil
	}
	r.lowerMessageTypes = lowerSlice(r.MessageTypes)
	r.lowerSenderNames = lowerSlice(r.SourceSenderNames)
}

type event struct {
	ID                                     int
	Account, Group, Message, Source, Owner string
}
type payload struct {
	Content, SenderUID, SenderName, GroupName string
	MessageTime                               *int64
	MessageTypes                              []string
}

func classifyMessageTypes(
	mediaType, messageType, subType *int,
	isSystem, isRecalled int,
	messageKind, content string,
	rawJSON []byte,
	hasAudioAsset bool,
) []string {
	return msgtype.ClassifyFromRawBytes(
		mediaType,
		messageType,
		subType,
		isSystem,
		isRecalled,
		messageKind,
		content,
		rawJSON,
		hasAudioAsset,
	)
}

func hasNonTextMessageType(types []string) bool {
	return msgtype.HasNonText(types)
}

func parsePayloadOK(raw string) (payload, bool) {
	var fields map[string]any
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if !json.Valid([]byte(raw)) || dec.Decode(&fields) != nil {
		return payload{}, false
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
	return p, true
}

func parsePayload(raw string) payload {
	p, _ := parsePayloadOK(raw)
	return p
}

// Only the RegExp primitive uses an embedded ECMAScript engine. Rule text is
// passed as string data, including lookbehind and backreferences.
const defaultRegexTimeout = 50 * time.Millisecond

type regexEngine struct {
	rt       *js.Runtime
	ctx      *js.Context
	test     *js.Value
	timeout  time.Duration
	deadline atomic.Int64
}

func newRegexEngine() *regexEngine {
	return newRegexEngineWithTimeout(defaultRegexTimeout)
}

func newRegexEngineWithTimeout(timeout time.Duration) *regexEngine {
	if timeout <= 0 {
		timeout = defaultRegexTimeout
	}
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
	eng := &regexEngine{rt: rt, ctx: ctx, test: fn, timeout: timeout}
	rt.SetInterruptHandler(func() int {
		d := eng.deadline.Load()
		if d > 0 && time.Now().UnixNano() >= d {
			return 1
		}
		return 0
	})
	return eng
}

func (r *regexEngine) close() {
	r.deadline.Store(0)
	r.rt.ClearInterruptHandler()
	r.test.Free()
	r.ctx.Close()
	r.rt.Close()
}

func (r *regexEngine) matches(pattern, text string) bool {
	p := r.ctx.NewString(pattern)
	defer p.Free()
	t := r.ctx.NewString(text)
	defer t.Free()
	this := r.ctx.NewUndefined()
	defer this.Free()
	r.deadline.Store(time.Now().Add(r.timeout).UnixNano())
	defer r.deadline.Store(0)
	result := r.test.Execute(this, p, t)
	defer result.Free()
	if result.IsException() {
		_ = r.ctx.Exception()
		return false
	}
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

func (r rule) targetsRedEnvelope() bool {
	return slices.Contains(r.lowerMessageTypes, "red_envelope") || slices.Contains(r.MessageTypes, "red_envelope")
}

func (r rule) evalTier() int {
	if r.targetsRedEnvelope() {
		if r.MatchType == "regex" {
			return 1
		}
		return 0
	}
	if r.MatchType == "regex" {
		return 3
	}
	return 2
}

// sortRulesByPriority stably orders rules so red_envelope rules evaluate first
// and heavy regex rules evaluate last, preserving deterministic DB ordering
// (created_at DESC, id DESC) within each tier.
func sortRulesByPriority(rules []rule) {
	slices.SortStableFunc(rules, func(a, b rule) int {
		return a.evalTier() - b.evalTier()
	})
}

func anyRuleMatches(rules []rule, e event, p payload, regex *regexEngine) bool {
	for _, r := range rules {
		if _, _, ok := r.matchWithTypes(e, p, regex); ok {
			return true
		}
	}
	return false
}

// nil means no match. An empty slice is a successful sender-only or message-type-only match.
func (r rule) match(e event, p payload, regex *regexEngine) []string {
	kws, _, ok := r.matchWithTypes(e, p, regex)
	if !ok {
		return nil
	}
	return kws
}

func (r rule) matchWithTypes(e event, p payload, regex *regexEngine) ([]string, []string, bool) {
	if !allowsSource(r.IngestSources, e.Source) || len(r.SourceAccounts) > 0 && !slices.Contains(r.SourceAccounts, e.Account) || len(r.SourceGroups) > 0 && !slices.Contains(r.SourceGroups, e.Group) {
		return nil, nil, false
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
			return nil, nil, false
		}
	}
	byType := len(r.MessageTypes) > 0
	var matchedTypes []string
	if byType {
		wantTypes := r.lowerMessageTypes
		if len(wantTypes) != len(r.MessageTypes) {
			wantTypes = lowerSlice(r.MessageTypes)
		}
		for _, t := range wantTypes {
			if slices.Contains(p.MessageTypes, t) {
				matchedTypes = append(matchedTypes, t)
			}
		}
		if len(matchedTypes) == 0 {
			return nil, nil, false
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
		if r.MatchType == "regex" {
			ok = utf16Length(k) <= 200 && regex.matches(k, p.Content)
		} else {
			lk := ""
			if hasLowerKeywords {
				lk = r.lowerKeywords[i]
			} else {
				lk = lower(k)
			}
			if r.MatchType == "exact" {
				ok = content == lk
			} else {
				ok = strings.Contains(content, lk)
			}
		}
		if ok {
			matched = append(matched, k)
		}
	}
	if len(matched) == 0 && !((bySender || byType) && len(r.Keywords) == 0) {
		return nil, nil, false
	}
	return matched, matchedTypes, true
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
