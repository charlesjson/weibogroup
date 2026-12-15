package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	_ "github.com/breml/rootcerts"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

type object = map[string]any

func encode(v any) string { b, _ := json.Marshal(v); return string(b) }
func str(v any) string    { s, _ := v.(string); return s }
func obj(v any) object    { o, _ := v.(map[string]any); return o }
func array(v any) []any   { a, _ := v.([]any); return a }

type toolCall struct{ id, name, args string }
type turn struct {
	text      string
	reasoning string
	calls     []toolCall
	raw       []any
	assistant object
	streamed  bool
}

type streamDeltaFunc func(reasoningDelta, contentDelta string)

type httpStatusError struct {
	status int
	body   string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("LLM provider returned HTTP %d", e.status)
}

var inlineReasoningTagNames = []string{"think", "thought", "thinking", "reasoning"}

type inlineTagSplitter struct {
	inTag           string
	buf             string
	sawTag          bool
	emittedReason   bool
	pendingReasonNL bool
	trimContentLead bool
}

func matchOpenReasoningTag(s string) (tagName string, tagLen int, partial bool) {
	if len(s) == 0 || s[0] != '<' {
		return "", 0, false
	}
	lower := strings.ToLower(s)
	for _, name := range inlineReasoningTagNames {
		full := "<" + name + ">"
		if strings.HasPrefix(lower, full) {
			return name, len(full), false
		}
		// Allow optional whitespace before '>' (e.g. "<think >")
		prefix := "<" + name
		if strings.HasPrefix(lower, prefix) && len(lower) > len(prefix) {
			i := len(prefix)
			for i < len(lower) && (lower[i] == ' ' || lower[i] == '\t') {
				i++
			}
			if i == len(lower) {
				partial = true
				continue
			}
			if lower[i] == '>' {
				return name, i + 1, false
			}
		}
		if strings.HasPrefix(full, lower) {
			partial = true
		}
	}
	return "", 0, partial
}

func matchCloseReasoningTag(s, tagName string) (tagLen int, partial bool) {
	if len(s) == 0 || s[0] != '<' || tagName == "" {
		return 0, false
	}
	lower := strings.ToLower(s)
	full := "</" + tagName + ">"
	if strings.HasPrefix(lower, full) {
		return len(full), false
	}
	prefix := "</" + tagName
	if strings.HasPrefix(lower, prefix) && len(lower) > len(prefix) {
		i := len(prefix)
		for i < len(lower) && (lower[i] == ' ' || lower[i] == '\t') {
			i++
		}
		if i == len(lower) {
			return 0, true
		}
		if lower[i] == '>' {
			return i + 1, false
		}
	}
	if strings.HasPrefix(full, lower) {
		return 0, true
	}
	return 0, false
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

type modelSession struct {
	cfg         settings
	system      string
	history     []any
	definitions []object
}

var providerHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func postJSON(ctx context.Context, endpoint string, headers map[string]string, body any, maxBytes int) (object, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(encode(body)))
	if err != nil {
		return nil, &failure{"LLM_PROVIDER_REQUEST_FAILED", "Invalid provider endpoint"}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := providerHTTP.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
		}
		return nil, &failure{"LLM_PROVIDER_REQUEST_FAILED", "LLM provider request failed"}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusBadRequest {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if resp.StatusCode/100 != 2 {
		return nil, &failure{"LLM_PROVIDER_ERROR", fmt.Sprintf("LLM provider returned HTTP %d", resp.StatusCode)}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, int64(maxBytes)+1))
	if err != nil {
		return nil, &failure{"LLM_PROVIDER_RESPONSE_READ_FAILED", "Failed reading provider response"}
	}
	if len(b) > maxBytes {
		return nil, &failure{"LLM_PROVIDER_RESPONSE_TOO_LARGE", "LLM provider response exceeded its size budget"}
	}
	var o object
	if err = json.NewDecoder(bytes.NewReader(b)).Decode(&o); err != nil {
		return nil, &failure{"LLM_PROVIDER_ERROR", "Invalid JSON from provider"}
	}
	return o, nil
}

func isEventStreamContentType(ct string) bool {
	media, _, _ := strings.Cut(ct, ";")
	return strings.EqualFold(strings.TrimSpace(media), "text/event-stream")
}

func clonePayload(src object) object {
	dst := make(object, len(src)+1)
	for k, v := range src {
		if m, ok := v.(object); ok {
			dst[k] = clonePayload(m)
		} else {
			dst[k] = v
		}
	}
	return dst
}

