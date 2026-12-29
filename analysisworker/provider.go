package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	_ "github.com/breml/rootcerts"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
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

type modelSession struct {
	cfg         settings
	system      string
	history     []any
	definitions []object
}

var providerHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func doProviderPost(ctx context.Context, endpoint string, headers map[string]string, body any, accept string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(encode(body)))
	if err != nil {
		return nil, &failure{"LLM_PROVIDER_REQUEST_FAILED", "Invalid provider endpoint"}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Content-Type", "application/json")
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	resp, err := providerHTTP.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(ctx), context.DeadlineExceeded) {
			return nil, &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
		}
		return nil, &failure{"LLM_PROVIDER_REQUEST_FAILED", "LLM provider request failed"}
	}
	if resp.StatusCode == http.StatusBadRequest {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if resp.StatusCode/100 != 2 {
		resp.Body.Close()
		return nil, &failure{"LLM_PROVIDER_ERROR", fmt.Sprintf("LLM provider returned HTTP %d", resp.StatusCode)}
	}
	return resp, nil
}

func readJSONBody(ctx context.Context, r io.Reader, maxBytes int) (object, error) {
	var reader io.Reader = r
	if maxBytes > 0 {
		reader = io.LimitReader(r, int64(maxBytes)+1)
	}
	b, err := io.ReadAll(reader)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(ctx), context.DeadlineExceeded) {
			return nil, &failure{"LLM_PROVIDER_TIMEOUT", "LLM provider timed out"}
		}
		return nil, &failure{"LLM_PROVIDER_RESPONSE_READ_FAILED", "Failed reading provider response"}
	}
	if maxBytes > 0 && len(b) > maxBytes {
		return nil, &failure{"LLM_PROVIDER_RESPONSE_TOO_LARGE", "LLM provider response exceeded its size budget"}
	}
	var o object
	if err = json.NewDecoder(bytes.NewReader(b)).Decode(&o); err != nil {
		return nil, &failure{"LLM_PROVIDER_ERROR", "Invalid JSON from provider"}
	}
	return o, nil
}

func postJSON(ctx context.Context, endpoint string, headers map[string]string, body any, maxBytes int) (object, error) {
	resp, err := doProviderPost(ctx, endpoint, headers, body, "")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return readJSONBody(ctx, resp.Body, maxBytes)
}

func startIdleWatchdog(parent context.Context, idleTimeout time.Duration) (context.Context, func(), func()) {
	ctx, cancel := context.WithCancelCause(parent)
	var mu sync.Mutex
	stopped := false
	timer := time.AfterFunc(idleTimeout, func() {
		cancel(context.DeadlineExceeded)
	})
	reset := func() {
		mu.Lock()
		defer mu.Unlock()
		if !stopped {
			timer.Reset(idleTimeout)
		}
	}
	stop := func() {
		mu.Lock()
		if !stopped {
			stopped = true
			timer.Stop()
		}
		mu.Unlock()
		cancel(nil)
	}
	return ctx, reset, stop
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

		idleTimeout := time.Duration(c.Timeout) * time.Millisecond
		if idleTimeout <= 0 {
			idleTimeout = 10 * time.Minute
		}
		totalTimeout := idleTimeout
		if useStream {
			totalTimeout = max(idleTimeout, 30*time.Minute)
		}
		totalCtx, cancelTotal := context.WithTimeout(ctx, totalTimeout)
		reqCtx, resetIdle, stopIdle := startIdleWatchdog(totalCtx, idleTimeout)
		var t turn
		if useStream {
			t, err = postStream(reqCtx, kind, address, headers, payload, c.MaxBytes, resetIdle, wrappedDelta)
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
		stopIdle()
		cancelTotal()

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
