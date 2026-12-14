package viewer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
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
	if resDC["ok"] != true || resDC["botUsername"] != "dc_bot" {
		t.Fatalf("unexpected discord /users/@me result: %+v", resDC)
	}
}

func TestEnrichAdminChannelRow(t *testing.T) {
	now := int64(1700000100)

	// 1. Active Telegram channel with proxy, password, and botUsername.
	activeRow := object{
		"id":               float64(1),
		"platform":         "telegram",
		"label":            "Primary Bot",
		"rawToken":         "1234567890:secret_token_abcd",
		"enabled":          float64(1),
		"proxyType":        "socks5",
		"proxyHost":        "127.0.0.1",
		"proxyPort":        float64(1080),
		"proxyUsername":    "alice",
		"rawProxyPassword": "top-secret-password",
		"hbStatus":         "active",
		"hbBreaker":        "closed",
		"hbLastBeat":       float64(now - 10),
		"hbLastPollOk":     float64(now - 10),
		"hbCounters": object{
			"botUsername":         "@my_alert_bot",
			"consecutiveFailures": float64(0),
			"nextRetryAt":         float64(0),
			"lastError":           nil,
		},
	}
	enrichAdminChannelRow(activeRow, now)

	if activeRow["botToken"] != "12345678...abcd" {
		t.Fatalf("expected masked botToken, got %v", activeRow["botToken"])
	}
	if _, exists := activeRow["rawProxyPassword"]; exists {
		t.Fatalf("rawProxyPassword must not be exposed")
	}
	if activeRow["proxyConfigured"] != true {
		t.Fatalf("expected proxyConfigured=true, got %v", activeRow["proxyConfigured"])
	}
	if activeRow["hasProxyPassword"] != true {
		t.Fatalf("expected hasProxyPassword=true, got %v", activeRow["hasProxyPassword"])
	}
	if activeRow["botUsername"] != "my_alert_bot" {
		t.Fatalf("expected botUsername=my_alert_bot, got %v", activeRow["botUsername"])
	}
	if activeRow["pollerState"] != "active" {
		t.Fatalf("expected pollerState=active, got %v", activeRow["pollerState"])
	}
	wantBeat := time.Unix(now-10, 0).UTC().Format(time.RFC3339)
	if activeRow["lastBeatAt"] != wantBeat {
		t.Fatalf("expected lastBeatAt=%s, got %v", wantBeat, activeRow["lastBeatAt"])
	}
	if activeRow["consecutiveFailures"] != int64(0) {
		t.Fatalf("expected consecutiveFailures=0, got %v", activeRow["consecutiveFailures"])
	}
	if activeRow["nextRetryAt"] != nil {
		t.Fatalf("expected nextRetryAt=nil, got %v", activeRow["nextRetryAt"])
	}
	if activeRow["lastError"] != nil {
		t.Fatalf("expected lastError=nil, got %v", activeRow["lastError"])
	}
	if activeRow["pollingStatus"] == nil {
		t.Fatalf("expected pollingStatus to be populated for active bot")
	}

	// 2. Degraded bot with failures, millisecond nextRetryAt, and lastError (JSON string counters).
	retryMs := (now + 60) * 1000
	degradedRow := object{
		"id":               float64(2),
		"platform":         "telegram",
		"rawToken":         "tok",
		"enabled":          float64(1),
		"proxyType":        "none",
		"proxyHost":        "127.0.0.1",
		"rawProxyPassword": "",
		"hbStatus":         "degraded",
		"hbBreaker":        "open",
		"hbLastBeat":       float64(now - 5),
		"hbCounters":       `{"botUsername":"degraded_bot","consecutiveFailures":3,"nextRetryAt":` + strconv.FormatInt(retryMs, 10) + `,"lastError":"Telegram 502 Bad Gateway"}`,
	}
	enrichAdminChannelRow(degradedRow, now)
	if degradedRow["pollerState"] != "degraded" {
		t.Fatalf("expected pollerState=degraded, got %v", degradedRow["pollerState"])
	}
	if degradedRow["proxyConfigured"] != false || degradedRow["hasProxyPassword"] != false {
		t.Fatalf("expected proxyConfigured=false and hasProxyPassword=false, got %v / %v", degradedRow["proxyConfigured"], degradedRow["hasProxyPassword"])
	}
	if degradedRow["consecutiveFailures"] != int64(3) {
		t.Fatalf("expected consecutiveFailures=3, got %v", degradedRow["consecutiveFailures"])
	}
	wantRetry := time.UnixMilli(retryMs).UTC().Format(time.RFC3339)
	if degradedRow["nextRetryAt"] != wantRetry {
		t.Fatalf("expected nextRetryAt=%s, got %v", wantRetry, degradedRow["nextRetryAt"])
	}
	if degradedRow["lastError"] != "Telegram 502 Bad Gateway" {
		t.Fatalf("expected lastError propagated, got %v", degradedRow["lastError"])
	}
	if degradedRow["botUsername"] != "degraded_bot" {
		t.Fatalf("expected botUsername=degraded_bot, got %v", degradedRow["botUsername"])
	}

	// 3. Stale heartbeat -> offline, pollingStatus nil, lastBeatAt preserved.
	offlineRow := object{
		"id":         float64(3),
		"platform":   "telegram",
		"rawToken":   "tok",
		"enabled":    float64(1),
		"hbStatus":   "active",
		"hbLastBeat": float64(now - notifyHeartbeatStaleS - 30),
	}
	enrichAdminChannelRow(offlineRow, now)
	if offlineRow["pollerState"] != "offline" {
		t.Fatalf("expected pollerState=offline, got %v", offlineRow["pollerState"])
	}
	if offlineRow["pollingStatus"] != nil {
		t.Fatalf("expected pollingStatus=nil for stale heartbeat, got %v", offlineRow["pollingStatus"])
	}
	if offlineRow["lastBeatAt"] == nil {
		t.Fatalf("expected lastBeatAt preserved for offline heartbeat")
	}

	// 4. Enabled with no heartbeat -> unknown; disabled -> disabled.
	unknownRow := object{"id": float64(4), "platform": "telegram", "rawToken": "tok", "enabled": float64(1)}
	enrichAdminChannelRow(unknownRow, now)
	if unknownRow["pollerState"] != "unknown" || unknownRow["lastBeatAt"] != nil {
		t.Fatalf("expected unknown/nil, got %v / %v", unknownRow["pollerState"], unknownRow["lastBeatAt"])
	}
	disabledRow := object{"id": float64(5), "platform": "telegram", "rawToken": "tok", "enabled": float64(0), "hbStatus": "active", "hbLastBeat": float64(now - 5)}
	enrichAdminChannelRow(disabledRow, now)
	if disabledRow["pollerState"] != "disabled" || disabledRow["pollingStatus"] != nil {
		t.Fatalf("expected disabled/nil, got %v / %v", disabledRow["pollerState"], disabledRow["pollingStatus"])
	}
}