func readSSEStream(r io.Reader, maxBytes int, handle func(eventName, data string) (stop bool, err error)) error {
	var totalBytes int64
	br := bufio.NewReaderSize(r, 16*1024)
	var eventName string
	var dataLines []string

	dispatch := func() (bool, error) {
		if len(dataLines) == 0 {
			eventName = ""
			return false, nil
		}
		payload := strings.Join(dataLines, "\n")
		ev := eventName
		eventName = ""
		dataLines = dataLines[:0]
		if strings.TrimSpace(payload) == "[DONE]" {
			return true, nil
		}
		return handle(ev, payload)
	}

	for {
		line, err := br.ReadString('\n')
		totalBytes += int64(len(line))
		if totalBytes > int64(maxBytes) {
			return &failure{"LLM_PROVIDER_RESPONSE_TOO_LARGE", "LLM provider response exceeded its size budget"}
		}
		if line != "" {
			line = strings.TrimSuffix(line, "\n")
			line = strings.TrimSuffix(line, "\r")
			if line == "" {
				stop, herr := dispatch()
				if herr != nil {
					return herr
				}
				if stop {
					return nil
				}
			} else if strings.HasPrefix(line, ":") {
				// SSE comment / keep-alive
			} else if strings.HasPrefix(line, "event:") {
				eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				d := strings.TrimPrefix(line, "data:")
				d = strings.TrimPrefix(d, " ")
				dataLines = append(dataLines, d)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				_, herr := dispatch()
				return herr
			}
			if errors.Is(err, context.DeadlineExceeded) {
				return &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
			}
			return &failure{"LLM_PROVIDER_RESPONSE_READ_FAILED", "Failed reading provider stream"}
		}
	}
}

func intFromAny(v any, fallback int) int {
	if f, ok := v.(float64); ok {
		return int(f)
	}
	return fallback
}

func parseSSEChatCompletions(r io.Reader, maxBytes int, onDelta streamDeltaFunc) (turn, error) {
	type tcAccum struct {
		id   string
		name strings.Builder
		args strings.Builder
	}
	var (
		finishReason        string
		usedReasoningField  bool
		rawReasoning        strings.Builder
		finalContent        strings.Builder
		splitter            inlineTagSplitter
		toolCalls           = map[int]*tcAccum{}
		nextToolIdx         = 0
	)
	emit := func(rD, cD string) {
		if rD != "" {
			rawReasoning.WriteString(rD)
		}
		if cD != "" {
			finalContent.WriteString(cD)
		}
		if onDelta != nil && (rD != "" || cD != "") {
			onDelta(rD, cD)
		}
	}

	err := readSSEStream(r, maxBytes, func(_, payload string) (bool, error) {
		var ev object
		if jerr := json.Unmarshal([]byte(payload), &ev); jerr != nil {
			return false, nil
		}
		if errObj := obj(ev["error"]); errObj != nil {
			msg := first(str(errObj["message"]), "LLM provider stream error")
			return true, &failure{"LLM_PROVIDER_ERROR", msg}
		}
		choices := array(ev["choices"])
		if len(choices) == 0 {
			return false, nil
		}
		ch := obj(choices[0])
		if fr := str(ch["finish_reason"]); fr != "" {
			finishReason = fr
		}
		delta := obj(ch["delta"])
		if delta == nil {
			return false, nil
		}
		rDelta, rcUsed := extractChatDeltaReasoning(delta)
		if rcUsed {
			usedReasoningField = true
		}
		partReason, partContent := extractContentParts(delta["content"])
		if partReason != "" {
			rDelta += partReason
		}
		tagR, cleanC := splitter.feed(partContent)
		if tagR != "" {
			rDelta += tagR
		}
		emit(rDelta, cleanC)

		for _, rawTC := range array(delta["tool_calls"]) {
			tc := obj(rawTC)
			if tc == nil {
				continue
			}
			idx := intFromAny(tc["index"], -1)
			if idx < 0 {
				id := str(tc["id"])
				matched := -1
				if id != "" {
					for k, existing := range toolCalls {
						if existing.id == id {
							matched = k
							break
						}
					}
				}
				if matched >= 0 {
					idx = matched
				} else {
					idx = nextToolIdx
					nextToolIdx++
				}
			} else if idx >= nextToolIdx {
				nextToolIdx = idx + 1
			}
			acc := toolCalls[idx]
			if acc == nil {
				acc = &tcAccum{}
				toolCalls[idx] = acc
			}
			if id := str(tc["id"]); id != "" {
				acc.id = id
			}
			if fn := obj(tc["function"]); fn != nil {
				if n := str(fn["name"]); n != "" {
					acc.name.WriteString(n)
				}
				if a := str(fn["arguments"]); a != "" {
					acc.args.WriteString(a)
				}
			}
		}
		return false, nil
	})

	rRem, cRem := splitter.flush()
	emit(rRem, cRem)

	t := turn{
		text:      finalContent.String(),
		reasoning: strings.TrimSpace(rawReasoning.String()),
		streamed:  true,
	}
	if splitter.sawTag {
		t.text = strings.TrimSpace(t.text)
	}
	indices := make([]int, 0, len(toolCalls))
	for k := range toolCalls {
		indices = append(indices, k)
	}
	slices.Sort(indices)
	var assistantToolCalls []any
	for _, k := range indices {
		acc := toolCalls[k]
		if acc.name.Len() == 0 && acc.id == "" {
			continue
		}
		tc := toolCall{id: acc.id, name: acc.name.String(), args: acc.args.String()}
		t.calls = append(t.calls, tc)
		assistantToolCalls = append(assistantToolCalls, object{
			"id":   tc.id,
			"type": "function",
			"function": object{
				"name":      tc.name,
				"arguments": tc.args,
			},
		})
	}
	assistant := object{"role": "assistant"}
	if t.text != "" {
		assistant["content"] = t.text
	} else if len(assistantToolCalls) > 0 {
		assistant["content"] = nil
	} else {
		assistant["content"] = ""
	}
	if len(assistantToolCalls) > 0 {
		assistant["tool_calls"] = assistantToolCalls
	}
	if usedReasoningField && t.reasoning != "" {
		assistant["reasoning_content"] = t.reasoning
	}
	t.assistant = assistant

	if err != nil {
		return t, err
	}
	if finishReason == "length" {
		return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
	}
	if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
		return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
	}
	return t, nil
}

