package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestRenderDiscordAlert(t *testing.T) {
	shanghai, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	raw := `{"matchedKeywords":["红包","抢购"],"senderName":"张三_vip","groupName":"测试*群","messageTime":1700000000,"content":"hello > *world*"}`
	got, err := renderDiscordAlert(raw, "", "zh-CN", shanghai)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, want := range []string{
		"🔔 #红包 #抢购",
		"发送者：张三\\_vip",
		"群组：测试\\*群",
		"时间：2023-11-15 06:13:20",
		"hello \\> \\*world\\*",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q in rendered alert:\n%s", want, got)
		}
	}

	// Sender match fallback (no matchedKeywords) + English locale
	senderOnly := `{"matchedKeywords":[],"senderName":"Alice","groupName":"Group1","messageTime":1700000000,"content":"hi"}`
	gotEn, err := renderDiscordAlert(senderOnly, "", "en", shanghai)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(gotEn, "🔔 sender match") || !strings.Contains(gotEn, "Sender:Alice") {
		t.Fatalf("unexpected en alert:\n%s", gotEn)
	}

	// Custom template + 2000-char truncation
	longContent := strings.Repeat("a", 2500)
	longRaw, _ := json.Marshal(map[string]any{
		"matchedKeywords": []string{"k"},
		"senderName":      "Bob",
		"groupName":       "G",
		"messageTime":     1700000000,
		"content":         longContent,
	})
	tpl := strings.Repeat("X", 1500) + "{{content}}"
	gotLong, err := renderDiscordAlert(string(longRaw), tpl, "en", shanghai)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len([]rune(gotLong)) > 2000 {
		t.Fatalf("expected truncated length <= 2000, got %d", len([]rune(gotLong)))
	}
}

func TestDiscordClientRESTAndErrorHandling(t *testing.T) {
	var sentContent string
	var authHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		switch {
		case r.Method == "POST" && r.URL.Path == "/channels/123/messages":
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			sentContent = body.Content
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"999"}`))
		case r.Method == "POST" && r.URL.Path == "/channels/429/messages":
			w.Header().Set("Retry-After", "12")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"message":"rate limited","retry_after":11.2}`))
		case r.Method == "POST" && r.URL.Path == "/channels/404/messages":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":10003,"message":"Unknown Channel secret-token-abc"}`))
		case r.Method == "GET" && r.URL.Path == "/channels/123":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"123","type":0,"name":"alerts"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dc := newDiscordClient(bot{
		ID:       1,
		Platform: "discord",
		Token:    "secret-token-abc",
		Root:     srv.URL,
		Locale:   "zh-CN",
	})

	if err := dc.sendMessage(context.Background(), "123", "hello discord"); err != nil {
		t.Fatalf("sendMessage failed: %v", err)
	}
	if authHeader != "Bot secret-token-abc" {
		t.Fatalf("unexpected auth header: %q", authHeader)
	}
	if sentContent != "hello discord" {
		t.Fatalf("unexpected sent content: %q", sentContent)
	}

	ch, err := dc.getChannel(context.Background(), "123")
	if err != nil || ch.displayName() != "alerts" || ch.Type != 0 {
		t.Fatalf("getChannel unexpected result: %+v, err=%v", ch, err)
	}

	err = dc.sendMessage(context.Background(), "429", "hi")
	var ae *apiError
	if !errors.As(err, &ae) || ae.Code != 429 || ae.RetryAfter != 12 {
		t.Fatalf("expected 429 apiError with RetryAfter=12, got %#v", err)
	}

	err = dc.sendMessage(context.Background(), "404", "hi")
	if !errors.As(err, &ae) || ae.Code != 404 || strings.Contains(ae.Description, "secret-token-abc") {
		t.Fatalf("expected 404 redacted apiError, got %#v", err)
	}
}