func TestTargetTestMessagesAndProxyClient(t *testing.T) {
	var gotChatID, gotText, gotDiscordText string
	var gotTelegramCalls int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bot123:good/sendMessage":
			atomic.AddInt32(&gotTelegramCalls, 1)
			var body struct {
				ChatID string `json:"chat_id"`
				Text   string `json:"text"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotChatID = body.ChatID
			gotText = body.Text
			_ = json.NewEncoder(w).Encode(object{
				"ok":     true,
				"result": object{"message_id": 4242},
			})
		case "/bot123:blocked/sendMessage":
			w.WriteHeader(403)
			_ = json.NewEncoder(w).Encode(object{
				"ok":          false,
				"error_code":  403,
				"description": "Forbidden: bot was blocked by the user",
			})
		case "/bot123:missing/sendMessage":
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(object{
				"ok":          false,
				"error_code":  400,
				"description": "Bad Request: chat not found",
			})
		case "/bot123:good/getChat":
			_ = json.NewEncoder(w).Encode(object{
				"ok": true,
				"result": object{
					"type":     "supergroup",
					"title":    "Proxy Group",
					"username": "proxy_group",
				},
			})
		case "/api/v10/channels/987654/messages":
			if r.Header.Get("Authorization") != "Bot d-good" {
				w.WriteHeader(401)
				_ = json.NewEncoder(w).Encode(object{"message": "401: Unauthorized"})
				return
			}
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotDiscordText = body.Content
			_ = json.NewEncoder(w).Encode(object{"id": "disc-msg-99"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	// HTTP proxy server forwarding requests to upstream to verify proxy routing.
	var proxyHits int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&proxyHits, 1)
		targetURL := r.RequestURI
		if !strings.HasPrefix(targetURL, "http://") && !strings.HasPrefix(targetURL, "https://") {
			targetURL = upstream.URL + r.URL.RequestURI()
		}
		reqBody, _ := io.ReadAll(r.Body)
		outReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, bytes.NewReader(reqBody))
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		outReq.Header = r.Header.Clone()
		resp, err := http.DefaultClient.Do(outReq)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer proxySrv.Close()

	proxyURL, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxyPort, _ := strconv.Atoi(proxyURL.Port())

	// Default message formatting (zh-CN & en).
	zhMsg := formatDefaultTargetTestMessage("zh-CN", "报警群", "-100123")
	if !strings.Contains(zhMsg, "WeiboGroup 测试推送成功") || !strings.Contains(zhMsg, "报警群 (-100123)") {
		t.Fatalf("unexpected zh default test message: %q", zhMsg)
	}
	enMsg := formatDefaultTargetTestMessage("en", "", "9988")
	if !strings.Contains(enMsg, "WeiboGroup test push succeeded") || !strings.Contains(enMsg, "9988 (9988)") {
		t.Fatalf("unexpected en default test message: %q", enMsg)
	}

	ctx := context.Background()
	proxiedClient, err := newNotifyProxyHTTPClient("http", proxyURL.Hostname(), proxyPort, "u", "p")
	if err != nil {
		t.Fatalf("newNotifyProxyHTTPClient(http) failed: %v", err)
	}
	defer proxiedClient.CloseIdleConnections()

	res := sendTelegramTestMessage(ctx, proxiedClient, "123:good", upstream.URL, "-100123", zhMsg)
	if res["ok"] != true || res["messageId"] != "4242" {
		t.Fatalf("expected telegram test send ok, got %+v", res)
	}
	if gotChatID != "-100123" || gotText != zhMsg {
		t.Fatalf("unexpected telegram send payload: chat=%q text=%q", gotChatID, gotText)
	}
	if atomic.LoadInt32(&proxyHits) == 0 || atomic.LoadInt32(&gotTelegramCalls) != 1 {
		t.Fatalf("expected request to flow through proxy (proxyHits=%d calls=%d)", proxyHits, gotTelegramCalls)
	}

	// Telegram error propagation.
	resBlocked := sendTelegramTestMessage(ctx, upstream.Client(), "123:blocked", upstream.URL, "100", "ping")
	if resBlocked["ok"] != false || resBlocked["reason"] != "forbidden" || !strings.Contains(txt(resBlocked["error"]), "blocked") {
		t.Fatalf("unexpected blocked response: %+v", resBlocked)
	}
	resMissing := sendTelegramTestMessage(ctx, upstream.Client(), "123:missing", upstream.URL, "100", "ping")
	if resMissing["ok"] != false || resMissing["reason"] != "chat_not_found" {
		t.Fatalf("unexpected chat_not_found response: %+v", resMissing)
	}

	// Token redaction on network error.
	resNet := sendTelegramTestMessage(ctx, upstream.Client(), "secret-token-xyz", "http://127.0.0.1:1", "100", "ping")
	if resNet["ok"] != false || resNet["reason"] != "network" || strings.Contains(txt(resNet["error"]), "secret-token-xyz") {
		t.Fatalf("expected redacted network error, got %+v", resNet)
	}

	// Discord test message send + auth error.
	resDC := sendDiscordTestMessage(ctx, upstream.Client(), "d-good", upstream.URL+"/api/v10", "987654", "hello discord")
	if resDC["ok"] != true || resDC["messageId"] != "disc-msg-99" || gotDiscordText != "hello discord" {
		t.Fatalf("unexpected discord test send result: %+v text=%q", resDC, gotDiscordText)
	}
	resDCBad := sendDiscordTestMessage(ctx, upstream.Client(), "d-bad", upstream.URL+"/api/v10", "987654", "hello")
	if resDCBad["ok"] != false || resDCBad["reason"] != "unauthorized" {
		t.Fatalf("unexpected discord auth error: %+v", resDCBad)
	}

	// telegramTargetMetadata should use newNotifyProxyHTTPClient (both HTTP proxy and SOCKS5 supported).
	beforeHits := atomic.LoadInt32(&proxyHits)
	meta := telegramTargetMetadata(ctx, object{
		"bot_token":      "123:good",
		"api_root":       upstream.URL,
		"proxy_type":     "http",
		"proxy_host":     proxyURL.Hostname(),
		"proxy_port":     float64(proxyPort),
		"proxy_username": "u",
		"proxy_password": "p",
	}, "-100123")
	if meta["displayName"] != "Proxy Group" || meta["chatType"] != "supergroup" || meta["username"] != "proxy_group" {
		t.Fatalf("unexpected telegramTargetMetadata: %+v", meta)
	}
	if atomic.LoadInt32(&proxyHits) <= beforeHits {
		t.Fatalf("expected telegramTargetMetadata to route via proxy")
	}
	// Verify SOCKS5 client construction succeeds without error.
	socksClient, err := newNotifyProxyHTTPClient("socks5", "127.0.0.1", 1080, "u", "p")
	if err != nil || socksClient == nil {
		t.Fatalf("expected socks5 proxy client construction to succeed, err=%v", err)
	}
}

func TestRuleValidationAndMonitorSourceSenderNamesFix(t *testing.T) {
	// 1. Regex compilation validation on admin rules.
	draft, msg := normalizeRule(object{
		"matchType": "regex",
		"keywords":  []any{"[unclosed"},
	}, false)
	if msg != "" {
		t.Fatalf("normalizeRule should allow regex syntax check to run in validateAdminRuleDraft, got %q", msg)
	}
	if errMsg := validateAdminRuleDraft(draft); errMsg == "" || !strings.Contains(errMsg, "正则表达式无效") {
		t.Fatalf("expected invalid regex error, got %q", errMsg)
	}

	validRegexDraft, msg := normalizeRule(object{
		"matchType": "regex",
		"keywords":  []any{"foo|bar", "^alert\\s+\\d+$"},
	}, false)
	if msg != "" {
		t.Fatalf("unexpected normalizeRule error: %q", msg)
	}
	if errMsg := validateAdminRuleDraft(validRegexDraft); errMsg != "" {
		t.Fatalf("expected valid regex draft to pass, got %q", errMsg)
	}

	// 2. Quiet hours pairing & HH:MM validation (top-level & per-destination).
	cases := []struct {
		name     string
		strategy object
		wantErr  bool
	}{
		{"empty strategy", object{}, false},
		{"both empty strings", object{"silentFrom": "", "silentTo": ""}, false},
		{"valid range", object{"silentFrom": "23:00", "silentTo": "07:30"}, false},
		{"midnight bounds", object{"silentFrom": "00:00", "silentTo": "23:59"}, false},
		{"only silentFrom", object{"silentFrom": "23:00"}, true},
		{"only silentTo", object{"silentTo": "07:00"}, true},
		{"silentFrom blank silentTo set", object{"silentFrom": "", "silentTo": "07:00"}, true},
		{"invalid hour 24:00", object{"silentFrom": "24:00", "silentTo": "07:00"}, true},
		{"invalid minute 23:60", object{"silentFrom": "23:60", "silentTo": "07:00"}, true},
		{"single digit hour", object{"silentFrom": "9:00", "silentTo": "18:00"}, true},
		{"garbage text", object{"silentFrom": "night", "silentTo": "morning"}, true},
	}
	for _, tc := range cases {
		t.Run("top-level/"+tc.name, func(t *testing.T) {
			d := object{"matchType": "contains", "keywords": []string{"hi"}, "pushStrategy": tc.strategy}
			errMsg := validateAdminRuleDraft(d)
			if tc.wantErr && errMsg == "" {
				t.Fatalf("expected validation error for %+v", tc.strategy)
			}
			if !tc.wantErr && errMsg != "" {
				t.Fatalf("unexpected validation error for %+v: %s", tc.strategy, errMsg)
			}
		})
		t.Run("destination/"+tc.name, func(t *testing.T) {
			d := object{
				"matchType":    "contains",
				"keywords":     []string{"hi"},
				"destinations": []any{object{"targetId": float64(1), "pushStrategy": tc.strategy}},
			}
			errMsg := validateAdminRuleDraft(d)
			if tc.wantErr && errMsg == "" {
				t.Fatalf("expected destination validation error for %+v", tc.strategy)
			}
			if !tc.wantErr && errMsg != "" {
				t.Fatalf("unexpected destination validation error for %+v: %s", tc.strategy, errMsg)
			}
		})
	}

	// 3. monitor.go:80 bug fix — sourceSenderNames-only rule MUST pass monitorValidate on create and PATCH.
	createSenderNameOnly := object{
		"keywords":          []string{},
		"sourceSenderUids":  []string{},
		"sourceSenderNames": []string{"官方客服"},
		"matchType":         "contains",
	}
	if err := monitorValidate(createSenderNameOnly, nil); err != nil {
		t.Fatalf("expected sourceSenderNames-only create to pass monitorValidate, got %v", err)
	}
	// Clearing sourceSenderNames when current had it and no keywords/UIDs remain MUST fail monitorValidate!
	currentWithSenderName := object{
		"keywords":          []string{},
		"sourceSenderUids":  []string{},
		"sourceSenderNames": []string{"官方客服"},
		"matchType":         "contains",
	}
	clearSenderNames := object{
		"sourceSenderNames": []string{},
	}
	if err := monitorValidate(clearSenderNames, currentWithSenderName); err == nil {
		t.Fatalf("expected clearing last sourceSenderNames to fail monitorValidate")
	}
}

func TestRetryPushJobStatusRulesAndUnsupportedChannelTestMessage(t *testing.T) {
	for _, st := range []string{"failed", "dead"} {
		if !isRetryablePushJobStatus(st) {
			t.Fatalf("expected status %q to be retryable", st)
		}
	}
	for _, st := range []string{"queued", "sending", "delivering", "sent", "cancelled", ""} {
		if isRetryablePushJobStatus(st) {
			t.Fatalf("expected status %q NOT to be retryable", st)
		}
	}

	// Verify testAdminChannel no longer emits stale "Phase 1" message on unsupported platform.
	s := &Server{}
	httpReq := httptest.NewRequest(http.MethodPost, "/api/admin/channels/slack/1/test", nil)
	httpReq.SetPathValue("platform", "slack")
	httpReq.SetPathValue("id", "1")
	_, err := s.testAdminChannel(&request{Request: httpReq, owner: "u1"})
	if err == nil {
		t.Fatalf("expected error for unsupported platform")
	}
	if strings.Contains(err.Error(), "Phase 1") {
		t.Fatalf("stale Phase 1 error message still returned: %v", err)
	}
}

func TestNotifyAdminNewEndpointsSchemaValidation(t *testing.T) {
	docsDir, err := filepath.Abs(filepath.Join("..", "..", "dist", "viewer-docs"))
	if err != nil {
		t.Fatal(err)
	}
	contracts, err := loadRequestContracts(docsDir)
	if err != nil {
		t.Fatalf("loadRequestContracts failed: %v", err)
	}

	// POST /api/admin/targets/:id/test must accept empty body, {}, and {"message":"hi"}.
	cTest, ok := contracts["POST /api/admin/targets/:id/test"]
	if !ok {
		t.Fatalf("missing contract for POST /api/admin/targets/:id/test")
	}
	for _, tc := range []struct {
		name        string
		contentType string
		body        string
		id          string
		wantErr     bool
	}{
		{"empty body no content-type", "", "", "42", false},
		{"empty json object", "application/json", `{}`, "42", false},
		{"custom message", "application/json", `{"message":"hello"}`, "42", false},
		{"invalid id", "", "", "abc", true},
	} {
		t.Run("test-target/"+tc.name, func(t *testing.T) {
			httpReq := httptest.NewRequest(http.MethodPost, "/api/admin/targets/"+tc.id+"/test", strings.NewReader(tc.body))
			if tc.contentType != "" {
				httpReq.Header.Set("Content-Type", tc.contentType)
			}
			httpReq.SetPathValue("id", tc.id)
			err := cTest.validate(&request{Request: httpReq, routeMethod: http.MethodPost, q: httpReq.URL.Query()})
			if tc.wantErr && err == nil {
				t.Fatalf("expected error, got nil")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}

	// POST /api/admin/push-jobs/:id/retry must accept empty body and {}.
	cRetry, ok := contracts["POST /api/admin/push-jobs/:id/retry"]
	if !ok {
		t.Fatalf("missing contract for POST /api/admin/push-jobs/:id/retry")
	}
	for _, tc := range []struct {
		name        string
		contentType string
		body        string
		id          string
		wantErr     bool
	}{
		{"empty body", "", "", "7", false},
		{"empty json object", "application/json", `{}`, "7", false},
		{"invalid id", "", "", "nope", true},
	} {
		t.Run("retry-job/"+tc.name, func(t *testing.T) {
			httpReq := httptest.NewRequest(http.MethodPost, "/api/admin/push-jobs/"+tc.id+"/retry", strings.NewReader(tc.body))
			if tc.contentType != "" {
				httpReq.Header.Set("Content-Type", tc.contentType)
			}
			httpReq.SetPathValue("id", tc.id)
			err := cRetry.validate(&request{Request: httpReq, routeMethod: http.MethodPost, q: httpReq.URL.Query()})
			if tc.wantErr && err == nil {
				t.Fatalf("expected error, got nil")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestNotifyAdminEndpointsIntegration(t *testing.T) {
	db, orm := openViewerSearchTestDB(t)
	ctx := context.Background()
	docsDir, err := filepath.Abs(filepath.Join("..", "..", "dist", "viewer-docs"))
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())

	tgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bot123:ok/sendMessage":
			_ = json.NewEncoder(w).Encode(object{"ok": true, "result": object{"message_id": 777}})
		case "/bot123:ok/getChat":
			_ = json.NewEncoder(w).Encode(object{"ok": true, "result": object{"type": "group", "title": "Ops"}})
		default:
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(object{"ok": false, "description": "Bad Request: chat not found"})
		}
	}))
	defer tgSrv.Close()

	cfg := workerconfig.Application{
		Config: workerconfig.Config{Timezone: "Asia/Shanghai"},
	}
	s, err := New(db, cfg, "notification-admin,notification-targets,notification-rules", "", "", "", docsDir, false)
	if err != nil {
		t.Fatalf("viewer.New failed: %v", err)
	}
	defer s.Close()

	owner := "notify-test-owner"
	now := time.Now().Unix()
	pwHash := "x"
	if err := orm.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID:           owner,
		Username:     owner,
		PasswordHash: &pwHash,
		Role:         "admin",
		Status:       "active",
		CreatedAt:    now,
		UpdatedAt:    now,
	}).Error; err != nil {
		t.Fatalf("seed app_user failed: %v", err)
	}

	// 1. Create channel with proxy settings & password.
	createRes, err := s.createAdminChannel(&request{
		Request: httptest.NewRequest(http.MethodPost, "/api/admin/channels", nil),
		owner:   owner,
		body: object{
			"platform":      "telegram",
			"label":         "Main Bot",
			"botToken":      "123:ok",
			"apiRoot":       tgSrv.URL,
			"proxyType":     "socks5",
			"proxyHost":     "127.0.0.1",
			"proxyPort":     float64(1080),
			"proxyUsername": "proxyuser",
			"proxyPassword": "secret-proxy-pw",
			"enabled":       true,
			"locale":        "zh-CN",
		},
	})
	if err != nil {
		t.Fatalf("createAdminChannel failed: %v", err)
	}
	chID := createRes.(object)["id"].(int64)

	// Insert worker heartbeat with botUsername and lastError.
	if err := orm.WithContext(ctx).Create(&models.WorkerHeartbeat{
		WorkerKey:     "telegram-bot:" + strconv.FormatInt(chID, 10),
		Owner:         owner,
		SessionStatus: "active",
		BreakerState:  "closed",
		LastBeatAt:    now,
		CountersJSON:  `{"botUsername":"alert_bot","consecutiveFailures":0,"nextRetryAt":0,"lastError":null}`,
		UpdatedAt:     now,
	}).Error; err != nil {
		t.Fatalf("insert heartbeat: %v", err)
	}

	// Verify listAdminChannels returns enriched fields and masks password.
	listReq := httptest.NewRequest(http.MethodGet, "/api/admin/channels?platform=telegram", nil)
	listRes, err := s.listAdminChannels(&request{Request: listReq, owner: owner, q: listReq.URL.Query()})
	if err != nil {
		t.Fatalf("listAdminChannels failed: %v", err)
	}
	channels := listRes.(object)["channels"].([]object)
	if len(channels) != 1 {
		t.Fatalf("expected 1 channel, got %d", len(channels))
	}
	ch := channels[0]
	if ch["pollerState"] != "active" || ch["botUsername"] != "alert_bot" || ch["proxyConfigured"] != true || ch["hasProxyPassword"] != true {
		t.Fatalf("unexpected enriched channel: %+v", ch)
	}

	// PATCH with empty proxyPassword must preserve existing password.
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/admin/channels/telegram/"+strconv.FormatInt(chID, 10), nil)
	patchReq.SetPathValue("platform", "telegram")
	patchReq.SetPathValue("id", strconv.FormatInt(chID, 10))
	if _, err := s.updateAdminChannel(&request{
		Request: patchReq,
		owner:   owner,
		body:    object{"label": "Main Bot Renamed", "proxyPassword": "", "proxyType": "none", "proxyHost": ""},
	}); err != nil {
		t.Fatalf("updateAdminChannel failed: %v", err)
	}
	var savedBot models.TelegramBot
	if err := orm.WithContext(ctx).Where("id = ?", chID).Take(&savedBot).Error; err != nil {
		t.Fatalf("load saved bot: %v", err)
	}
	if savedBot.ProxyPassword != "secret-proxy-pw" {
		t.Fatalf("expected proxy password preserved on blank PATCH, got %q", savedBot.ProxyPassword)
	}

	// 2. Create target, PATCH displayName, and POST /api/admin/targets/{id}/test.
	tReq := httptest.NewRequest(http.MethodPost, "/api/admin/targets", nil)
	tRes, err := s.notifyTargets(&request{
		Request:     tReq,
		routeMethod: http.MethodPost,
		owner:       owner,
		body: object{
			"platform":        "telegram",
			"channelConfigId": float64(chID),
			"chatId":          "-100999",
			"chatType":        "group",
			"displayName":     "Initial Name",
		},
	})
	if err != nil {
		t.Fatalf("create target failed: %v", err)
	}
	targetID := tRes.(object)["id"].(int)

	tpReq := httptest.NewRequest(http.MethodPatch, "/api/admin/targets/"+strconv.Itoa(targetID), nil)
	tpReq.SetPathValue("id", strconv.Itoa(targetID))
	if _, err := s.notifyTargets(&request{
		Request:     tpReq,
		routeMethod: http.MethodPatch,
		owner:       owner,
		body:        object{"displayName": "Updated Name"},
	}); err != nil {
		t.Fatalf("patch target displayName failed: %v", err)
	}

	testTargetReq := httptest.NewRequest(http.MethodPost, "/api/admin/targets/"+strconv.Itoa(targetID)+"/test", nil)
	testTargetReq.SetPathValue("id", strconv.Itoa(targetID))
	testTargetRes, err := s.testAdminTarget(&request{Request: testTargetReq, owner: owner})
	if err != nil {
		t.Fatalf("testAdminTarget failed: %v", err)
	}
	if testTargetRes.(object)["ok"] != true || testTargetRes.(object)["messageId"] != "777" {
		t.Fatalf("unexpected testAdminTarget result: %+v", testTargetRes)
	}

	// 3. Retry push jobs: failed -> 200 queued, dead -> 200 queued, sent -> 409, missing -> 404.
	mkJob := func(status string) int64 {
		lastErr := "boom"
		pj := models.PushJob{
			OwnerUserID:     owner,
			Platform:        "telegram",
			ChannelConfigID: int(chID),
			TargetChat:      "-100999",
			AlertJSON:       "{}",
			Status:          status,
			Attempts:        3,
			LastError:       &lastErr,
			CreatedAt:       now,
			UpdatedAt:       now,
		}
		if err := orm.WithContext(ctx).Omit("id").Create(&pj).Error; err != nil {
			t.Fatalf("insert push job (%s): %v", status, err)
		}
		return pj.ID
	}
	for _, st := range []string{"failed", "dead"} {
		jid := mkJob(st)
		rReq := httptest.NewRequest(http.MethodPost, "/api/admin/push-jobs/"+strconv.FormatInt(jid, 10)+"/retry", nil)
		rReq.SetPathValue("id", strconv.FormatInt(jid, 10))
		rRes, err := s.retryAdminPushJob(&request{Request: rReq, owner: owner})
		if err != nil {
			t.Fatalf("retryAdminPushJob(%s) failed: %v", st, err)
		}
		jobObj := rRes.(object)["job"].(object)
		if rRes.(object)["ok"] != true || jobObj["status"] != "queued" || jobObj["attempts"] != float64(0) || jobObj["lastError"] != nil {
			t.Fatalf("unexpected retried job (%s): %+v", st, rRes)
		}
	}
	sentID := mkJob("sent")
	sentReq := httptest.NewRequest(http.MethodPost, "/api/admin/push-jobs/"+strconv.FormatInt(sentID, 10)+"/retry", nil)
	sentReq.SetPathValue("id", strconv.FormatInt(sentID, 10))
	if _, err := s.retryAdminPushJob(&request{Request: sentReq, owner: owner}); err == nil {
		t.Fatalf("expected 409 conflict retrying sent job")
	} else if ae, ok := err.(apiError); !ok || ae.status != 409 {
		t.Fatalf("expected apiError 409, got %#v", err)
	}
	missingReq := httptest.NewRequest(http.MethodPost, "/api/admin/push-jobs/99999999/retry", nil)
	missingReq.SetPathValue("id", "99999999")
	if _, err := s.retryAdminPushJob(&request{Request: missingReq, owner: owner}); err == nil {
		t.Fatalf("expected 404 retrying missing job")
	} else if ae, ok := err.(apiError); !ok || ae.status != 404 {
		t.Fatalf("expected apiError 404, got %#v", err)
	}
}

func TestMonitorValidatePooledGojaJSParityAndConcurrency(t *testing.T) {
	// JS lookbehind (?<=a)b must succeed (RE2 does not support lookbehind), invalid regex must fail,
	// and subsequent valid regex must still succeed on the reused pooled runtime.
	if err := monitorValidate(object{"matchType": "regex", "keywords": []string{"(?<=a)b"}}, nil); err != nil {
		t.Fatalf("expected JS lookbehind regex to pass, got %v", err)
	}
	if err := monitorValidate(object{"matchType": "regex", "keywords": []string{"[unclosed"}}, nil); err == nil {
		t.Fatalf("expected invalid regex to fail")
	}
	if err := monitorValidate(object{"matchType": "regex", "keywords": []string{"(?<=foo)bar"}}, nil); err != nil {
		t.Fatalf("expected valid regex after invalid regex to pass, got %v", err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				if err := monitorValidate(object{"matchType": "regex", "keywords": []string{"(?<=a)b", "^hello\\s+\\d+$"}}, nil); err != nil {
					t.Errorf("concurrent valid regex failed: %v", err)
				}
				if err := monitorValidate(object{"matchType": "regex", "keywords": []string{"(unclosed"}}, nil); err == nil {
					t.Errorf("concurrent invalid regex unexpectedly passed")
				}
			}
		}()
	}
	wg.Wait()

	// Verify newNotifyProxyHTTPClient clones http.DefaultTransport defaults.
	c, err := newNotifyProxyHTTPClient("none", "", 0, "", "")
	if err != nil {
		t.Fatalf("newNotifyProxyHTTPClient failed: %v", err)
	}
	tr, ok := c.Transport.(*http.Transport)
	if !ok || tr.TLSHandshakeTimeout == 0 || tr.IdleConnTimeout == 0 {
		t.Fatalf("expected cloned DefaultTransport timeouts, got %+v", tr)
	}
}

func TestParseHeartbeatCountersStringAndMap(t *testing.T) {
	if got := parseHeartbeatCounters(nil); got != nil {
		t.Fatalf("expected nil for nil input, got %+v", got)
	}
	if got := parseHeartbeatCounters("   "); got != nil {
		t.Fatalf("expected nil for blank string, got %+v", got)
	}
	if got := parseHeartbeatCounters("{invalid"); got != nil {
		t.Fatalf("expected nil for invalid json, got %+v", got)
	}
	fromStr := parseHeartbeatCounters(`{"consecutiveFailures":4,"nextRetryAt":1700000123000}`)
	if cf, ok := notifyIntVal(fromStr["consecutiveFailures"]); !ok || cf != 4 {
		t.Fatalf("expected consecutiveFailures=4 from string JSON, got %+v", fromStr)
	}
	fromMap := parseHeartbeatCounters(object{"consecutiveFailures": float64(2)})
	if cf, ok := notifyIntVal(fromMap["consecutiveFailures"]); !ok || cf != 2 {
		t.Fatalf("expected consecutiveFailures=2 from map, got %+v", fromMap)
	}
}

func TestNotifyAuditRegressionFixes(t *testing.T) {
	// 1. enabledInt handles falsy numeric/string representations without breaking nil default=1.
	for _, falsy := range []any{false, 0, int64(0), float64(0), "0", "false", "FALSE"} {
		if got := enabledInt(falsy); got != 0 {
			t.Errorf("enabledInt(%#v) = %d, want 0", falsy, got)
		}
	}
	for _, truthy := range []any{nil, true, 1, float64(1), "1", "true"} {
		if got := enabledInt(truthy); got != 1 {
			t.Errorf("enabledInt(%#v) = %d, want 1", truthy, got)
		}
	}

	// 2. normalizeRule on PATCH drops blank/nil matchType instead of writing empty/null to DB.
	for _, rawMT := range []any{"", nil} {
		draft, msg := normalizeRule(object{"name": "renamed", "matchType": rawMT}, true)
		if msg != "" {
			t.Fatalf("normalizeRule PATCH unexpected error: %q", msg)
		}
		if _, exists := draft["matchType"]; exists {
			t.Fatalf("normalizeRule PATCH should omit blank/nil matchType, got %+v", draft)
		}
	}

	// 3. newNotifyProxyHTTPClient rejects misconfigured proxy settings & does not follow redirects.
	for _, tc := range []struct {
		pt, host string
		port     int
	}{
		{"socks5", "", 1080},
		{"http", "127.0.0.1", 0},
		{"https", "127.0.0.1", 70000},
		{"ftp", "127.0.0.1", 8080},
	} {
		if _, err := newNotifyProxyHTTPClient(tc.pt, tc.host, tc.port, "", ""); err == nil {
			t.Errorf("expected error for invalid proxy (%q, %q, %d)", tc.pt, tc.host, tc.port)
		}
	}
	redirectTargetHit := false
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetHit = true
		w.WriteHeader(200)
	}))
	defer targetSrv.Close()
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/steal", http.StatusFound)
	}))
	defer redirSrv.Close()
	noRedirClient, err := newNotifyProxyHTTPClient("none", "", 0, "", "")
	if err != nil {
		t.Fatal(err)
	}
	resRedir := validateTelegramGetMe(context.Background(), noRedirClient, "secret-tok", redirSrv.URL)
	if resRedir["ok"] != false || redirectTargetHit {
		t.Fatalf("expected redirect not to be followed (hit=%v, res=%+v)", redirectTargetHit, resRedir)
	}

	// 4. validateDiscordGetMe maps non-401 HTTP errors accurately (not "network").
	dcSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("Authorization") {
		case "Bot forbidden":
			http.Error(w, "Missing Access", 403)
		case "Bot limited":
			http.Error(w, "Rate limited", 429)
		default:
			http.Error(w, "Upstream error", 500)
		}
	}))
	defer dcSrv.Close()
	for tok, wantReason := range map[string]string{
		"forbidden": "forbidden",
		"limited":   "rate_limited",
		"boom":      "provider",
	} {
		res := validateDiscordGetMe(context.Background(), dcSrv.Client(), tok, dcSrv.URL)
		if res["ok"] != false || res["reason"] != wantReason {
			t.Errorf("validateDiscordGetMe(%s) = %+v, want reason=%s", tok, res, wantReason)
		}
	}

	// 5. createAdminChannel / updateAdminChannel set HTTP 400 on unsupported platform.
	s := &Server{}
	reqCreate := &request{Request: httptest.NewRequest(http.MethodPost, "/api/admin/channels", nil), owner: "u1", body: object{"platform": "slack"}}
	createOut, err := s.createAdminChannel(reqCreate)
	if err != nil || reqCreate.status != 400 || createOut.(object)["ok"] != false {
		t.Fatalf("createAdminChannel unsupported platform: status=%d out=%+v err=%v", reqCreate.status, createOut, err)
	}
	httpPatch := httptest.NewRequest(http.MethodPatch, "/api/admin/channels/slack/1", nil)
	httpPatch.SetPathValue("platform", "slack")
	httpPatch.SetPathValue("id", "1")
	reqPatch := &request{Request: httpPatch, owner: "u1", body: object{"label": "x"}}
	patchOut, err := s.updateAdminChannel(reqPatch)
	if err != nil || reqPatch.status != 400 || patchOut.(object)["ok"] != false {
		t.Fatalf("updateAdminChannel unsupported platform: status=%d out=%+v err=%v", reqPatch.status, patchOut, err)
	}

	// 6. validateImportRuleRow rejects negative/fractional targetId and preserves earlier validation errors.
	r0 := validateImportRuleRow(0, object{"platform": "telegram", "channelConfigId": float64(1), "targetId": float64(-5), "keywords": []any{"hi"}}, nil, nil, nil)
	r1 := validateImportRuleRow(1, object{"platform": "telegram", "channelConfigId": float64(1), "targetId": float64(1.5), "keywords": []any{"hi"}}, nil, nil, nil)
	r2 := validateImportRuleRow(2, object{"platform": "telegram", "channelConfigId": float64(1), "chatId": "100", "matchType": "bogus", "keywords": []any{}}, nil, nil, nil)
	if r0["ok"] != false || !strings.Contains(txt(r0["error"]), "targetId") {
		t.Fatalf("expected negative targetId rejection, got %+v", r0)
	}
	if r1["ok"] != false || !strings.Contains(txt(r1["error"]), "targetId") {
		t.Fatalf("expected fractional targetId rejection, got %+v", r1)
	}
	if r2["ok"] != false || !strings.Contains(txt(r2["error"]), "matchType") {
		t.Fatalf("expected matchType error to be preserved, got %+v", r2)
	}

	// 7. validateNotifyBaseURL blocks metadata hosts and query/fragment injection; Discord errors do not echo raw HTML.
	for _, bad := range []string{
		"http://169.254.169.254/latest/meta-data/?",
		"https://metadata.google.internal/computeMetadata/v1",
		"https://api.telegram.org/?foo=bar",
		"https://discord.com/api/v10#frag",
		"ftp://example.com",
	} {
		if _, err := validateNotifyBaseURL(bad); err == nil {
			t.Fatalf("expected validateNotifyBaseURL(%q) to fail", bad)
		}
	}
	if got, err := validateNotifyBaseURL("http://127.0.0.1:8080/"); err != nil || got != "http://127.0.0.1:8080" {
		t.Fatalf("expected local loopback base URL to remain valid, got %q, %v", got, err)
	}
	htmlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(502)
		_, _ = w.Write([]byte("<html><body>secret internal page</body></html>"))
	}))
	defer htmlSrv.Close()
	htmlRes := validateDiscordGetMe(context.Background(), htmlSrv.Client(), "tok", htmlSrv.URL)
	if htmlRes["ok"] != false || strings.Contains(txt(htmlRes["error"]), "secret internal page") {
		t.Fatalf("expected non-JSON Discord error not to echo raw body, got %+v", htmlRes)
	}
}