func parseSSEResponses(r io.Reader, maxBytes int, onDelta streamDeltaFunc) (turn, error) {
	type fnAccum struct {
		callID string
		name   string
		args   strings.Builder
		itemID string
	}
	var (
		streamedReasoning strings.Builder
		streamedContent   strings.Builder
		splitter          inlineTagSplitter
		outputItems       = map[int]object{}
		fnByIndex         = map[int]*fnAccum{}
		fnByItemID        = map[string]*fnAccum{}
		completedResp     object
		incompleteLength  bool
	)
	emit := func(rD, cD string) {
		if rD != "" {
			streamedReasoning.WriteString(rD)
		}
		if cD != "" {
			streamedContent.WriteString(cD)
		}
		if onDelta != nil && (rD != "" || cD != "") {
			onDelta(rD, cD)
		}
	}

	err := readSSEStream(r, maxBytes, func(eventName, payload string) (bool, error) {
		var ev object
		if jerr := json.Unmarshal([]byte(payload), &ev); jerr != nil {
			return false, nil
		}
		evType := first(str(ev["type"]), eventName)
		switch evType {
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta", "response.reasoning.delta":
			if d := str(ev["delta"]); d != "" {
				emit(d, "")
			}
		case "response.output_text.delta":
			if d := str(ev["delta"]); d != "" {
				rD, cD := splitter.feed(d)
				emit(rD, cD)
			}
		case "response.output_item.added":
			item := obj(ev["item"])
			if item == nil {
				return false, nil
			}
			idx := intFromAny(ev["output_index"], len(outputItems))
			outputItems[idx] = item
			if str(item["type"]) == "function_call" {
				acc := &fnAccum{
					callID: str(item["call_id"]),
					name:   str(item["name"]),
					itemID: str(item["id"]),
				}
				if initArgs := str(item["arguments"]); initArgs != "" {
					acc.args.WriteString(initArgs)
				}
				fnByIndex[idx] = acc
				if acc.itemID != "" {
					fnByItemID[acc.itemID] = acc
				}
			}
		case "response.function_call_arguments.delta":
			d := str(ev["delta"])
			if d == "" {
				return false, nil
			}
			var acc *fnAccum
			if itemID := str(ev["item_id"]); itemID != "" {
				acc = fnByItemID[itemID]
			}
			if acc == nil {
				idx := intFromAny(ev["output_index"], -1)
				if idx >= 0 {
					acc = fnByIndex[idx]
					if acc == nil {
						acc = &fnAccum{itemID: str(ev["item_id"])}
						fnByIndex[idx] = acc
						if acc.itemID != "" {
							fnByItemID[acc.itemID] = acc
						}
					}
				}
			}
			if acc != nil {
				acc.args.WriteString(d)
			}
		case "response.function_call_arguments.done":
			args := str(ev["arguments"])
			if args == "" {
				return false, nil
			}
			var acc *fnAccum
			if itemID := str(ev["item_id"]); itemID != "" {
				acc = fnByItemID[itemID]
			}
			if acc == nil {
				idx := intFromAny(ev["output_index"], -1)
				if idx >= 0 {
					acc = fnByIndex[idx]
				}
			}
			if acc != nil {
				acc.args.Reset()
				acc.args.WriteString(args)
			}
		case "response.output_item.done":
			item := obj(ev["item"])
			if item == nil {
				return false, nil
			}
			idx := intFromAny(ev["output_index"], len(outputItems))
			outputItems[idx] = item
			if str(item["type"]) == "function_call" {
				acc := fnByIndex[idx]
				if acc == nil {
					acc = &fnAccum{}
					fnByIndex[idx] = acc
				}
				if cid := str(item["call_id"]); cid != "" {
					acc.callID = cid
				}
				if nm := str(item["name"]); nm != "" {
					acc.name = nm
				}
				if a := str(item["arguments"]); a != "" {
					acc.args.Reset()
					acc.args.WriteString(a)
				}
			}
		case "response.completed", "response.incomplete":
			if respObj := obj(ev["response"]); respObj != nil {
				completedResp = respObj
				if str(obj(respObj["incomplete_details"])["reason"]) == "max_output_tokens" {
					incompleteLength = true
				}
			}
		case "error", "response.failed":
			errObj := obj(ev["error"])
			if errObj == nil {
				errObj = obj(obj(ev["response"])["error"])
			}
			msg := first(str(errObj["message"]), str(ev["message"]), "LLM provider stream error")
			return true, &failure{"LLM_PROVIDER_ERROR", msg}
		}
		return false, nil
	})

	rRem, cRem := splitter.flush()
	emit(rRem, cRem)

	t := turn{
		text:      streamedContent.String(),
		reasoning: strings.TrimSpace(streamedReasoning.String()),
		streamed:  true,
	}
	if splitter.sawTag {
		t.text = strings.TrimSpace(t.text)
	}

	if completedResp != nil {
		ct, cerr := parseTurn("responses", completedResp)
		t.raw = ct.raw
		t.calls = ct.calls
		if strings.TrimSpace(t.reasoning) == "" && ct.reasoning != "" {
			t.reasoning = ct.reasoning
			if onDelta != nil {
				onDelta(ct.reasoning, "")
			}
		}
		if strings.TrimSpace(t.text) == "" && ct.text != "" {
			t.text = ct.text
			if onDelta != nil {
				onDelta("", ct.text)
			}
		}
		if err != nil {
			return t, err
		}
		var f *failure
		if errors.As(cerr, &f) && f.code == "LLM_PROVIDER_OUTPUT_TRUNCATED" {
			return t, cerr
		}
		if incompleteLength {
			return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
		}
		if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
			return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
		}
		return t, nil
	}

	// Reconstruct output items when stream closed without response.completed.
	indices := make([]int, 0, len(outputItems))
	for k := range outputItems {
		indices = append(indices, k)
	}
	slices.Sort(indices)
	for _, idx := range indices {
		item := outputItems[idx]
		if str(item["type"]) == "function_call" {
			if acc := fnByIndex[idx]; acc != nil {
				args := acc.args.String()
				if args != "" {
					item["arguments"] = args
				}
				t.calls = append(t.calls, toolCall{
					id:   first(str(item["call_id"]), acc.callID),
					name: first(str(item["name"]), acc.name),
					args: first(str(item["arguments"]), args),
				})
			} else {
				t.calls = append(t.calls, toolCall{str(item["call_id"]), str(item["name"]), str(item["arguments"])})
			}
		} else if str(item["type"]) == "reasoning" && strings.TrimSpace(t.reasoning) == "" {
			if vals := extractReasoningValues(item, true); len(vals) > 0 {
				t.reasoning = strings.Join(vals, "\n")
			}
		}
		t.raw = append(t.raw, item)
	}
	if err != nil {
		return t, err
	}
	if incompleteLength {
		return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
	}
	if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
		return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
	}
	return t, nil
}

