package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"weibogroup/internal/workerconfig"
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
	expr, predExpr, scoreExpr, err := compileExpression(`from:alice AND ("100%_off" OR msgtype:image) AND NOT spam`)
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
	_, err = db.Exec(`CREATE TEMP TABLE ai_analysis_jobs (id text primary key,owner_user_id text,account_id text,group_id text,kind text,from_date text,to_date text,question text,summary_prompt text,prompt_template_id text,prompt_template_version int,time_zone text,allow_send int,run_attempts int default 0,claim_token text,created_at int default 0,updated_at int default 0,started_at int,finished_at int,error_code text,error text,status text,write_started_at int,unread_snapshot jsonb,message_count int default 0);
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
