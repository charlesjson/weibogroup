package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
)

func TestModelProtocolsCarryToolResults(t *testing.T) {
	for _, protocol := range []string{"chat-completions", "responses", "anthropic-messages"} {
		t.Run(protocol, func(t *testing.T) {
			calls := 0
			mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body object
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["model"] != "test" {
					t.Error("wrong model")
				}
				if protocol == "anthropic-messages" {
					if r.Header.Get("x-api-key") != "fake" {
						t.Error("missing Anthropic credentials")
					}
				} else if r.Header.Get("Authorization") != "Bearer fake" {
					t.Error("missing bearer credentials")
				}
				if calls == 2 && !strings.Contains(encode(body), "sample result") {
					t.Error("missing tool output")
				}
				encoder := json.NewEncoder(w)
				switch protocol {
				case "responses":
					if calls == 1 {
						_ = encoder.Encode(object{"output": []object{{"type": "function_call", "call_id": "c", "name": "count_chat_messages", "arguments": "{}"}}})
					} else {
						_ = encoder.Encode(object{"output_text": "ok"})
					}
				case "anthropic-messages":
					if calls == 1 {
						_ = encoder.Encode(object{"content": []object{{"type": "tool_use", "id": "c", "name": "count_chat_messages", "input": object{}}}})
					} else {
						_ = encoder.Encode(object{"content": []object{{"type": "text", "text": "ok"}}})
					}
				default:
					m := object{"role": "assistant", "content": "ok"}
					if calls == 1 {
						m = object{"role": "assistant", "tool_calls": []object{{"id": "c", "type": "function", "function": object{"name": "count_chat_messages", "arguments": "{}"}}}}
					}
					_ = encoder.Encode(object{"choices": []object{{"message": m}}})
				}
			}))
			defer mock.Close()
			c := settings{Profile: profile{mock.URL, "opencode-go/test", protocol, "fake"}, MaxBytes: 8192, MaxOutput: 512}
			s := newSession(c, "policy", "question", []object{definition("count_chat_messages", "count", object{})})
			turn, err := s.request(context.Background())
			if err != nil || len(turn.calls) != 1 {
				t.Fatalf("first turn: %v", err)
			}
			s.continueWith(turn, []string{"sample result"})
			turn, err = s.request(context.Background())
			if err != nil || turn.text != "ok" {
				t.Fatalf("continued turn: %v", err)
			}
		})
	}
}
func TestPermissionsAndRange(t *testing.T) {
	a := analysis{j: job{kind: "ask"}, z: time.UTC, start: "2026-07-25", end: "2026-07-31", scope: dateScope{"approved", "2026-07-25", "2026-07-31"}}
	for _, c := range []toolCall{{name: "send_chat_message", args: `{"content":"test"}`}, {name: "count_chat_messages", args: `{"from":"2026-07-24","to":"2026-07-26"}`}, {name: "search_chat_messages", args: `{"groupId":"other"}`}} {
		if _, err := a.runTool(context.Background(), c); err == nil {
			t.Fatalf("unexpectedly accepted %s", c.name)
		}
	}
	if r := questionRange("近七天的发言", "2026-07-31", time.UTC); r.from != "2026-07-25" {
		t.Errorf("range %+v", r)
	}
	if info := a.tools(); strings.Contains(encode(info), "send_chat_message") {
		t.Error("advertised send for read-only job")
	}
}

func TestCompileExpressionGormArgs(t *testing.T) {
	expr, predExpr, scoreExpr, err := compileExpression(`from:alice AND ("100%_off" OR msgtype:image) AND NOT spam`, "acc-1")
	if err != nil {
		t.Fatalf("compileExpression failed: %v", err)
	}
	if !expr.explicit || !expr.complex || !expr.filters {
		t.Fatalf("unexpected flags: explicit=%v complex=%v filters=%v", expr.explicit, expr.complex, expr.filters)
	}
	if strings.Contains(predExpr.SQL, "$") || strings.Contains(scoreExpr.SQL, "$") {
		t.Fatalf("expected GORM ? placeholders, got pred=%q score=%q", predExpr.SQL, scoreExpr.SQL)
	}
	gotPredPlaceholders := strings.Count(predExpr.SQL, "?")
	if gotPredPlaceholders != len(predExpr.Vars) || len(predExpr.Vars) == 0 {
		t.Fatalf("predicate placeholder/var mismatch: placeholders=%d vars=%d", gotPredPlaceholders, len(predExpr.Vars))
	}
	gotScorePlaceholders := strings.Count(scoreExpr.SQL, "?")
	if gotScorePlaceholders != len(scoreExpr.Vars) || len(scoreExpr.Vars) == 0 {
		t.Fatalf("score placeholder/var mismatch: placeholders=%d vars=%d", gotScorePlaceholders, len(scoreExpr.Vars))
	}
	hasEscapedLike := false
	for _, v := range predExpr.Vars {
		if v == `%100\%\_off%` {
			hasEscapedLike = true
		}
	}
	if !hasEscapedLike {
		t.Fatalf("expected escaped LIKE pattern in predExpr.Vars: %#v", predExpr.Vars)
	}
	if !strings.Contains(predExpr.SQL, "m.\"message_types\" @> ARRAY['image']::text[]") || !strings.Contains(predExpr.SQL, "m.\"message_types\" <> ARRAY['text']::text[]") {
		t.Fatalf("expected positive msgtype GIN predicate in predExpr.SQL, got: %s", predExpr.SQL)
	}
	if strings.Contains(predExpr.SQL, "u.screen_name") {
		t.Fatalf("predicate must not contain cross-table u.screen_name OR, got: %s", predExpr.SQL)
	}
	if !strings.Contains(predExpr.SQL, "m.sender_uid = ANY(ARRAY(SELECT uid FROM users WHERE account_id = ? AND screen_name LIKE ?))") {
		t.Fatalf("expected InitPlan users subquery in predExpr.SQL, got: %s", predExpr.SQL)
	}
	if !strings.Contains(predExpr.SQL, "NOT ((coalesce(m.content LIKE ?,false)") {
		t.Fatalf("expected NOT branch to retain coalesce null-safety on LIKE, got: %s", predExpr.SQL)
	}

	for _, q := range []string{"msgtype:red_envelope", "msgtype:红包", "msgtype:weibo_status"} {
		_, pExpr, _, err := compileExpression(q, "acc-1")
		if err != nil {
			t.Fatalf("compileExpression(%q) failed: %v", q, err)
		}
		if !strings.Contains(pExpr.SQL, "m.\"message_types\" @> ARRAY[") || strings.Contains(strings.ToLower(pExpr.SQL), "coalesce(") {
			t.Fatalf("%s: expected clean GIN predicate without coalesce, got: %s", q, pExpr.SQL)
		}
	}
}
func TestStaleWriteAndGlobalLease(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires test PostgreSQL")
	}
	db, err := workerconfig.OpenDB(dsn, "analysis-test")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	// A private temp table exercises the production SQL without modifying archive rows.
	_, err = db.Exec(`CREATE TEMP TABLE ai_analysis_jobs (id text primary key,owner_user_id text,account_id text,group_id text,kind text,from_date text,to_date text,question text,summary_prompt text,prompt_template_id text,prompt_template_version int,time_zone text,allow_send int,run_attempts int default 0,claim_token text,created_at int default 0,updated_at int default 0,started_at int,finished_at int,error_code text,error text,status text,write_started_at int,unread_snapshot jsonb,message_count int default 0,profile_id text,model text,reasoning_effort text,reasoning_content text,params_json jsonb,thinking_duration_ms int,content text);
 INSERT INTO ai_analysis_jobs(id,owner_user_id,account_id,group_id,kind,from_date,to_date,prompt_template_id,prompt_template_version,allow_send,status,write_started_at) VALUES ('safe','u','a','g','ask','2026-07-01','2026-07-01','conversation.ask.v1',1,0,'running',NULL),('uncertain','u','a','g','ask','2026-07-01','2026-07-01','conversation.ask.v1',1,1,'running',1)`)
	if err != nil {
		t.Fatal(err)
	}
	w := worker{db: db}
	ctx := context.Background()
	if err = w.recover(ctx); err != nil {
		t.Fatal(err)
	}
	j, err := w.claim(ctx, 1)
	if err != nil || j.id != "safe" || j.write {
		t.Fatalf("safe lease %v: %v", j, err)
	}
	if _, err = w.claim(ctx, 1); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("second claim %v", err)
	}
	var code string
	if err = db.QueryRow("select error_code from ai_analysis_jobs where id='uncertain' and status='failed'").Scan(&code); err != nil || code != "AI_WRITE_RESULT_UNCERTAIN" {
		t.Fatalf("uncertain outcome %s %v", code, err)
	}
}