func TestDiscordGatewayLifecycleAndInteraction(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	var mu sync.Mutex
	var identifiedToken string
	var registeredCount int
	var callbackBody map[string]any
	callbackDone := make(chan struct{})
	commandsDone := make(chan struct{})

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/gateway/bot":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
			_ = json.NewEncoder(w).Encode(map[string]string{"url": wsURL})
		case r.Method == "PUT" && r.URL.Path == "/applications/app-1/commands":
			var cmds []map[string]any
			_ = json.NewDecoder(r.Body).Decode(&cmds)
			mu.Lock()
			registeredCount = len(cmds)
			mu.Unlock()
			select {
			case <-commandsDone:
			default:
				close(commandsDone)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`[]`))
		case r.Method == "POST" && r.URL.Path == "/interactions/inter-1/tok-1/callback":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			callbackBody = body
			mu.Unlock()
			select {
			case <-callbackDone:
			default:
				close(callbackDone)
			}
			w.WriteHeader(http.StatusNoContent)
		case r.URL.Path == "/ws":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			// 1. Send Hello (op 10)
			_ = conn.WriteJSON(map[string]any{
				"op": 10,
				"d":  map[string]any{"heartbeat_interval": 60000},
			})
			// 2. Expect Identify (op 2)
			var msg struct {
				Op int `json:"op"`
				D  struct {
					Token string `json:"token"`
				} `json:"d"`
			}
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			if msg.Op == 2 {
				mu.Lock()
				identifiedToken = msg.D.Token
				mu.Unlock()
			}
			// 3. Send READY
			seq1 := int64(1)
			_ = conn.WriteJSON(map[string]any{
				"op": 0,
				"s":  seq1,
				"t":  "READY",
				"d":  map[string]any{"application": map[string]any{"id": "app-1"}},
			})
			// 4. Send INTERACTION_CREATE (/bind without guild ManageGuild/Admin permission)
			seq2 := int64(2)
			_ = conn.WriteJSON(map[string]any{
				"op": 0,
				"s":  seq2,
				"t":  "INTERACTION_CREATE",
				"d": map[string]any{
					"id":         "inter-1",
					"type":       2,
					"token":      "tok-1",
					"guild_id":   "guild-1",
					"channel_id": "chan-1",
					"locale":     "en-US",
					"member": map[string]any{
						"permissions": "0",
						"user":        map[string]any{"id": "u-1", "username": "bob"},
					},
					"data": map[string]any{
						"name":    "bind",
						"options": []map[string]any{{"name": "code", "value": "ABCD1234"}},
					},
				},
			})
			// Keep connection open until client closes
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	w := &worker{zone: time.UTC}
	dc := newDiscordClient(bot{
		ID:            7,
		Platform:      "discord",
		Owner:         "owner-1",
		Label:         "TestBot",
		Token:         "bot-tok-xyz",
		ApplicationID: "app-1",
		Root:          srv.URL,
		Locale:        "en",
	})
	runner := &discordRunner{client: dc, state: "starting"}

	done := make(chan error, 1)
	go func() {
		done <- w.connectDiscordGateway(ctx, runner)
	}()

	select {
	case <-commandsDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for slash command registration")
	}
	select {
	case <-callbackDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for interaction callback")
	}
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if identifiedToken != "bot-tok-xyz" {
		t.Fatalf("unexpected identified token: %q", identifiedToken)
	}
	if registeredCount != 13 {
		t.Fatalf("expected 13 registered slash commands, got %d", registeredCount)
	}
	data, _ := callbackBody["data"].(map[string]any)
	content, _ := data["content"].(string)
	if !strings.Contains(content, "Manage Server or Administrator") {
		t.Fatalf("expected guild bind permission error, got %q", content)
	}
	if flags, _ := data["flags"].(float64); flags != 64 {
		t.Fatalf("expected ephemeral flag 64, got %v", data["flags"])
	}
}

func TestNormalizeDiscordLocale(t *testing.T) {
	cases := []struct {
		raw, fallback, want string
	}{
		{"en-US", "zh-CN", "en"},
		{"en-GB", "zh-CN", "en"},
		{"zh-TW", "en", "zh-CN"},
		{"zh-CN", "en", "zh-CN"},
		{"fr", "en", "en"},
		{"", "en", "en"},
		{"", "", "zh-CN"},
	}
	for _, tc := range cases {
		if got := normalizeDiscordLocale(tc.raw, tc.fallback); got != tc.want {
			t.Errorf("normalizeDiscordLocale(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
	}
}