func parseSSEAnthropicMessages(r io.Reader, maxBytes int, onDelta streamDeltaFunc) (turn, error) {
	type blockAccum struct {
		blockType string
		text      strings.Builder
		thinking  strings.Builder
		signature strings.Builder
		data      string
		id        string
		name      string
		inputJSON strings.Builder
		raw       object
	}
	var (
		blocks         = map[int]*blockAccum{}
		finalReasoning strings.Builder
		finalContent   strings.Builder
		splitter       inlineTagSplitter
		stopReason     string
	)
	emit := func(rD, cD string) {
		if rD != "" {
			finalReasoning.WriteString(rD)
		}
		if cD != "" {
			finalContent.WriteString(cD)
		}
		if onDelta != nil && (rD != "" || cD != "") {
			onDelta(rD, cD)
		}
	}

	err := readSSEStream(r, maxBytes, func(eventName, payload string) (bool, error) {
		var ev object
		if jerr := json.Unmarshal([]byte(payload), &ev); jerr != nil {
			return false, nil
		}
		evType := first(str(ev["type"]), eventName)
		switch evType {
		case "content_block_start":
			idx := intFromAny(ev["index"], len(blocks))
			cb := obj(ev["content_block"])
			if cb == nil {
				return false, nil
			}
			b := &blockAccum{
				blockType: str(cb["type"]),
				data:      str(cb["data"]),
				id:        str(cb["id"]),
				name:      str(cb["name"]),
				raw:       cb,
			}
			blocks[idx] = b
			switch b.blockType {
			case "thinking":
				if initThink := first(str(cb["thinking"]), str(cb["text"])); initThink != "" {
					b.thinking.WriteString(initThink)
					emit(initThink, "")
				}
				if sig := str(cb["signature"]); sig != "" {
					b.signature.WriteString(sig)
				}
			case "text":
				if initText := str(cb["text"]); initText != "" {
					b.text.WriteString(initText)
					rD, cD := splitter.feed(initText)
					emit(rD, cD)
				}
			}
		case "content_block_delta":
			idx := intFromAny(ev["index"], 0)
			delta := obj(ev["delta"])
			if delta == nil {
				return false, nil
			}
			b := blocks[idx]
			if b == nil {
				b = &blockAccum{}
				blocks[idx] = b
			}
			switch str(delta["type"]) {
			case "thinking_delta":
				if s := str(delta["thinking"]); s != "" {
					if b.blockType == "" {
						b.blockType = "thinking"
					}
					b.thinking.WriteString(s)
					emit(s, "")
				}
			case "signature_delta":
				if s := str(delta["signature"]); s != "" {
					b.signature.WriteString(s)
				}
			case "text_delta":
				if s := str(delta["text"]); s != "" {
					if b.blockType == "" {
						b.blockType = "text"
					}
					b.text.WriteString(s)
					rD, cD := splitter.feed(s)
					emit(rD, cD)
				}
			case "input_json_delta":
				if s := str(delta["partial_json"]); s != "" {
					b.inputJSON.WriteString(s)
				}
			}
		case "content_block_stop":
			// Block finalized in assembly below.
		case "message_delta":
			if d := obj(ev["delta"]); d != nil {
				if sr := str(d["stop_reason"]); sr != "" {
					stopReason = sr
				}
			}
		case "error":
			errObj := obj(ev["error"])
			msg := first(str(errObj["message"]), str(ev["message"]), "LLM provider stream error")
			return true, &failure{"LLM_PROVIDER_ERROR", msg}
		}
		return false, nil
	})

	rRem, cRem := splitter.flush()
	emit(rRem, cRem)

	t := turn{
		text:      finalContent.String(),
		reasoning: strings.TrimSpace(finalReasoning.String()),
		streamed:  true,
	}
	if splitter.sawTag {
		t.text = strings.TrimSpace(t.text)
	}

	indices := make([]int, 0, len(blocks))
	for k := range blocks {
		indices = append(indices, k)
	}
	slices.Sort(indices)
	for _, idx := range indices {
		b := blocks[idx]
		switch b.blockType {
		case "thinking":
			blk := object{"type": "thinking", "thinking": b.thinking.String()}
			if sig := b.signature.String(); sig != "" {
				blk["signature"] = sig
			}
			t.raw = append(t.raw, blk)
		case "redacted_thinking":
			blk := object{"type": "redacted_thinking", "data": b.data}
			if b.raw != nil {
				for k, v := range b.raw {
					blk[k] = v
				}
			}
			t.raw = append(t.raw, blk)
		case "text":
			t.raw = append(t.raw, object{"type": "text", "text": b.text.String()})
		case "tool_use":
			rawArgs := strings.TrimSpace(b.inputJSON.String())
			var input any = object{}
			if rawArgs != "" {
				var parsed any
				if json.Unmarshal([]byte(rawArgs), &parsed) == nil && parsed != nil {
					input = parsed
				}
			} else if b.raw != nil && b.raw["input"] != nil {
				input = b.raw["input"]
			}
			argsJSON := encode(input)
			t.raw = append(t.raw, object{"type": "tool_use", "id": b.id, "name": b.name, "input": input})
			t.calls = append(t.calls, toolCall{id: b.id, name: b.name, args: argsJSON})
		default:
			if b.raw != nil {
				t.raw = append(t.raw, b.raw)
			}
		}
	}

	if err != nil {
		return t, err
	}
	if stopReason == "max_tokens" {
		return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
	}
	if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
		return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
	}
	return t, nil
}

