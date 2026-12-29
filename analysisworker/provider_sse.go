package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
)

func isEventStreamContentType(ct string) bool {
	media, _, _ := strings.Cut(ct, ";")
	return strings.EqualFold(strings.TrimSpace(media), "text/event-stream")
}

func readSSEStream(ctx context.Context, r io.Reader, onActivity func(), handle func(eventName, data string) (stop bool, err error)) error {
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
		if line != "" {
			if onActivity != nil {
				onActivity()
			}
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
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(ctx), context.DeadlineExceeded) {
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

func sortedIntKeys[V any](m map[int]V) []int {
	keys := make([]int, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func finalizeTurn(t turn, err error, truncated bool) (turn, error) {
	if err != nil {
		return t, err
	}
	if truncated {
		return t, &failure{"LLM_PROVIDER_OUTPUT_TRUNCATED", "LLM provider exhausted its output budget"}
	}
	if len(t.calls) == 0 && strings.TrimSpace(t.text) == "" {
		return t, &failure{"LLM_PROVIDER_EMPTY", "LLM provider returned an empty message"}
	}
	return t, nil
}

func parseSSEChatCompletions(ctx context.Context, r io.Reader, onActivity func(), onDelta streamDeltaFunc) (turn, error) {
	type tcAccum struct {
		id   string
		name strings.Builder
		args strings.Builder
	}
	var (
		finishReason       string
		usedReasoningField bool
		rawReasoning       strings.Builder
		finalContent       strings.Builder
		splitter           inlineTagSplitter
		toolCalls          = map[int]*tcAccum{}
		nextToolIdx        = 0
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

	err := readSSEStream(ctx, r, onActivity, func(_, payload string) (bool, error) {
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
	var assistantToolCalls []any
	for _, k := range sortedIntKeys(toolCalls) {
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

	return finalizeTurn(t, err, finishReason == "length")
}

func parseSSEResponses(ctx context.Context, r io.Reader, onActivity func(), onDelta streamDeltaFunc) (turn, error) {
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

	err := readSSEStream(ctx, r, onActivity, func(eventName, payload string) (bool, error) {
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
		return finalizeTurn(t, nil, incompleteLength)
	}

	// Reconstruct output items when stream closed without response.completed.
	for _, idx := range sortedIntKeys(outputItems) {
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
	return finalizeTurn(t, err, incompleteLength)
}

func parseSSEAnthropicMessages(ctx context.Context, r io.Reader, onActivity func(), onDelta streamDeltaFunc) (turn, error) {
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

	err := readSSEStream(ctx, r, onActivity, func(eventName, payload string) (bool, error) {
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

	for _, idx := range sortedIntKeys(blocks) {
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

	return finalizeTurn(t, err, stopReason == "max_tokens")
}

func postStream(ctx context.Context, kind, endpoint string, headers map[string]string, body object, maxBytes int, onActivity func(), onDelta streamDeltaFunc) (turn, error) {
	resp, err := doProviderPost(ctx, endpoint, headers, body, "text/event-stream, application/json")
	if err != nil {
		return turn{}, err
	}
	defer resp.Body.Close()
	if !isEventStreamContentType(resp.Header.Get("Content-Type")) {
		o, rerr := readJSONBody(ctx, resp.Body, maxBytes)
		if rerr != nil {
			return turn{}, rerr
		}
		t, perr := parseTurn(kind, o)
		if onDelta != nil && (t.reasoning != "" || t.text != "") {
			onDelta(t.reasoning, t.text)
		}
		return t, perr
	}
	switch kind {
	case "responses":
		return parseSSEResponses(ctx, resp.Body, onActivity, onDelta)
	case "anthropic-messages":
		return parseSSEAnthropicMessages(ctx, resp.Body, onActivity, onDelta)
	default:
		return parseSSEChatCompletions(ctx, resp.Body, onActivity, onDelta)
	}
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
	return finalizeTurn(t, nil, length)
}