func TestUnreadSnapshotEvidence(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires test PostgreSQL")
	}
	db, err := workerconfig.OpenDB(dsn, "unread-summary-test")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TEMP TABLE accounts(account_id text,owner_user_id text);
		CREATE TEMP TABLE groups(account_id text,group_id text,name text);
		CREATE TEMP TABLE users(account_id text,uid text,screen_name text);
		CREATE TEMP TABLE crawl_sessions(id int,account_id text,group_id text,gap_filled_at int);
		CREATE TEMP TABLE messages(account_id text,group_id text,message_id text,message_time int,
			is_deleted int,sender_name text,sender_uid text,message_kind text,content text,quote jsonb);
		CREATE TEMP TABLE ai_analysis_jobs (id text,unread_snapshot jsonb);
		INSERT INTO accounts VALUES ('a','owner');
		INSERT INTO groups VALUES ('a','g','Group');
		INSERT INTO ai_analysis_jobs VALUES ('j','{"ids":["9","10","12"],"total":3}');
		INSERT INTO messages (account_id,group_id,message_id,message_time,is_deleted,content)
		VALUES ('a','g','9',123,0,'first'), ('a','g','10',123,0,'second'),
			('a','g','11',123,0,'late backfill'), ('a','g','12',123,1,'removed'),
			('a','other','9',123,0,'other group');`)
	if err != nil {
		t.Fatal(err)
	}
	a := analysis{w: &worker{db: db}, j: job{id: "j", owner: "owner", account: "a", group: "g",
		kind: "summary", from: "1970-01-01", to: "1970-01-01", unread: true, snapshotCount: 3}, z: time.UTC, ids: map[string]bool{}}
	rows, err := a.load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].ID != "9" || rows[1].ID != "10" || !a.truncated || a.count != 3 {
		t.Fatalf("unexpected snapshot records or coverage: %+v, count=%d truncated=%t", rows, a.count, a.truncated)
	}
}

func TestSessionRequestHonorsParentCancelPromptly(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	c := settings{Profile: profile{srv.URL, "test", "chat-completions", "fake"}, MaxBytes: 8192, MaxOutput: 512}
	s := newSession(c, "policy", "question", nil)
	start := time.Now()
	_, err := s.request(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatalf("request did not exit promptly on cancelled context")
	}
}

func TestReasoningWirePayloadsAndParams(t *testing.T) {
	temp07 := 0.7
	max2048 := 2048
	history := []any{object{"role": "user", "content": "hi"}}

	// 1. Responses API: active effort sends reasoning:{effort}, omits temperature; off omits reasoning.
	_, _, data, err := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "o3", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "high",
		ReasoningWireMode: "openai_effort",
		SupportsReasoning: true,
		Temperature:       &temp07,
		MaxTokensOverride: &max2048,
		MaxOutput:         8192,
	}, "sys", history, nil)
	if err != nil {
		t.Fatal(err)
	}
	if obj(data["reasoning"])["effort"] != "high" || data["max_output_tokens"] != 2048 {
		t.Fatalf("unexpected responses payload: %+v", data)
	}
	if _, hasTemp := data["temperature"]; hasTemp {
		t.Fatalf("expected temperature omitted when responses reasoning active: %+v", data)
	}
	_, _, dataOff, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "o3", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "off",
		ReasoningWireMode: "openai_effort",
		Temperature:       &temp07,
		MaxOutput:         4096,
	}, "sys", history, nil)
	if _, hasR := dataOff["reasoning"]; hasR || dataOff["temperature"] != 0.7 {
		t.Fatalf("expected no reasoning and temp=0.7 when responses effort=off: %+v", dataOff)
	}

	// 2. Chat completions: openai_effort & gemini_thinking.
	for _, wm := range []string{"openai_effort", "gemini_thinking"} {
		_, _, d, _ := buildRequestPayloadAndHeaders(settings{
			Profile:           profile{Model: "m", Protocol: "chat-completions", APIKey: "k"},
			Effort:            "medium",
			ReasoningWireMode: wm,
			Temperature:       &temp07,
			MaxOutput:         4096,
		}, "sys", history, nil)
		if d["reasoning_effort"] != "medium" || d["temperature"] != 0.7 {
			t.Fatalf("%s active payload mismatch: %+v", wm, d)
		}
		_, _, dOff, _ := buildRequestPayloadAndHeaders(settings{
			Profile:           profile{Model: "m", Protocol: "chat-completions", APIKey: "k"},
			Effort:            "off",
			ReasoningWireMode: wm,
			MaxOutput:         4096,
		}, "sys", history, nil)
		if _, has := dOff["reasoning_effort"]; has {
			t.Fatalf("%s off should omit reasoning_effort: %+v", wm, dOff)
		}
	}

	// 3. DeepSeek thinking: enabled omits temperature; off sends disabled and keeps temperature.
	_, _, dsOn, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "deepseek-reasoner", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "high",
		ReasoningWireMode: "deepseek_thinking",
		Temperature:       &temp07,
		MaxOutput:         4096,
	}, "sys", history, nil)
	if obj(dsOn["thinking"])["type"] != "enabled" {
		t.Fatalf("expected deepseek thinking enabled: %+v", dsOn)
	}
	if _, hasTemp := dsOn["temperature"]; hasTemp {
		t.Fatalf("expected deepseek thinking enabled to omit temperature: %+v", dsOn)
	}
	_, _, dsOff, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "deepseek-reasoner", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "off",
		ReasoningWireMode: "deepseek_thinking",
		Temperature:       &temp07,
		MaxOutput:         4096,
	}, "sys", history, nil)
	if obj(dsOff["thinking"])["type"] != "disabled" || dsOff["temperature"] != 0.7 {
		t.Fatalf("expected deepseek thinking disabled with temp=0.7: %+v", dsOff)
	}

	// 4. Qwen thinking budgets & off toggle.
	for effort, wantBudget := range map[string]int{"minimal": 1024, "low": 2048, "medium": 8192, "high": 16384, "max": 32768} {
		_, _, qw, _ := buildRequestPayloadAndHeaders(settings{
			Profile:           profile{Model: "qwen-plus", Protocol: "chat-completions", APIKey: "k"},
			Effort:            effort,
			ReasoningWireMode: "qwen_thinking",
			MaxOutput:         4096,
		}, "sys", history, nil)
		if qw["enable_thinking"] != true || qw["thinking_budget"] != wantBudget {
			t.Fatalf("qwen %s payload mismatch: %+v", effort, qw)
		}
	}
	_, _, qwOff, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "qwen-plus", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "off",
		ReasoningWireMode: "qwen_thinking",
		MaxOutput:         4096,
	}, "sys", history, nil)
	if qwOff["enable_thinking"] != false {
		t.Fatalf("expected qwen enable_thinking=false: %+v", qwOff)
	}

	// 5. Zhipu & Ark thinking.
	_, _, zpOn, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "glm-4.5", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "medium",
		ReasoningWireMode: "zhipu_thinking",
		MaxOutput:         4096,
	}, "sys", history, nil)
	if obj(zpOn["thinking"])["type"] != "enabled" {
		t.Fatalf("expected zhipu thinking enabled: %+v", zpOn)
	}
	_, _, arkOn, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "doubao-seed-1-6-250615", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "high",
		ReasoningWireMode: "ark_thinking",
		MaxOutput:         4096,
	}, "sys", history, nil)
	if obj(arkOn["thinking"])["type"] != "enabled" || arkOn["reasoning_effort"] != "high" {
		t.Fatalf("expected ark thinking enabled + reasoning_effort=high: %+v", arkOn)
	}
	_, _, arkOff, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "doubao-seed-1-6-250615", Protocol: "chat-completions", APIKey: "k"},
		Effort:            "off",
		ReasoningWireMode: "ark_thinking",
		MaxOutput:         4096,
	}, "sys", history, nil)
	if obj(arkOff["thinking"])["type"] != "disabled" {
		t.Fatalf("expected ark thinking disabled: %+v", arkOff)
	}

	// 6. Anthropic thinking ensures max_tokens > budget_tokens and omits temperature.
	_, headers, anthOn, _ := buildRequestPayloadAndHeaders(settings{
		Profile:           profile{Model: "claude-sonnet-4-20250514", Protocol: "anthropic-messages", APIKey: "sk-ant"},
		Effort:            "high",
		ReasoningWireMode: "anthropic_thinking",
		Temperature:       &temp07,
		MaxTokensOverride: &max2048,
		MaxOutput:         4096,
	}, "sys", history, nil)
	thinking := obj(anthOn["thinking"])
	if thinking["type"] != "enabled" || thinking["budget_tokens"] != 16384 {
		t.Fatalf("unexpected anthropic thinking payload: %+v", anthOn)
	}
	if anthOn["max_tokens"].(int) <= 16384 {
		t.Fatalf("expected anthropic max_tokens > budget_tokens (16384), got %v", anthOn["max_tokens"])
	}
	if _, hasTemp := anthOn["temperature"]; hasTemp {
		t.Fatalf("expected anthropic thinking enabled to omit temperature: %+v", anthOn)
	}
	if headers["x-api-key"] != "sk-ant" || headers["anthropic-version"] == "" {
		t.Fatalf("unexpected anthropic headers: %+v", headers)
	}

	// 7. Local Ollama without API key is available and sends no Authorization header.
	ollamaCfg := settings{
		Enabled:  true,
		Provider: "ollama",
		Profile:  profile{BaseURL: "http://127.0.0.1:11434/v1", Model: "qwen3:8b", Protocol: "chat-completions", APIKey: ""},
	}
	if rej := ollamaCfg.available(); rej != nil {
		t.Fatalf("expected ollama without apiKey to be available, got %+v", rej)
	}
	_, localHdrs, _, _ := buildRequestPayloadAndHeaders(ollamaCfg, "sys", history, nil)
	if _, hasAuth := localHdrs["Authorization"]; hasAuth {
		t.Fatalf("expected no Authorization header for keyless local provider: %+v", localHdrs)
	}
}

func TestReasoningContentExtractionAndThinkTagFallback(t *testing.T) {
	// 1. Chat completions reasoning_content.
	t1, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{"role": "assistant", "content": "answer 1", "reasoning_content": "thought 1"}},
		},
	})
	if err != nil || t1.text != "answer 1" || t1.reasoning != "thought 1" {
		t.Fatalf("chat reasoning_content failed: %+v err=%v", t1, err)
	}

	// 2. Chat completions reasoning field (OpenRouter/Ollama).
	t2, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{"role": "assistant", "content": "answer 2", "reasoning": "thought 2"}},
		},
	})
	if err != nil || t2.text != "answer 2" || t2.reasoning != "thought 2" {
		t.Fatalf("chat reasoning failed: %+v err=%v", t2, err)
	}

	// 3. Responses API reasoning summary & content.
	t3, err := parseTurn("responses", object{
		"output": []any{
			object{"type": "reasoning", "summary": []any{object{"type": "summary_text", "text": "responses thought"}}},
			object{"type": "message", "content": []any{object{"type": "output_text", "text": "responses answer"}}},
		},
	})
	if err != nil || t3.text != "responses answer" || t3.reasoning != "responses thought" {
		t.Fatalf("responses reasoning failed: %+v err=%v", t3, err)
	}

	// 4. Anthropic Messages thinking block.
	t4, err := parseTurn("anthropic-messages", object{
		"content": []any{
			object{"type": "thinking", "thinking": "claude thought"},
			object{"type": "text", "text": "claude answer"},
		},
	})
	if err != nil || t4.text != "claude answer" || t4.reasoning != "claude thought" {
		t.Fatalf("anthropic thinking failed: %+v err=%v", t4, err)
	}

	// 5. <think>...</think> fallback extraction strips tag from answer text.
	t5, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{"role": "assistant", "content": "<think>internal step 1\nstep 2</think>\nFinal clean answer."}},
		},
	})
	if err != nil || t5.text != "Final clean answer." || t5.reasoning != "internal step 1\nstep 2" {
		t.Fatalf("think tag fallback failed: text=%q reasoning=%q err=%v", t5.text, t5.reasoning, err)
	}

	// 6. Multi-turn accumulation in analysis.complete.
	calls := 0
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		enc := json.NewEncoder(w)
		if calls == 1 {
			_ = enc.Encode(object{"choices": []object{{"message": object{
				"role":              "assistant",
				"reasoning_content": "turn 1 thought",
				"tool_calls":        []object{{"id": "tc1", "type": "function", "function": object{"name": "count_chat_messages", "arguments": "{}"}}},
			}}}})
			return
		}
		_ = enc.Encode(object{"choices": []object{{"message": object{
			"role":              "assistant",
			"reasoning_content": "turn 2 thought",
			"content":           "final answer",
		}}}})
	}))
	defer mock.Close()

	a := analysis{
		w:      &worker{},
		c:      settings{Profile: profile{mock.URL, "deepseek-reasoner", "chat-completions", "fake"}, MaxBytes: 8192, MaxOutput: 512, Timeout: 5000},
		j:      job{kind: "ask"},
		z:      time.UTC,
		start:  "2026-07-01",
		end:    "2026-07-01",
		budget: 10000,
	}
	// Tool call will hit error because no DB is attached, which still returns tool error JSON and continues to turn 2.
	s := newSession(a.c, "sys", "q", []object{definition("count_chat_messages", "count", object{})})
	ans, err := a.complete(context.Background(), s)
	if err != nil || ans != "final answer" {
		t.Fatalf("complete failed: ans=%q err=%v", ans, err)
	}
	rc := a.reasoningContent()
	wantMultiStep := "### 检索核验 · count_chat_messages\nturn 1 thought\n\n### 综合推理\nturn 2 thought"
	if rc == nil || *rc != wantMultiStep {
		got := "<nil>"
		if rc != nil {
			got = *rc
		}
		t.Fatalf("expected structured multi-step reasoning, got %q want %q", got, wantMultiStep)
	}
	if dur := a.thinkingDurationMs(); dur == nil || *dur < 0 {
		t.Fatalf("expected non-nil thinkingDurationMs, got %v", dur)
	}

	// 7. Single-turn reasoning stays clean without extra Markdown step headers.
	singleMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(object{"choices": []object{{"message": object{
			"role":              "assistant",
			"reasoning_content": "clean single thought",
			"content":           "direct answer",
		}}}})
	}))
	defer singleMock.Close()
	aSingle := analysis{
		w:      &worker{},
		c:      settings{Profile: profile{singleMock.URL, "deepseek-reasoner", "chat-completions", "fake"}, MaxBytes: 8192, MaxOutput: 512, Timeout: 5000},
		j:      job{kind: "ask"},
		z:      time.UTC,
		chunks: 1,
		budget: 10000,
	}
	ansSingle, err := aSingle.complete(context.Background(), newSession(aSingle.c, "sys", "q", nil))
	if err != nil || ansSingle != "direct answer" {
		t.Fatalf("single-turn complete failed: ans=%q err=%v", ansSingle, err)
	}
	if rcSingle := aSingle.reasoningContent(); rcSingle == nil || *rcSingle != "clean single thought" {
		t.Fatalf("expected clean single-turn reasoning without headers, got %v", rcSingle)
	}
}

func TestJobParamsParsingAndSubmitDedupeContract(t *testing.T) {
	p, canon, err := parseJobParamsJSON(`{"maxTokens": 4096, "temperature": 0.6}`)
	if err != nil || p == nil || *p.Temperature != 0.6 || *p.MaxTokens != 4096 || canon != `{"temperature":0.6,"maxTokens":4096}` {
		t.Fatalf("unexpected parseJobParamsJSON result: p=%+v canon=%q err=%v", p, canon, err)
	}
	for _, bad := range []string{`{"temperature":3}`, `{"maxTokens":64}`, `{"unknown":1}`, `not-json`} {
		if _, _, err := parseJobParamsJSON(bad); err == nil {
			t.Fatalf("expected error for invalid params %q", bad)
		}
	}

	// Verify per-model protocol override & default reasoning effort resolution.
	cfg := settings{Provider: "deepseek", Profile: profile{Protocol: "chat-completions", Model: "deepseek-chat"}}
	rej := applyResolvedModelConfig(&cfg, workerconfig.InferModelCapabilities("deepseek", "deepseek-v4-flash", ""), "")
	if rej != nil || cfg.Profile.Protocol != "responses" || !cfg.SupportsReasoning || cfg.ReasoningWireMode != "openai_effort" || cfg.Effort != "medium" {
		t.Fatalf("unexpected resolved model config: cfg=%+v rej=%+v", cfg, rej)
	}
	// Explicit effort override.
	rej = applyResolvedModelConfig(&cfg, workerconfig.InferModelCapabilities("deepseek", "deepseek-v4-flash", ""), "low")
	if rej != nil || cfg.Effort != "low" {
		t.Fatalf("expected effort=low override, got %q rej=%+v", cfg.Effort, rej)
	}
	// Invalid effort rejected.
	if rej := applyResolvedModelConfig(&cfg, workerconfig.InferModelCapabilities("deepseek", "deepseek-v4-flash", ""), "turbo"); rej == nil || rej.StatusCode != 400 {
		t.Fatalf("expected 400 for invalid effort, got %+v", rej)
	}

	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires test PostgreSQL for Submit dedupe integration check")
	}
	db, err := workerconfig.OpenDB(dsn, "analysis-dedupe-test")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
		CREATE TEMP TABLE llm_settings (id int primary key, enabled int, provider text, profiles_json jsonb, active_profile_id text, updated_at int);
		CREATE TEMP TABLE llm_saved_profiles (id text primary key, name text, provider text, template_id text, enabled int default 1, base_url text, model text, models_json jsonb default '[]'::jsonb, api_key text, protocol text, created_at int, updated_at int);
		CREATE TEMP TABLE accounts (account_id text, owner_user_id text);
		CREATE TEMP TABLE groups (account_id text, group_id text, name text);
		CREATE TEMP TABLE messages (account_id text, group_id text, message_id text, message_time int, is_deleted int);
		CREATE TEMP TABLE ai_analysis_jobs (
			id text primary key, owner_user_id text, account_id text, group_id text, from_date text, to_date text,
			kind text, question text, summary_prompt text, unread_snapshot jsonb, prompt_template_id text,
			prompt_template_version int, prompt_profile_id text, prompt_profile_version int, prompt_profile_name text,
			time_zone text, allow_send int, status text, claim_token text, run_attempts int default 0,
			write_started_at int, schedule_run_id text, message_count int default 0, sampled_message_count int default 0,
			processed_chunks int default 0, total_chunks int default 0, used_message_count int default 0, truncated int default 0,
			profile_id text, model text, reasoning_effort text, reasoning_content text, params_json jsonb, thinking_duration_ms int,
			content text, error_code text, error text, created_at int default 0, updated_at int default 0, started_at int, finished_at int
		);
		INSERT INTO llm_saved_profiles VALUES (
			'prof-ds', 'DeepSeek', 'deepseek', 'deepseek', 1, 'https://api.deepseek.com/v1', 'deepseek-reasoner',
			'[{"id":"deepseek-chat","enabled":true,"protocol":"chat-completions","supportsReasoning":false,"reasoningWireMode":"none"},{"id":"deepseek-reasoner","enabled":true,"protocol":"chat-completions","supportsReasoning":true,"reasoningWireMode":"deepseek_thinking","defaultReasoningEffort":"high"}]'::jsonb,
			'sk-test', 'chat-completions', 0, 0
		);
		INSERT INTO llm_settings VALUES (1, 1, 'deepseek', '{}'::jsonb, 'prof-ds', 0);
		INSERT INTO accounts VALUES ('a1', 'u1');
		INSERT INTO groups VALUES ('a1', 'g1', 'Test Group');
		INSERT INTO messages VALUES ('a1', 'g1', '1', 1782864000, 0);
	`)
	if err != nil {
		t.Fatal(err)
	}
	w := &worker{
		db:    db,
		cfg:   environment{LLM: settings{MaxMessages: 2000, MaxInput: 100000, MaxOutput: 4096, Requests: 20, Window: 60, Concurrent: 2, Timeout: 5000, MaxBytes: 1 << 20, Queue: 8}},
		zone:  time.UTC,
		rates: map[string]window{},
		wake:  make(chan struct{}, 4),
	}
	makeReq := func(model, effort string) *pb.SubmitRequest {
		return &pb.SubmitRequest{
			OwnerUserId:     "u1",
			Kind:            "ask",
			AccountId:       "a1",
			GroupId:         "g1",
			From:            "2026-07-01",
			To:              "2026-07-01",
			Question:        "what happened?",
			ProfileId:       "prof-ds",
			Model:           model,
			ReasoningEffort: effort,
			ParamsJson:      `{"temperature":0.4}`,
		}
	}
	baseReq := makeReq("deepseek-reasoner", "high")
	r1, err := w.Submit(context.Background(), baseReq)
	if err != nil || r1.JobId == "" || r1.Reused {
		t.Fatalf("first submit failed: %+v err=%v", r1, err)
	}
	// Identical submission reuses the active job.
	r2, err := w.Submit(context.Background(), baseReq)
	if err != nil || r2.JobId != r1.JobId || !r2.Reused {
		t.Fatalf("expected identical submit to reuse job %s, got %+v err=%v", r1.JobId, r2, err)
	}
	// Different reasoningEffort creates a distinct job.
	r3, err := w.Submit(context.Background(), makeReq("deepseek-reasoner", "low"))
	if err != nil || r3.JobId == "" || r3.JobId == r1.JobId || r3.Reused {
		t.Fatalf("expected distinct job for different reasoningEffort, got %+v err=%v", r3, err)
	}
	// Different model creates a distinct job.
	r4, err := w.Submit(context.Background(), makeReq("deepseek-chat", ""))
	if err != nil || r4.JobId == "" || r4.JobId == r1.JobId || r4.Reused {
		t.Fatalf("expected distinct job for different model, got %+v err=%v", r4, err)
	}
}