func postStream(ctx context.Context, kind, endpoint string, headers map[string]string, body object, maxBytes int, onDelta streamDeltaFunc) (turn, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(encode(body)))
	if err != nil {
		return turn{}, &failure{"LLM_PROVIDER_REQUEST_FAILED", "Invalid provider endpoint"}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream, application/json")
	resp, err := providerHTTP.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return turn{}, &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
		}
		return turn{}, &failure{"LLM_PROVIDER_REQUEST_FAILED", "LLM provider request failed"}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusBadRequest {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return turn{}, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if resp.StatusCode/100 != 2 {
		return turn{}, &failure{"LLM_PROVIDER_ERROR", fmt.Sprintf("LLM provider returned HTTP %d", resp.StatusCode)}
	}
	if !isEventStreamContentType(resp.Header.Get("Content-Type")) {
		b, rerr := io.ReadAll(io.LimitReader(resp.Body, int64(maxBytes)+1))
		if rerr != nil {
			if errors.Is(rerr, context.DeadlineExceeded) {
				return turn{}, &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
			}
			return turn{}, &failure{"LLM_PROVIDER_RESPONSE_READ_FAILED", "Failed reading provider response"}
		}
		if len(b) > maxBytes {
			return turn{}, &failure{"LLM_PROVIDER_RESPONSE_TOO_LARGE", "LLM provider response exceeded its size budget"}
		}
		var o object
		if jerr := json.NewDecoder(bytes.NewReader(b)).Decode(&o); jerr != nil {
			return turn{}, &failure{"LLM_PROVIDER_ERROR", "Invalid JSON from provider"}
		}
		t, perr := parseTurn(kind, o)
		if onDelta != nil && (t.reasoning != "" || t.text != "") {
			onDelta(t.reasoning, t.text)
		}
		return t, perr
	}
	switch kind {
	case "responses":
		return parseSSEResponses(resp.Body, maxBytes, onDelta)
	case "anthropic-messages":
		return parseSSEAnthropicMessages(resp.Body, maxBytes, onDelta)
	default:
		return parseSSEChatCompletions(resp.Body, maxBytes, onDelta)
	}
}

