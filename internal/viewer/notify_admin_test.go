package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMaskingAuthCodeGenerationAndFailureCategory(t *testing.T) {
	if got := maskSecret(""); got != "" {
		t.Fatalf("maskSecret('') = %q", got)
	}
	if got := maskSecret("1234567890"); got != "12...90" {
		t.Fatalf("maskSecret(10) = %q, want 12...90", got)
	}
	if got := maskSecret("1234567890abcdef"); got != "12345678...cdef" {
		t.Fatalf("maskSecret(16) = %q, want 12345678...cdef", got)
	}
	if got := maskAuthCode("ABCD"); got != "****" {
		t.Fatalf("maskAuthCode(4) = %q", got)
	}
	if got := maskAuthCode("AB12CD34"); got != "AB****34" {
		t.Fatalf("maskAuthCode(8) = %q", got)
	}

	code, err := generateAuthCode(8)
	if err != nil || len(code) != 8 {
		t.Fatalf("generateAuthCode failed: code=%q err=%v", code, err)
	}
	for _, c := range code {
		if !strings.ContainsRune(authCodeAlphabet, c) {
			t.Fatalf("invalid char %q in generated auth code %q", c, code)
		}
	}

	for _, tc := range []struct {
		errMsg string
		valid  bool
		want   any
	}{
		{"", false, nil},
		{"HTTP 429 too many requests retry_after=5", true, "rate_limited"},
		{"401 Unauthorized invalid token", true, "authentication"},
		{"403 Forbidden: bot was blocked", true, "permission"},
		{"chat not found", true, "target_unavailable"},
		{"unknown delivery state", true, "delivery_uncertain"},
		{"request timed out ECONNRESET", true, "network"},
		{"unexpected internal boom", true, "provider_error"},
	} {
		ns := sql.NullString{String: tc.errMsg, Valid: tc.valid}
		if got := failureCategory(ns); got != tc.want {
			t.Errorf("failureCategory(%q) = %v, want %v", tc.errMsg, got, tc.want)
		}
	}
}

func TestBuildNotifyOverviewAndChannelProbes(t *testing.T) {
	chats := []object{
		{"platform": "telegram", "channelConfigId": int64(1), "hitCount": int64(3), "pushCount": int64(4), "sentCount": int64(3), "failedCount": int64(1), "deadCount": int64(0)},
		{"platform": "telegram", "channelConfigId": int64(1), "hitCount": int64(2), "pushCount": int64(2), "sentCount": int64(2), "failedCount": int64(0), "deadCount": int64(0)},
	}
	rules := []object{
		{"ruleId": int64(10), "platform": "telegram", "channelConfigId": int64(1), "hitCount": int64(5)},
		{"ruleId": int64(10), "platform": "telegram", "channelConfigId": int64(1), "hitCount": int64(5)},
	}
	keywords := []object{{"keyword": "alert"}}
	totals, channels := buildNotifyOverview(chats, rules, keywords)
	if totals["ruleCount"] != 1 || totals["hitCount"] != int64(5) || totals["pushCount"] != int64(6) || totals["sentCount"] != int64(5) {
		t.Fatalf("unexpected totals: %+v", totals)
	}
	if len(channels) != 1 || channels[0]["chatCount"] != int64(2) || channels[0]["ruleCount"] != int64(1) {
		t.Fatalf("unexpected channels: %+v", channels)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bot123:good/getMe":
			_ = json.NewEncoder(w).Encode(object{
				"ok":     true,
				"result": object{"username": "demo_bot", "first_name": "Demo"},
			})
		case "/bot123:bad/getMe":
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(object{"ok": false, "description": "Unauthorized"})
		case "/api/v10/users/@me":
			if r.Header.Get("Authorization") != "Bot d-tok" {
				w.WriteHeader(401)
				return
			}
			_ = json.NewEncoder(w).Encode(object{"id": "1", "username": "dc_bot"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx := context.Background()
	resTG := validateTelegramGetMe(ctx, srv.Client(), "123:good", srv.URL)
	if resTG["ok"] != true || resTG["botUsername"] != "demo_bot" {
		t.Fatalf("unexpected telegram getMe result: %+v", resTG)
	}
	resTGBad := validateTelegramGetMe(ctx, srv.Client(), "123:bad", srv.URL)
	if resTGBad["ok"] != false || resTGBad["reason"] != "unauthorized" {
		t.Fatalf("unexpected bad telegram getMe result: %+v", resTGBad)
	}
	resDC := validateDiscordGetMe(ctx, srv.Client(), "d-tok", srv.URL+"/api/v10")
	if resDC["ok"] != true {
		t.Fatalf("unexpected discord /users/@me result: %+v", resDC)
	}
}
