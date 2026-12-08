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
	calls     []toolCall
	raw       []any
	assistant object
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
func (s *modelSession) request(ctx context.Context) (turn, error) {
	c := s.cfg
	kind := c.Profile.Protocol
	data := object{"model": strings.TrimPrefix(c.Profile.Model, "opencode-go/")}
	headers := map[string]string{"Authorization": "Bearer " + c.Profile.APIKey}
	var defs []object
	suffix := "chat/completions"
	switch kind {
	case "responses":
		suffix = "responses"
		data["input"] = s.history
		data["max_output_tokens"] = c.MaxOutput
		if c.Effort != "" {
			data["reasoning"] = object{"effort": c.Effort}
		}
		for _, f := range s.definitions {
			defs = append(defs, f)
		}
	case "anthropic-messages":
		suffix = "messages"
		headers = map[string]string{"x-api-key": c.Profile.APIKey, "anthropic-version": "2023-06-01"}
		data["system"] = s.system
		data["messages"] = s.history
		data["temperature"] = 0.2
		data["max_tokens"] = c.MaxOutput
		for _, f := range s.definitions {
			defs = append(defs, object{"name": f["name"], "description": f["description"], "input_schema": f["parameters"]})
		}
	case "chat-completions":
		data["messages"] = s.history
		data["max_tokens"] = c.MaxOutput
		data["temperature"] = 0.2
		for _, f := range s.definitions {
			defs = append(defs, object{"type": "function", "function": object{"name": f["name"], "description": f["description"], "parameters": f["parameters"]}})
		}
		if len(defs) > 0 {
			data["tool_choice"] = "auto"
		}
	default:
		return turn{}, errors.New("unsupported LLM protocol")
	}
	if len(defs) > 0 {
		data["tools"] = defs
	}
	address, err := endpoint(c.Profile.BaseURL, suffix)
	if err != nil {
		return turn{}, err
	}
	for attempt := 0; attempt <= 10; attempt++ {
		req, cancel := context.WithTimeout(ctx, 300*time.Second)
		body, err := postJSON(req, address, headers, data, c.MaxBytes)
		cancel()
		if err == nil {
			var t turn
			t, err = parseTurn(kind, body)
			if err == nil {
				return t, nil
			}
		}
		if ctx.Err() != nil {
			return turn{}, ctx.Err()
		}
		var f *failure
		if !errors.As(err, &f) || f.code != "LLM_PROVIDER_TIMEOUT" && f.code != "LLM_PROVIDER_REQUEST_FAILED" && f.code != "LLM_PROVIDER_RESPONSE_READ_FAILED" && f.code != "LLM_PROVIDER_EMPTY" || attempt == 10 {
			return turn{}, err
		}
		select {
		case <-ctx.Done():
			return turn{}, ctx.Err()
		case <-time.After(time.Second):
		}
	}
	panic("unreachable")
}
func parseTurn(kind string, o object) (turn, error) {
	var t turn
	length := false
	switch kind {
	case "responses":
		t.raw = array(o["output"])
		length = str(obj(o["incomplete_details"])["reason"]) == "max_output_tokens"
		for _, v := range t.raw {
			r := obj(v)
			switch str(r["type"]) {
			case "message":
				for _, v := range array(r["content"]) {
					if b := obj(v); b["type"] == "output_text" {
						t.text += str(b["text"])
					}
				}
			case "function_call":
				t.calls = append(t.calls, toolCall{str(r["call_id"]), str(r["name"]), str(r["arguments"])})
			}
		}
		if t.text == "" {
			t.text = str(o["output_text"])
		}
	case "anthropic-messages":
		t.raw = array(o["content"])
		length = o["stop_reason"] == "max_tokens"
		for _, v := range t.raw {
			b := obj(v)
			switch b["type"] {
			case "text":
				t.text += str(b["text"])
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
			t.text = str(t.assistant["content"])
			for _, raw := range array(t.assistant["tool_calls"]) {
				b := obj(raw)
				f := obj(b["function"])
				t.calls = append(t.calls, toolCall{str(b["id"]), str(f["name"]), str(f["arguments"])})
			}
		}
	}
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