func endpoint(base, suffix string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" || u.User != nil {
		return "", errors.New("invalid provider URL")
	}
	p := strings.TrimRight(u.Path, "/")
	for _, s := range []string{"/chat/completions", "/responses", "/messages", "/models", "/embeddings"} {
		if strings.HasSuffix(p, s) {
			p = strings.TrimSuffix(p, s)
			break
		}
	}
	u.Path = p + "/" + suffix
	return u.String(), nil
}

func newSession(c settings, system, user string, defs []object) *modelSession {
	s := &modelSession{cfg: c, system: system, definitions: defs}
	if c.Profile.Protocol != "anthropic-messages" {
		s.history = append(s.history, object{"role": "system", "content": system})
	}
	s.history = append(s.history, object{"role": "user", "content": user})
	return s
}

func buildRequestPayloadAndHeaders(c settings, system string, history []any, definitions []object) (suffix string, headers map[string]string, data object, err error) {
	kind := c.Profile.Protocol
	data = object{"model": strings.TrimPrefix(c.Profile.Model, "opencode-go/")}
	headers = map[string]string{}
	if c.Profile.APIKey != "" {
		headers["Authorization"] = "Bearer " + c.Profile.APIKey
	}
	maxTokens := c.MaxOutput
	if c.MaxTokensOverride != nil && *c.MaxTokensOverride > 0 {
		maxTokens = *c.MaxTokensOverride
	}
	temp := 0.2
	if c.Temperature != nil {
		temp = *c.Temperature
	}
	effort := strings.TrimSpace(c.Effort)
	wireMode := strings.TrimSpace(c.ReasoningWireMode)

	var defs []object
	suffix = "chat/completions"
	switch kind {
	case "responses":
		suffix = "responses"
		data["input"] = history
		data["max_output_tokens"] = maxTokens
		if effort != "" && effort != "off" && wireMode != "none" {
			reasoningObj := object{"effort": effort}
			if c.Provider != "deepseek" {
				reasoningObj["summary"] = "auto"
			}
			data["reasoning"] = reasoningObj
		} else if c.Temperature != nil {
			data["temperature"] = temp
		}
		for _, f := range definitions {
			defs = append(defs, f)
		}
	case "anthropic-messages":
		suffix = "messages"
		headers = map[string]string{"anthropic-version": "2023-06-01"}
		if c.Profile.APIKey != "" {
			headers["x-api-key"] = c.Profile.APIKey
		}
		data["system"] = system
		data["messages"] = history
		tempLocked := false
		if (wireMode == "anthropic_thinking" || (wireMode == "" && c.SupportsReasoning)) && effort != "" && effort != "off" {
			budget := reasoningTokenBudget(effort)
			data["thinking"] = object{"type": "enabled", "budget_tokens": budget}
			if maxTokens <= budget {
				maxTokens = budget + 4096
			}
			tempLocked = true
		}
		data["max_tokens"] = maxTokens
		if !tempLocked {
			data["temperature"] = temp
		}
		for _, f := range definitions {
			defs = append(defs, object{"name": f["name"], "description": f["description"], "input_schema": f["parameters"]})
		}
	case "chat-completions":
		data["messages"] = history
		data["max_tokens"] = maxTokens
		tempLocked := false
		if wireMode == "" && c.SupportsReasoning {
			wireMode = "openai_effort"
		}
		switch wireMode {
		case "openai_effort", "gemini_thinking":
			if effort != "" && effort != "off" {
				data["reasoning_effort"] = effort
			}
		case "deepseek_thinking":
			if effort == "off" {
				data["thinking"] = object{"type": "disabled"}
			} else if effort != "" {
				data["thinking"] = object{"type": "enabled"}
				tempLocked = true
			}
		case "qwen_thinking":
			if effort == "off" {
				data["enable_thinking"] = false
			} else if effort != "" {
				data["enable_thinking"] = true
				data["thinking_budget"] = reasoningTokenBudget(effort)
			}
		case "zhipu_thinking":
			if effort == "off" {
				data["thinking"] = object{"type": "disabled"}
			} else if effort != "" {
				data["thinking"] = object{"type": "enabled"}
			}
		case "ark_thinking":
			if effort == "off" {
				data["thinking"] = object{"type": "disabled"}
			} else if effort != "" {
				data["thinking"] = object{"type": "enabled"}
				if effort == "minimal" || effort == "low" || effort == "medium" || effort == "high" {
					data["reasoning_effort"] = effort
				}
			}
		}
		if !tempLocked {
			data["temperature"] = temp
		}
		for _, f := range definitions {
			defs = append(defs, object{"type": "function", "function": object{"name": f["name"], "description": f["description"], "parameters": f["parameters"]}})
		}
		if len(defs) > 0 {
			data["tool_choice"] = "auto"
		}
	default:
		return "", nil, nil, errors.New("unsupported LLM protocol")
	}
	if len(defs) > 0 {
		data["tools"] = defs
	}
	return suffix, headers, data, nil
}