func TestResponsesSummaryAutoAnd400Fallbacks(t *testing.T) {
	history := []any{object{"role": "user", "content": "hi"}}

	// OpenAI responses includes summary:"auto" when wireMode != "none".
	_, _, openAIData, err := buildRequestPayloadAndHeaders(settings{
		Provider:          "openai",
		Profile:           profile{Model: "o3", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "medium",
		ReasoningWireMode: "openai_effort",
		SupportsReasoning: true,
		MaxOutput:         4096,
	}, "sys", history, nil)
	if err != nil {
		t.Fatal(err)
	}
	if obj(openAIData["reasoning"])["effort"] != "medium" || obj(openAIData["reasoning"])["summary"] != "auto" {
		t.Fatalf("expected reasoning.summary=auto for openai responses, got %+v", openAIData["reasoning"])
	}

	// DeepSeek responses omits summary:"auto".
	_, _, dsData, err := buildRequestPayloadAndHeaders(settings{
		Provider:          "deepseek",
		Profile:           profile{Model: "deepseek-v4-flash", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "medium",
		ReasoningWireMode: "openai_effort",
		SupportsReasoning: true,
		MaxOutput:         4096,
	}, "sys", history, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, hasSummary := obj(dsData["reasoning"])["summary"]; hasSummary {
		t.Fatalf("expected deepseek responses to omit reasoning.summary, got %+v", dsData["reasoning"])
	}

	// wireMode=="none" omits reasoning altogether.
	_, _, noneData, err := buildRequestPayloadAndHeaders(settings{
		Provider:          "openai",
		Profile:           profile{Model: "gpt-4o", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "medium",
		ReasoningWireMode: "none",
		MaxOutput:         4096,
	}, "sys", history, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, hasR := noneData["reasoning"]; hasR {
		t.Fatalf("expected wireMode=none to omit reasoning, got %+v", noneData)
	}

	// Upstream rejecting reasoning.summary with 400 and then stream:true with 400 gracefully falls back.
	var seenBodies []object
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body object
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenBodies = append(seenBodies, body)
		if rObj := obj(body["reasoning"]); rObj != nil {
			if _, hasSum := rObj["summary"]; hasSum {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"unsupported parameter: reasoning.summary"}`))
				return
			}
		}
		if body["stream"] == true {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"stream is not supported"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(object{
			"output": []object{
				{"type": "reasoning", "summary": []object{{"type": "summary_text", "text": "fallback thought"}}},
				{"type": "message", "content": []object{{"type": "output_text", "text": "fallback ok"}}},
			},
		})
	}))
	defer srv.Close()

	c := settings{
		Provider:          "openai",
		Profile:           profile{BaseURL: srv.URL, Model: "o3", Protocol: "responses", APIKey: "sk-1"},
		Effort:            "medium",
		ReasoningWireMode: "openai_effort",
		SupportsReasoning: true,
		MaxOutput:         4096,
		MaxBytes:          65536,
	}
	s := newSession(c, "sys", "hello", nil)
	var deltaR, deltaC strings.Builder
	tr, err := s.requestStream(context.Background(), func(rD, cD string) {
		deltaR.WriteString(rD)
		deltaC.WriteString(cD)
	})
	if err != nil {
		t.Fatalf("expected graceful 400 fallback to succeed, got %v", err)
	}
	if len(seenBodies) != 3 {
		t.Fatalf("expected 3 attempts (summary->no-summary->no-stream), got %d", len(seenBodies))
	}
	if tr.text != "fallback ok" || tr.reasoning != "fallback thought" || deltaR.String() != "fallback thought" || deltaC.String() != "fallback ok" {
		t.Fatalf("unexpected fallback turn: %+v deltas=(%q, %q)", tr, deltaR.String(), deltaC.String())
	}
}

func TestSSEStreamingAllThreeProtocols(t *testing.T) {
	t.Run("chat-completions", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body object
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["stream"] != true {
				t.Errorf("expected stream:true, got %+v", body)
			}
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			flusher := w.(http.Flusher)
			chunks := []string{
				`data: {"choices":[{"delta":{"reasoning_content":"step 1; "}}]}`,
				`data: {"choices":[{"delta":{"reasoning":"step 2; "}}]}`,
				`data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"secret"},{"type":"reasoning.text","text":"step 3; "}]}}]}`,
				`data: {"choices":[{"delta":{"thought":"step 4; "}}]}`,
				`data: {"choices":[{"delta":{"thinking":"step 5; "}}]}`,
				`data: {"choices":[{"delta":{"content":[{"type":"thinking","thinking":"part-think; "},{"thought":true,"text":"flag-think; "},{"type":"text","text":"Hello <tho"}]}}]}`,
				`data: {"choices":[{"delta":{"content":"ught>inline-think</thought>world!"}}]}`,
				`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"search_chat","arguments":"{\"query\":"}}]}}]}`,
				`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"_messages","arguments":"\"release\"}"}}]},"finish_reason":"tool_calls"}]}`,
				`data: [DONE]`,
			}
			for _, line := range chunks {
				_, _ = fmt.Fprint(w, line+"\n\n")
				flusher.Flush()
			}
		}))
		defer srv.Close()

		c := settings{Profile: profile{BaseURL: srv.URL, Model: "test", Protocol: "chat-completions", APIKey: "k"}, MaxBytes: 65536, MaxOutput: 1024}
		s := newSession(c, "sys", "q", nil)
		var gotR, gotC strings.Builder
		tr, err := s.requestStream(context.Background(), func(rD, cD string) {
			gotR.WriteString(rD)
			gotC.WriteString(cD)
		})
		if err != nil {
			t.Fatalf("chat-completions SSE failed: %v", err)
		}
		if strings.Contains(tr.reasoning, "secret") {
			t.Fatalf("reasoning.encrypted leaked into reasoning: %q", tr.reasoning)
		}
		for _, want := range []string{"step 1;", "step 2;", "step 3;", "step 4;", "step 5;", "part-think;", "flag-think;", "inline-think"} {
			if !strings.Contains(tr.reasoning, want) {
				t.Fatalf("missing %q in streamed reasoning %q", want, tr.reasoning)
			}
		}
		if tr.text != "Hello world!" || strings.Contains(tr.text, "<thought>") {
			t.Fatalf("unexpected cleaned content: %q (streamed=%q)", tr.text, gotC.String())
		}
		if len(tr.calls) != 1 || tr.calls[0].id != "call_1" || tr.calls[0].name != "search_chat_messages" || tr.calls[0].args != `{"query":"release"}` {
			t.Fatalf("unexpected accumulated tool calls: %+v", tr.calls)
		}
		if gotR.Len() == 0 {
			t.Fatal("expected onDelta reasoning callbacks")
		}
	})

	t.Run("responses", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			frames := []string{
				"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"sum 1 \"}\n\n",
				"event: response.reasoning_text.delta\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"detail 2\"}\n\n",
				"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Answer \"}\n\n",
				"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"body\"}\n\n",
				"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"count_chat_messages\",\"arguments\":\"\"}}\n\n",
				"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"item_id\":\"fc_1\",\"delta\":\"{\\\"from\\\":\\\"2026-07-01\\\"}\"}\n\n",
				"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"count_chat_messages\",\"arguments\":\"{\\\"from\\\":\\\"2026-07-01\\\"}\"}}\n\n",
				"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"reasoning\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"sum 1 detail 2\"}]},{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Answer body\"}]},{\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"count_chat_messages\",\"arguments\":\"{\\\"from\\\":\\\"2026-07-01\\\"}\"}]}}\n\n",
			}
			for _, f := range frames {
				_, _ = w.Write([]byte(f))
			}
		}))
		defer srv.Close()

		c := settings{Profile: profile{BaseURL: srv.URL, Model: "o3", Protocol: "responses", APIKey: "k"}, MaxBytes: 65536, MaxOutput: 1024}
		s := newSession(c, "sys", "q", nil)
		var deltaR, deltaC strings.Builder
		tr, err := s.requestStream(context.Background(), func(rD, cD string) {
			deltaR.WriteString(rD)
			deltaC.WriteString(cD)
		})
		if err != nil {
			t.Fatalf("responses SSE failed: %v", err)
		}
		if tr.reasoning != "sum 1 detail 2" || deltaR.String() != "sum 1 detail 2" {
			t.Fatalf("expected non-duplicated responses reasoning, got turn=%q delta=%q", tr.reasoning, deltaR.String())
		}
		if tr.text != "Answer body" || deltaC.String() != "Answer body" {
			t.Fatalf("expected non-duplicated responses content, got turn=%q delta=%q", tr.text, deltaC.String())
		}
		if len(tr.calls) != 1 || tr.calls[0].id != "c1" || tr.calls[0].name != "count_chat_messages" {
			t.Fatalf("unexpected responses tool calls: %+v", tr.calls)
		}
	})

	t.Run("anthropic-messages-redacted-thinking-replay", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			frames := []string{
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"claude plan \"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"step 2\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig_abc\"}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"opaque_blob_123\"}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"text_delta\",\"text\":\"Checking archive.\"}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":3,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"count_chat_messages\",\"input\":{}}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"from\\\":\\\"2026-07-01\\\"\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\",\\\"to\\\":\\\"2026-07-01\\\"}\"}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":3}\n\n",
				"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
			}
			for _, f := range frames {
				_, _ = w.Write([]byte(f))
			}
		}))
		defer srv.Close()

		c := settings{Profile: profile{BaseURL: srv.URL, Model: "claude-sonnet-4", Protocol: "anthropic-messages", APIKey: "sk-ant"}, MaxBytes: 65536, MaxOutput: 1024}
		s := newSession(c, "sys", "q", nil)
		tr, err := s.requestStream(context.Background(), nil)
		if err != nil {
			t.Fatalf("anthropic SSE failed: %v", err)
		}
		if tr.reasoning != "claude plan step 2" || tr.text != "Checking archive." {
			t.Fatalf("unexpected anthropic SSE turn: %+v", tr)
		}
		if len(tr.calls) != 1 || tr.calls[0].id != "tu_1" || tr.calls[0].name != "count_chat_messages" {
			t.Fatalf("unexpected anthropic tool calls: %+v", tr.calls)
		}
		// Verify thinking (with signature) AND redacted_thinking blocks are preserved in t.raw and replayed via continueWith.
		if len(tr.raw) != 4 {
			t.Fatalf("expected 4 raw blocks preserved, got %d: %+v", len(tr.raw), tr.raw)
		}
		if obj(tr.raw[0])["type"] != "thinking" || obj(tr.raw[0])["signature"] != "sig_abc" {
			t.Fatalf("missing thinking signature in t.raw[0]: %+v", tr.raw[0])
		}
		if obj(tr.raw[1])["type"] != "redacted_thinking" || obj(tr.raw[1])["data"] != "opaque_blob_123" {
			t.Fatalf("missing redacted_thinking in t.raw[1]: %+v", tr.raw[1])
		}
		s.continueWith(tr, []string{`{"messageCount":5}`})
		historyJSON := encode(s.history)
		if !strings.Contains(historyJSON, `"redacted_thinking"`) || !strings.Contains(historyJSON, `"opaque_blob_123"`) || !strings.Contains(historyJSON, `"sig_abc"`) {
			t.Fatalf("continueWith dropped thinking/redacted_thinking blocks: %s", historyJSON)
		}
	})
}

func TestInlineTagSplitterAndHardenedParsers(t *testing.T) {
	// 1. Stateful streaming splitter across split tag boundaries & all 4 tags (case-insensitive).
	input := "Prefix <THINK>first thought</think> mid <Thought>second</THOUGHT> <Thinking>third</thinking> <REASONING>fourth</reasoning> <b>keep</b>"
	var sp inlineTagSplitter
	var gotR, gotC strings.Builder
	for i := 0; i < len(input); i += 3 {
		end := min(i+3, len(input))
		rD, cD := sp.feed(input[i:end])
		gotR.WriteString(rD)
		gotC.WriteString(cD)
	}
	rRem, cRem := sp.flush()
	gotR.WriteString(rRem)
	gotC.WriteString(cRem)
	wantR := "first thought\n\nsecond\n\nthird\n\nfourth"
	if strings.TrimSpace(gotR.String()) != wantR {
		t.Fatalf("splitter reasoning = %q, want %q", gotR.String(), wantR)
	}
	if strings.TrimSpace(gotC.String()) != "Prefix mid <b>keep</b>" {
		t.Fatalf("splitter content = %q, want %q", gotC.String(), "Prefix mid <b>keep</b>")
	}

	// 2. Inline <think> is stripped from content even when separate reasoning_content is ALSO returned.
	trBoth, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{
				"role":              "assistant",
				"reasoning_content": "separate reasoning",
				"content":           "<think>inline trace</think>\nClean answer only.",
			}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if trBoth.text != "Clean answer only." || strings.Contains(trBoth.text, "<think>") {
		t.Fatalf("raw <think> leaked into answer: %q", trBoth.text)
	}
	if !strings.Contains(trBoth.reasoning, "separate reasoning") || !strings.Contains(trBoth.reasoning, "inline trace") {
		t.Fatalf("expected merged reasoning, got %q", trBoth.reasoning)
	}

	// 3. Array message.content parts (thought:true / type:reasoning vs type:text).
	trArray, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{
				"role": "assistant",
				"content": []any{
					object{"type": "reasoning", "text": "r1; "},
					object{"thought": true, "text": "r2"},
					object{"type": "text", "text": "visible answer"},
				},
			}},
		},
	})
	if err != nil || trArray.text != "visible answer" || trArray.reasoning != "r1; r2" {
		t.Fatalf("array message.content parse failed: %+v err=%v", trArray, err)
	}

	// 4. reasoning_details skipping reasoning.encrypted + message.thought / message.thinking.
	trDetails, err := parseTurn("chat-completions", object{
		"choices": []any{
			object{"message": object{
				"role":    "assistant",
				"content": "ok",
				"reasoning_details": []any{
					object{"type": "reasoning.encrypted", "data": "enc-xyz"},
					object{"type": "reasoning.summary", "summary": "visible summary"},
				},
			}},
		},
	})
	if err != nil || trDetails.reasoning != "visible summary" || strings.Contains(trDetails.reasoning, "enc-xyz") {
		t.Fatalf("reasoning_details parse failed: %+v err=%v", trDetails, err)
	}

	trThought, err := parseTurn("chat-completions", object{
		"choices": []any{object{"message": object{"role": "assistant", "content": "ok", "thought": "gemini thought"}}},
	})
	if err != nil || trThought.reasoning != "gemini thought" {
		t.Fatalf("message.thought parse failed: %+v err=%v", trThought, err)
	}

	// 5. Responses top-level reasoning object/array + deduplicating summary vs content.
	trRespTop, err := parseTurn("responses", object{
		"output_text": "top answer",
		"reasoning":   object{"summary": []any{object{"text": "top-level summary"}}},
	})
	if err != nil || trRespTop.text != "top answer" || trRespTop.reasoning != "top-level summary" {
		t.Fatalf("responses top-level reasoning failed: %+v err=%v", trRespTop, err)
	}
	trRespDedup, err := parseTurn("responses", object{
		"output": []any{
			object{
				"type":    "reasoning",
				"summary": []any{object{"type": "summary_text", "text": "concise summary"}},
				"content": []any{object{"type": "reasoning_text", "text": "duplicate content"}},
			},
			object{"type": "message", "content": []any{object{"type": "output_text", "text": "final"}}},
		},
	})
	if err != nil || trRespDedup.reasoning != "concise summary" || trRespDedup.text != "final" {
		t.Fatalf("responses summary/content dedupe failed: %+v err=%v", trRespDedup, err)
	}
}

type recordedSQL struct {
	query string
	args  []driver.NamedValue
}

type recordingDBConnector struct {
	mu      sync.Mutex
	queries []recordedSQL
}

func (c *recordingDBConnector) Connect(context.Context) (driver.Conn, error) { return &recordingConn{c}, nil }
func (c *recordingDBConnector) Driver() driver.Driver                        { return &recordingDriver{c} }

type recordingDriver struct{ c *recordingDBConnector }

func (d *recordingDriver) Open(string) (driver.Conn, error) { return &recordingConn{d.c}, nil }

type recordingConn struct{ c *recordingDBConnector }

func (c *recordingConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unused") }
func (c *recordingConn) Close() error                        { return nil }
func (c *recordingConn) Begin() (driver.Tx, error)           { return &recordingTx{}, nil }
func (c *recordingConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.c.mu.Lock()
	c.c.queries = append(c.c.queries, recordedSQL{query: query, args: append([]driver.NamedValue(nil), args...)})
	c.c.mu.Unlock()
	return driver.RowsAffected(1), nil
}
func (c *recordingConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.c.mu.Lock()
	c.c.queries = append(c.c.queries, recordedSQL{query: query, args: append([]driver.NamedValue(nil), args...)})
	c.c.mu.Unlock()
	return &emptyRows{}, nil
}

type recordingTx struct{}

func (recordingTx) Commit() error   { return nil }
func (recordingTx) Rollback() error { return nil }

type emptyRows struct{}

func (emptyRows) Columns() []string         { return nil }
func (emptyRows) Close() error              { return nil }
func (emptyRows) Next([]driver.Value) error { return io.EOF }

func TestPartialReasoningPreservedOnFailureAndNoChunkContentLeak(t *testing.T) {
	// 1. Truncated SSE stream returns error AND preserves partial reasoning + thinking duration.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"partial thought before truncation\"}}]}\n\n")
		flusher.Flush()
		time.Sleep(15 * time.Millisecond)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"half ans\"},\"finish_reason\":\"length\"}]}\n\n")
		flusher.Flush()
	}))
	defer srv.Close()

	rec := &recordingDBConnector{}
	sqlDB := sql.OpenDB(rec)
	defer sqlDB.Close()

	w := &worker{db: sqlDB}
	a := analysis{
		w: w,
		j: job{id: "job-trunc", lease: "lease-1", kind: "ask"},
		c: settings{Profile: profile{BaseURL: srv.URL, Model: "r1", Protocol: "chat-completions", APIKey: "k"}, MaxBytes: 65536, MaxOutput: 1024, Timeout: 5000},
		z: time.UTC,
	}

	// Simulate chunk mapping phase (streamContent=false): content MUST NOT be written to DB!
	_, err := a.runTurn(context.Background(), newSession(a.c, "sys", "chunk 1", nil), "分段 1/2", false)
	var f *failure
	if !errors.As(err, &f) || f.code != "LLM_PROVIDER_OUTPUT_TRUNCATED" {
		t.Fatalf("expected LLM_PROVIDER_OUTPUT_TRUNCATED, got %v", err)
	}
	rc := a.reasoningContent()
	if rc == nil || !strings.Contains(*rc, "### 分段 1/2\npartial thought before truncation") {
		t.Fatalf("expected partial reasoning preserved on failure, got %v", rc)
	}
	dur := a.thinkingDurationMs()
	if dur == nil || *dur < 10 {
		t.Fatalf("expected positive thinkingDurationMs (>=10ms), got %v", dur)
	}

	rec.mu.Lock()
	queries := append([]recordedSQL(nil), rec.queries...)
	rec.mu.Unlock()
	if len(queries) == 0 {
		t.Fatal("expected updateStreamProgress to flush reasoning updates to DB")
	}
	for _, q := range queries {
		if strings.Contains(q.query, `"content"=`) || strings.Contains(q.query, `"content" =`) {
			t.Fatalf("chunk mapping phase leaked content into DB update: %s", q.query)
		}
	}

	// Now verify final synthesis phase (streamContent=true) DOES flush content + reasoning + thinking_duration_ms.
	rec.mu.Lock()
	rec.queries = nil
	rec.mu.Unlock()
	a.lastFlushAt = time.Time{}
	_, _ = a.runTurn(context.Background(), newSession(a.c, "sys", "final", nil), "综合推理", true)

	rec.mu.Lock()
	synthQueries := append([]recordedSQL(nil), rec.queries...)
	rec.mu.Unlock()
	sawContentUpdate := false
	sawReasoningUpdate := false
	sawDurationUpdate := false
	for _, q := range synthQueries {
		if strings.Contains(q.query, `"content"`) {
			sawContentUpdate = true
		}
		if strings.Contains(q.query, `"reasoning_content"`) {
			sawReasoningUpdate = true
		}
		if strings.Contains(q.query, `"thinking_duration_ms"`) {
			sawDurationUpdate = true
		}
	}
	if !sawContentUpdate || !sawReasoningUpdate || !sawDurationUpdate {
		t.Fatalf("expected final synthesis stream flush to update content (%v), reasoning_content (%v), thinking_duration_ms (%v)",
			sawContentUpdate, sawReasoningUpdate, sawDurationUpdate)
	}
}

func TestNestedNotNullSafety(t *testing.T) {
	_, pred1, _, err := compileExpression("NOT (alpha AND NOT beta)", "acc-1")
	if err != nil {
		t.Fatalf("compile NOT (alpha AND NOT beta): %v", err)
	}
	if strings.Contains(pred1.SQL, "u.screen_name") {
		t.Fatalf("pred1 must not contain cross-table u.screen_name: %s", pred1.SQL)
	}
	if strings.Contains(pred1.SQL, " LIKE ?)") && !strings.Contains(pred1.SQL, "coalesce(") {
		t.Fatalf("expected coalesce wrappers inside nested NOT: %s", pred1.SQL)
	}
	// alpha (4 fields) + beta (4 fields) = 8 atomic predicates, each wrapped in coalesce(...,false).
	if count := strings.Count(pred1.SQL, "coalesce("); count != 8 {
		t.Fatalf("expected all 8 predicates wrapped in coalesce(...,false), got %d: %s", count, pred1.SQL)
	}
	if strings.Count(pred1.SQL, "?") != len(pred1.Vars) {
		t.Fatalf("placeholder mismatch in pred1: sql=%s vars=%#v", pred1.SQL, pred1.Vars)
	}

	_, pred2, _, err := compileExpression("NOT (NOT beta)", "acc-1")
	if err != nil {
		t.Fatalf("compile NOT (NOT beta): %v", err)
	}
	if count := strings.Count(pred2.SQL, "coalesce("); count != 4 {
		t.Fatalf("expected all 4 double-negated predicates wrapped in coalesce(...,false), got %d: %s", count, pred2.SQL)
	}

	// Verify 2-rune CJK term uses bigram predicates + InitPlan users subquery cleanly.
	_, biPred, _, err := compileExpression("红包", "acc-1")
	if err != nil {
		t.Fatalf("compile 红包: %v", err)
	}
	if strings.Contains(biPred.SQL, "u.screen_name") {
		t.Fatalf("2-rune predicate must not contain cross-table u.screen_name: %s", biPred.SQL)
	}
	if !strings.Contains(biPred.SQL, "weibogroup_text_bigrams(m.content) @> ARRAY[?]::text[]") || !strings.Contains(biPred.SQL, "weibogroup_text_bigrams(m.sender_name)") || !strings.Contains(biPred.SQL, "m.sender_uid = ANY(ARRAY(SELECT uid FROM users WHERE account_id = ? AND screen_name LIKE ?))") {
		t.Fatalf("expected bigram predicates + InitPlan users subquery for 2-rune term, got: %s", biPred.SQL)
	}
	if strings.Count(biPred.SQL, "?") != len(biPred.Vars) {
		t.Fatalf("placeholder mismatch in 2-rune predicate: sql=%s vars=%#v", biPred.SQL, biPred.Vars)
	}

	if order := orderBy(true); !strings.HasPrefix(order, "COALESCE(m.message_time, 0) DESC") {
		t.Fatalf("expected COALESCE(m.message_time, 0) in orderBy(true), got %q", order)
	}
}

func TestSSEStreamNotAbortedBySmallMaxBytes(t *testing.T) {
	const chunks = 60
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		for i := 0; i < chunks; i++ {
			// Pad each SSE envelope so raw wire bytes (~15 KiB) far exceed MaxBytes (1024).
			_, _ = fmt.Fprintf(w, "data: {\"id\":\"chatcmpl-padding-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\",\"model\":\"deepseek-v4-flash\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"R%d \",\"content\":\"C%d \"}}]}\n\n", i, i)
			flusher.Flush()
		}
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer srv.Close()

	c := settings{
		Profile:  profile{BaseURL: srv.URL, Model: "deepseek-v4-flash", Protocol: "chat-completions", APIKey: "k"},
		MaxBytes: 1024,
		MaxOutput: 4096,
		Timeout:  5000,
	}
	sess := newSession(c, "sys", "hi", nil)
	turnRes, err := sess.requestStream(context.Background(), nil)
	if err != nil {
		t.Fatalf("expected SSE stream exceeding raw MaxBytes to succeed, got %v", err)
	}
	if !strings.Contains(turnRes.reasoning, "R0 ") || !strings.HasSuffix(turnRes.reasoning, "R59") {
		t.Fatalf("missing expected reasoning chunks, len=%d tail=%q", len(turnRes.reasoning), turnRes.reasoning)
	}
	if !strings.Contains(turnRes.text, "C0 ") || !strings.HasSuffix(strings.TrimSpace(turnRes.text), "C59") {
		t.Fatalf("missing expected content chunks, len=%d tail=%q", len(turnRes.text), turnRes.text)
	}
}

func TestSSEStreamIdleTimeoutAndActivityReset(t *testing.T) {
	// Part 1: activity resets idle watchdog (5 chunks * 60ms = 300ms > 150ms idle timeout).
	activeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		for i := 0; i < 5; i++ {
			time.Sleep(60 * time.Millisecond)
			_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok%d \"}}]}\n\n", i)
			flusher.Flush()
		}
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer activeSrv.Close()

	activeCfg := settings{
		Profile:   profile{BaseURL: activeSrv.URL, Model: "test", Protocol: "chat-completions", APIKey: "k"},
		MaxBytes:  65536,
		MaxOutput: 1024,
		Timeout:   150,
	}
	turnRes, err := newSession(activeCfg, "sys", "hi", nil).requestStream(context.Background(), nil)
	if err != nil {
		t.Fatalf("expected active SSE stream to survive past idle timeout via resets, got %v", err)
	}
	if strings.TrimSpace(turnRes.text) != "ok0 ok1 ok2 ok3 ok4" {
		t.Fatalf("unexpected streamed text: %q", turnRes.text)
	}

	// Part 2: stalled stream fails with LLM_PROVIDER_TIMEOUT.
	stalledSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"start\"}}]}\n\n")
		flusher.Flush()
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	}))
	defer stalledSrv.Close()

	stalledCfg := settings{
		Profile:   profile{BaseURL: stalledSrv.URL, Model: "test", Protocol: "chat-completions", APIKey: "k"},
		MaxBytes:  65536,
		MaxOutput: 1024,
		Timeout:   120,
	}
	_, err = newSession(stalledCfg, "sys", "hi", nil).requestStream(context.Background(), nil)
	var f *failure
	if !errors.As(err, &f) || f.code != "LLM_PROVIDER_TIMEOUT" {
		t.Fatalf("expected LLM_PROVIDER_TIMEOUT on stalled stream, got %v", err)
	}
}
