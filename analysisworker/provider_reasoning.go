package main

import "strings"

var inlineReasoningTagNames = []string{"think", "thought", "thinking", "reasoning"}

type inlineTagSplitter struct {
	inTag           string
	buf             string
	sawTag          bool
	emittedReason   bool
	pendingReasonNL bool
	trimContentLead bool
}

func matchReasoningTagPrefix(lower, prefix string) (tagLen int, partial bool) {
	if strings.HasPrefix(lower, prefix) {
		i := len(prefix)
		// Allow optional whitespace before '>' (e.g. "<think >")
		for i < len(lower) && (lower[i] == ' ' || lower[i] == '\t') {
			i++
		}
		if i == len(lower) {
			return 0, true
		}
		if lower[i] == '>' {
			return i + 1, false
		}
		return 0, false
	}
	if strings.HasPrefix(prefix, lower) {
		return 0, true
	}
	return 0, false
}

func matchOpenReasoningTag(s string) (tagName string, tagLen int, partial bool) {
	if len(s) == 0 || s[0] != '<' {
		return "", 0, false
	}
	lower := strings.ToLower(s)
	for _, name := range inlineReasoningTagNames {
		if n, isPartial := matchReasoningTagPrefix(lower, "<"+name); n > 0 {
			return name, n, false
		} else if isPartial {
			partial = true
		}
	}
	return "", 0, partial
}

func matchCloseReasoningTag(s, tagName string) (tagLen int, partial bool) {
	if len(s) == 0 || s[0] != '<' || tagName == "" {
		return 0, false
	}
	return matchReasoningTagPrefix(strings.ToLower(s), "</"+tagName)
}

func (sp *inlineTagSplitter) emitContent(b *strings.Builder, s string) {
	if s == "" {
		return
	}
	if sp.trimContentLead {
		s = strings.TrimLeft(s, " \t\r\n")
		if s == "" {
			return
		}
		sp.trimContentLead = false
	}
	b.WriteString(s)
}

func (sp *inlineTagSplitter) emitReasoning(b *strings.Builder, s string) {
	if s == "" {
		return
	}
	if sp.pendingReasonNL {
		s = strings.TrimLeft(s, " \t\r\n")
		if s == "" {
			return
		}
		if sp.emittedReason {
			b.WriteString("\n\n")
		}
		sp.pendingReasonNL = false
	}
	if !sp.emittedReason {
		s = strings.TrimLeft(s, " \t\r\n")
		if s == "" {
			return
		}
		sp.emittedReason = true
	}
	b.WriteString(s)
}

func (sp *inlineTagSplitter) feed(chunk string) (reasoningDelta, contentDelta string) {
	if chunk == "" {
		return "", ""
	}
	sp.buf += chunk
	var rOut, cOut strings.Builder
	for len(sp.buf) > 0 {
		if sp.inTag == "" {
			idx := strings.IndexByte(sp.buf, '<')
			if idx < 0 {
				sp.emitContent(&cOut, sp.buf)
				sp.buf = ""
				break
			}
			if idx > 0 {
				sp.emitContent(&cOut, sp.buf[:idx])
				sp.buf = sp.buf[idx:]
			}
			tag, n, partial := matchOpenReasoningTag(sp.buf)
			if n > 0 {
				sp.inTag = tag
				sp.sawTag = true
				sp.pendingReasonNL = sp.emittedReason
				sp.buf = sp.buf[n:]
				continue
			}
			if partial {
				break
			}
			sp.emitContent(&cOut, "<")
			sp.buf = sp.buf[1:]
		} else {
			idx := strings.IndexByte(sp.buf, '<')
			if idx < 0 {
				sp.emitReasoning(&rOut, sp.buf)
				sp.buf = ""
				break
			}
			if idx > 0 {
				sp.emitReasoning(&rOut, sp.buf[:idx])
				sp.buf = sp.buf[idx:]
			}
			n, partial := matchCloseReasoningTag(sp.buf, sp.inTag)
			if n > 0 {
				sp.inTag = ""
				sp.trimContentLead = true
				sp.buf = sp.buf[n:]
				continue
			}
			if partial {
				break
			}
			sp.emitReasoning(&rOut, "<")
			sp.buf = sp.buf[1:]
		}
	}
	return rOut.String(), cOut.String()
}