func (s *modelSession) request(ctx context.Context) (turn, error) {
	return s.requestStream(ctx, nil)
}

func (s *modelSession) requestStream(ctx context.Context, onDelta streamDeltaFunc) (turn, error) {
	c := s.cfg
	kind := c.Profile.Protocol
	suffix, headers, baseData, err := buildRequestPayloadAndHeaders(c, s.system, s.history, s.definitions)
	if err != nil {
		return turn{}, err
	}
	address, err := endpoint(c.Profile.BaseURL, suffix)
	if err != nil {
		return turn{}, err
	}

	useStream := true
	droppedStream := false
	droppedSummary := false
	data := clonePayload(baseData)
	hasSummary := func() bool {
		r := obj(data["reasoning"])
		if r == nil {
			return false
		}
		_, ok := r["summary"]
		return ok
	}

	for attempt := 0; attempt <= 10; attempt++ {
		payload := clonePayload(data)
		if useStream {
			payload["stream"] = true
		} else {
			delete(payload, "stream")
		}

		emittedAny := false
		wrappedDelta := func(rD, cD string) {
			if rD != "" || cD != "" {
				emittedAny = true
			}
			if onDelta != nil {
				onDelta(rD, cD)
			}
		}

		reqCtx, cancel := context.WithTimeout(ctx, 300*time.Second)
		var t turn
		if useStream {
			t, err = postStream(reqCtx, kind, address, headers, payload, c.MaxBytes, wrappedDelta)
		} else {
			var body object
			body, err = postJSON(reqCtx, address, headers, payload, c.MaxBytes)
			if err == nil {
				t, err = parseTurn(kind, body)
				if onDelta != nil && (t.reasoning != "" || t.text != "") {
					wrappedDelta(t.reasoning, t.text)
				}
			}
		}
		cancel()

		if err == nil {
			return t, nil
		}
		if ctx.Err() != nil {
			return t, ctx.Err()
		}

		var statusErr *httpStatusError
		if errors.As(err, &statusErr) && statusErr.status == http.StatusBadRequest {
			lowerBody := strings.ToLower(statusErr.body)
			if useStream && !droppedStream && (strings.Contains(lowerBody, "stream") || !hasSummary() || droppedSummary) {
				useStream = false
				droppedStream = true
				continue
			}
			if hasSummary() && !droppedSummary {
				delete(obj(data["reasoning"]), "summary")
				droppedSummary = true
				continue
			}
			return t, &failure{"LLM_PROVIDER_ERROR", fmt.Sprintf("LLM provider returned HTTP %d", statusErr.status)}
		}

		// Do not retry if partial deltas were already emitted to the caller; preserve partial turn.
		if emittedAny {
			return t, err
		}

		var f *failure
		if !errors.As(err, &f) || f.code != "LLM_PROVIDER_TIMEOUT" && f.code != "LLM_PROVIDER_REQUEST_FAILED" && f.code != "LLM_PROVIDER_RESPONSE_READ_FAILED" && f.code != "LLM_PROVIDER_EMPTY" || attempt == 10 {
			return t, err
		}
		select {
		case <-ctx.Done():
			return t, ctx.Err()
		case <-time.After(time.Second):
		}
	}
	panic("unreachable")
}