func (sp *inlineTagSplitter) flush() (reasoningDelta, contentDelta string) {
	if sp.buf == "" {
		return "", ""
	}
	var rOut, cOut strings.Builder
	if sp.inTag != "" {
		sp.emitReasoning(&rOut, sp.buf)
	} else {
		sp.emitContent(&cOut, sp.buf)
	}
	sp.buf = ""
	return rOut.String(), cOut.String()
}

func reasoningTokenBudget(effort string) int {
	switch effort {
	case "minimal":
		return 1024
	case "low":
		return 2048
	case "medium":
		return 8192
	case "high":
		return 16384
	case "max":
		return 32768
	default:
		return 8192
	}
}

func extractThinkTags(text string) (cleaned, reasoning string) {
	var sp inlineTagSplitter
	r1, c1 := sp.feed(text)
	r2, c2 := sp.flush()
	if !sp.sawTag {
		return text, ""
	}
	return strings.TrimSpace(c1 + c2), strings.TrimSpace(r1 + r2)
}

func isReasoningPartType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "thinking", "thought", "reasoning", "reasoning_text", "summary_text":
		return true
	default:
		return false
	}
}

func extractReasoningEntry(item any) string {
	if s := str(item); s != "" {
		return s
	}
	m := obj(item)
	if m == nil {
		return ""
	}
	if strings.EqualFold(str(m["type"]), "reasoning.encrypted") {
		return ""
	}
	return first(
		str(m["text"]),
		str(m["summary"]),
		str(m["thinking"]),
		str(m["thought"]),
		str(m["reasoning"]),
		str(m["content"]),
	)
}

func extractReasoningValues(raw any, trim bool) []string {
	if raw == nil {
		return nil
	}
	add := func(dst []string, s string) []string {
		if trim {
			s = strings.TrimSpace(s)
		}
		if s != "" {
			return append(dst, s)
		}
		return dst
	}
	if s := str(raw); s != "" {
		return add(nil, s)
	}
	if arr := array(raw); len(arr) > 0 {
		out := make([]string, 0, len(arr))
		for _, item := range arr {
			out = add(out, extractReasoningEntry(item))
		}
		return out
	}
	if m := obj(raw); m != nil {
		if strings.EqualFold(str(m["type"]), "reasoning.encrypted") {
			return nil
		}
		var out []string
		if sm := m["summary"]; sm != nil {
			out = append(out, extractReasoningValues(sm, trim)...)
		}
		if len(out) == 0 && m["content"] != nil {
			out = append(out, extractReasoningValues(m["content"], trim)...)
		}
		if len(out) == 0 {
			out = add(out, extractReasoningEntry(m))
		}
		return out
	}
	return nil
}

func extractChatDeltaReasoning(delta object) (text string, usedReasoningContent bool) {
	if delta == nil {
		return "", false
	}
	if rc := str(delta["reasoning_content"]); rc != "" {
		return rc, true
	}
	if vals := extractReasoningValues(delta["reasoning"], false); len(vals) > 0 {
		return strings.Join(vals, ""), false
	}
	if th := str(delta["thought"]); th != "" {
		return th, false
	}
	if tk := str(delta["thinking"]); tk != "" {
		return tk, false
	}
	if vals := extractReasoningValues(delta["reasoning_details"], false); len(vals) > 0 {
		return strings.Join(vals, ""), false
	}
	return "", false
}

func extractContentParts(raw any) (reasoning, content string) {
	if s := str(raw); s != "" {
		return "", s
	}
	arr := array(raw)
	if len(arr) == 0 {
		return "", ""
	}
	var rBuf, cBuf strings.Builder
	for _, item := range arr {
		if s := str(item); s != "" {
			cBuf.WriteString(s)
			continue
		}
		p := obj(item)
		if p == nil {
			continue
		}
		ptype := strings.ToLower(strings.TrimSpace(str(p["type"])))
		isThoughtFlag, _ := p["thought"].(bool)
		if isThoughtFlag || isReasoningPartType(ptype) {
			if txt := first(str(p["thinking"]), str(p["thought"]), str(p["reasoning"]), str(p["text"]), str(p["content"])); txt != "" {
				rBuf.WriteString(txt)
			}
			continue
		}
		if ptype == "" || ptype == "text" || ptype == "output_text" {
			if txt := first(str(p["text"]), str(p["content"])); txt != "" {
				cBuf.WriteString(txt)
			}
		}
	}
	return rBuf.String(), cBuf.String()
}