func parseTurn(kind string, o object) (turn, error) {
	var t turn
	var reasoningParts []string
	appendReasoning := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		for _, existing := range reasoningParts {
			if existing == s {
				return
			}
		}
		reasoningParts = append(reasoningParts, s)
	}
	length := false
	switch kind {
	case "responses":
		t.raw = array(o["output"])
		length = str(obj(o["incomplete_details"])["reason"]) == "max_output_tokens"
		for _, v := range t.raw {
			r := obj(v)
			switch str(r["type"]) {
			case "message":
				partR, partC := extractContentParts(r["content"])
				if partR != "" {
					appendReasoning(partR)
				}
				t.text += partC
			case "function_call":
				t.calls = append(t.calls, toolCall{str(r["call_id"]), str(r["name"]), str(r["arguments"])})
			case "reasoning":
				var parts []string
				if r["summary"] != nil {
					parts = extractReasoningValues(r["summary"], true)
				}
				if len(parts) == 0 && r["content"] != nil {
					parts = extractReasoningValues(r["content"], true)
				}
				if len(parts) == 0 {
					if txt := strings.TrimSpace(first(str(r["text"]), str(r["reasoning"]), str(r["thinking"]))); txt != "" {
						parts = append(parts, txt)
					}
				}
				if len(parts) > 0 {
					appendReasoning(strings.Join(parts, "\n"))
				}
			}
		}
		if t.text == "" {
			t.text = str(o["output_text"])
		}
		if len(reasoningParts) == 0 && o["reasoning"] != nil {
			for _, part := range extractReasoningValues(o["reasoning"], true) {
				appendReasoning(part)
			}
		}
	case "anthropic-messages":
		t.raw = array(o["content"])
		length = o["stop_reason"] == "max_tokens"
		for _, v := range t.raw {
			b := obj(v)
			switch b["type"] {
			case "text":
				t.text += str(b["text"])
			case "thinking":
				if txt := strings.TrimSpace(first(str(b["thinking"]), str(b["text"]))); txt != "" {
					appendReasoning(txt)
				}
			case "redacted_thinking":
				// Preserved in t.raw for multi-turn tool replay.
			case "tool_use":
				t.calls = append(t.calls, toolCall{str(b["id"]), str(b["name"]), encode(b["input"])})
			}
		}
	default:
		choices := array(o["choices"])
		if len(choices) > 0 {
			v := obj(choices[0])
			length = v["finish_reason"] == "length"
			t.assistant = obj(v["message"])
			partR, partC := extractContentParts(t.assistant["content"])
			t.text = partC
			if rc := strings.TrimSpace(str(t.assistant["reasoning_content"])); rc != "" {
				appendReasoning(rc)
			} else if vals := extractReasoningValues(t.assistant["reasoning"], true); len(vals) > 0 {
				appendReasoning(strings.Join(vals, "\n"))
			} else if th := strings.TrimSpace(str(t.assistant["thought"])); th != "" {
				appendReasoning(th)
			} else if tk := strings.TrimSpace(str(t.assistant["thinking"])); tk != "" {
				appendReasoning(tk)
			} else if vals := extractReasoningValues(t.assistant["reasoning_details"], true); len(vals) > 0 {
				appendReasoning(strings.Join(vals, "\n"))
			}
			if partR != "" {
				appendReasoning(partR)
			}
			for _, raw := range array(t.assistant["tool_calls"]) {
				b := obj(raw)
				f := obj(b["function"])
				t.calls = append(t.calls, toolCall{str(b["id"]), str(f["name"]), str(f["arguments"])})
			}
		}
	}
	if t.text != "" {
		if cleaned, extracted := extractThinkTags(t.text); extracted != "" || cleaned != t.text {
			t.text = cleaned
			if extracted != "" {
				appendReasoning(extracted)
			}
		}
	}
	t.reasoning = strings.Join(reasoningParts, "\n\n")
	if length {
		return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
	}
	if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
		return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
	}
	return t, nil
}

func (s *modelSession) continueWith(t turn, results []string) {
	switch s.cfg.Profile.Protocol {
	case "responses":
		for _, v := range t.raw {
			if s.cfg.Provider == "deepseek" && obj(v)["type"] == "reasoning" {
				r := obj(v)
				if r["content"] == nil {
					continue
				}
				v = object{"type": "reasoning", "content": r["content"]}
			}
			s.history = append(s.history, v)
		}
		for i, c := range t.calls {
			s.history = append(s.history, object{"type": "function_call_output", "call_id": c.id, "output": results[i]})
		}
	case "anthropic-messages":
		var content []object
		for i, c := range t.calls {
			content = append(content, object{"type": "tool_result", "tool_use_id": c.id, "content": results[i]})
		}
		s.history = append(s.history, object{"role": "assistant", "content": t.raw}, object{"role": "user", "content": content})
	default:
		s.history = append(s.history, t.assistant)
		for i, c := range t.calls {
			s.history = append(s.history, object{"role": "tool", "tool_call_id": c.id, "content": results[i]})
		}
	}
}
