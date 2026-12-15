package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
)

func TestRenderAlertSenderOnlyAndLocalePrefix(t *testing.T) {
	raw := `{"matchedKeywords":[],"senderName":"Alice","groupName":"OpsGroup","messageTime":1700000000,"content":"Hello world"}`

	zh, err := renderAlert(raw, "", "zh-CN", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(zh, "🔔 <b>发送者匹配</b>") {
		t.Fatalf("expected Chinese sender-match header, got:\n%s", zh)
	}
	if !strings.Contains(zh, "<b>发送者：</b>Alice") {
		t.Fatalf("expected Chinese sender label, got:\n%s", zh)
	}

	// en-US must match English locale prefix (previously failed when checking locale == "en")
	en, err := renderAlert(raw, "", "en-US", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(en, "🔔 <b>Sender match</b>") {
		t.Fatalf("expected English sender-match header for en-US, got:\n%s", en)
	}
	if !strings.Contains(en, "<b>Sender:</b>Alice") {
		t.Fatalf("expected English sender label for en-US, got:\n%s", en)
	}

	// Content truncation should allow up to 900 UTF-16 chars (previously 200)
	longContent := strings.Repeat("测", 600)
	longRaw, _ := json.Marshal(map[string]any{
		"matchedKeywords": []string{"alert"},
		"senderName":      "Bob",
		"groupName":       "G1",
		"messageTime":     1700000000,
		"content":         longContent,
	})
	rendered600, err := renderAlert(string(longRaw), "", "zh-CN", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(rendered600, longContent) {
		t.Fatalf("expected 600-char content not to be truncated under 900-char limit")
	}

	tooLong := strings.Repeat("A", 1200)
	tooLongRaw, _ := json.Marshal(map[string]any{
		"matchedKeywords": []string{"alert"},
		"senderName":      "Bob",
		"groupName":       "G1",
		"messageTime":     1700000000,
		"content":         tooLong,
	})
	rendered1200, err := renderAlert(string(tooLongRaw), "", "en-US", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(rendered1200, strings.Repeat("A", 905)) || !strings.HasSuffix(rendered1200, "…") {
		t.Fatalf("expected 1200-char content to be truncated to 900 chars with ellipsis")
	}
}

func TestRenderAlertViewerLinkAndPublicURLFilter(t *testing.T) {
	raw := `{"accountId":"acc1","groupId":"grp2","messageId":"msg3","ruleId":42,"matchedKeywords":["燃气"],"senderName":"张三","groupName":"测试群","messageTime":1700000000,"content":"有消息"}`

	pubURL, _ := url.Parse("https://viewer.example.com/")
	gotPub, meta, err := renderAlertWithLink(raw, "", "zh-CN", time.UTC, pubURL)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if meta.RuleID != 42 || meta.AccountID != "acc1" || meta.GroupID != "grp2" || meta.MessageID != "msg3" {
		t.Fatalf("unexpected meta: %+v", meta)
	}
	if !strings.Contains(gotPub, `<a href="https://viewer.example.com/?accountId=acc1&amp;groupId=grp2&amp;messageId=msg3">🔗 查看原消息</a>`) {
		t.Fatalf("expected clickable Viewer link, got:\n%s", gotPub)
	}

	// Localhost URL must NOT emit Viewer link
	localURL, _ := url.Parse("http://localhost:8787/")
	gotLocal, _, err := renderAlertWithLink(raw, "", "en-US", time.UTC, localURL)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(gotLocal, "http://localhost:8787") || strings.Contains(gotLocal, "<a href=") {
		t.Fatalf("expected localhost URL to be omitted, got:\n%s", gotLocal)
	}
}

func TestSendHTMLFallbackOnParseEntitiesError(t *testing.T) {
	var calls atomic.Int32
	var seenParseModes []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		pm, _ := body["parse_mode"].(string)
		seenParseModes = append(seenParseModes, pm)
		n := calls.Add(1)
		if n == 1 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: can't parse entities: Unsupported start tag \"bad\""}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
	}))
	defer srv.Close()

	c := newClient(bot{Token: "tok", Root: srv.URL})
	defer c.http.CloseIdleConnections()

	if err := c.sendHTML(context.Background(), "123", "<bad>broken html", 0, nil); err != nil {
		t.Fatalf("expected fallback send to succeed, got error: %v", err)
	}
	if calls.Load() != 2 {
		t.Fatalf("expected 2 API calls (HTML + plain fallback), got %d", calls.Load())
	}
	if seenParseModes[0] != "HTML" || seenParseModes[1] != "" {
		t.Fatalf("unexpected parse_mode sequence: %#v", seenParseModes)
	}
}

func TestTelegramClientPooling(t *testing.T) {
	w := &worker{}
	b1 := bot{ID: 1, Token: "tok-a", Root: "https://api.telegram.org"}
	c1 := w.telegramClient(b1)
	c2 := w.telegramClient(b1)
	if c1 != c2 {
		t.Fatalf("expected identical bot config to reuse pooled client")
	}
	b2 := bot{ID: 1, Token: "tok-b", Root: "https://api.telegram.org"}
	c3 := w.telegramClient(b2)
	if c3 == c1 {
		t.Fatalf("expected changed bot config to rebuild pooled client")
	}
}

func TestMarkdownToTelegramHTMLAndCitations(t *testing.T) {
	base, _ := url.Parse("https://archive.example/")
	md := strings.Join([]string{
		"### **每日摘要**",
		"- **重点事件**：提及 `code_var` 和 *斜体* 内容 [1001, 1002]",
		"* 普通列表项 <raw>",
		"```go",
		"x := [999] // **not bold**",
		"```",
	}, "\n")
	got := citationHTML(md, base, "acc", "grp")

	for _, want := range []string{
		"<b>每日摘要</b>",
		"• <b>重点事件</b>：提及 <code>code_var</code> 和 <i>斜体</i> 内容",
		`<a href="https://archive.example/?accountId=acc&amp;groupId=grp&amp;messageId=1001">1001</a>`,
		`<a href="https://archive.example/?accountId=acc&amp;groupId=grp&amp;messageId=1002">1002</a>`,
		"• 普通列表项 &lt;raw&gt;",
		"<pre><code>x := [999] // **not bold**</code></pre>",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q in rendered HTML:\n%s", want, got)
		}
	}
	if strings.Contains(got, "<b><b>") {
		t.Fatalf("unexpected nested <b><b> tag in:\n%s", got)
	}
	if strings.Contains(got, "messageId=999") {
		t.Fatalf("citation inside fenced code block should not be linked:\n%s", got)
	}
}

func TestPublicationChunksParagraphPreference(t *testing.T) {
	p1 := strings.Repeat("甲", 2500)
	p2 := strings.Repeat("乙", 1200)
	body := p1 + "\n\n" + p2
	chunks := publicationChunks(body)
	if len(chunks) != 2 {
		t.Fatalf("expected 2 chunks, got %d", len(chunks))
	}
	if chunks[0] != p1+"\n\n" || chunks[1] != p2 {
		t.Fatalf("expected split at paragraph boundary (\\n\\n), got lens %d and %d", len(utf16.Encode([]rune(chunks[0]))), len(utf16.Encode([]rune(chunks[1]))))
	}
	if strings.Join(chunks, "") != body {
		t.Fatalf("rejoined chunks do not match original body")
	}
}

func TestFormatAIHeader(t *testing.T) {
	zh := formatAIHeader("zh-CN", "summary", "核心群", "2026-12-05", "2026-12-05", "重点关注")
	if zh != "<b>📊 群日报 · 核心群（2026-12-05） · 提示词：重点关注</b>" {
		t.Fatalf("unexpected zh summary header: %s", zh)
	}
	en := formatAIHeader("en-US", "ask", "Core <Group>", "2026-12-05", "2026-12-06", "")
	if en != "<b>💬 Group Q&amp;A · Core &lt;Group&gt; (2026-12-05 ~ 2026-12-06)</b>" {
		t.Fatalf("unexpected en ask header: %s", en)
	}
}

func TestBuildProxyTransportHTTPSAndSOCKS5H(t *testing.T) {
	trHTTPS, uHTTPS := buildProxyTransport("HTTPS", "proxy.example.com", 8443, "", "secret-pass")
	if uHTTPS == nil || uHTTPS.Scheme != "https" || uHTTPS.Host != "proxy.example.com:8443" {
		t.Fatalf("unexpected https proxy URL: %v", uHTTPS)
	}
	if uHTTPS.User == nil {
		t.Fatalf("expected password-only auth to be preserved on proxy URL")
	}
	if pwd, ok := uHTTPS.User.Password(); !ok || pwd != "secret-pass" {
		t.Fatalf("unexpected proxy password: %q %v", pwd, ok)
	}
	req, _ := http.NewRequest("GET", "https://api.telegram.org/", nil)
	if got, err := trHTTPS.Proxy(req); err != nil || got == nil || got.Scheme != "https" {
		t.Fatalf("trHTTPS.Proxy failed: got=%v err=%v", got, err)
	}

	trSocks, uSocks := buildProxyTransport(" socks5h ", "127.0.0.1", 1080, "alice", "pw")
	if uSocks == nil || uSocks.Scheme != "socks5h" || uSocks.Host != "127.0.0.1:1080" {
		t.Fatalf("unexpected socks5h proxy URL: %v", uSocks)
	}
	if got, err := trSocks.Proxy(req); err != nil || got == nil || got.Scheme != "socks5h" {
		t.Fatalf("trSocks.Proxy failed: got=%v err=%v", got, err)
	}
	dialer := discordWSDialer(uSocks)
	if dialer.NetDialContext == nil {
		t.Fatalf("expected discordWSDialer to configure SOCKS5 dialer for socks5h")
	}

	trNone, uNone := buildProxyTransport("none", "127.0.0.1", 1080, "", "")
	if uNone != nil || trNone.Proxy != nil {
		t.Fatalf("expected none proxy type to leave transport unproxied")
	}

	_, uIPv6 := buildProxyTransport("http", "[::1]", 8080, "", "")
	if uIPv6 == nil || uIPv6.Host != "[::1]:8080" {
		t.Fatalf("expected bracketed IPv6 proxy host to normalize cleanly, got %v", uIPv6)
	}
	_, uBadPort := buildProxyTransport("http", "127.0.0.1", 65536, "", "")
	if uBadPort != nil {
		t.Fatalf("expected out-of-range port 65536 to be rejected, got %v", uBadPort)
	}
}

func TestRenderAlertMessageTypesAndRedEnvelope(t *testing.T) {
	// Empty-content red envelope alert in zh-CN and en-US
	raw := `{"accountId":"acc1","groupId":"grp2","messageId":"msg9","ruleId":7,"routeSource":"message_type","matchedKeywords":[],"messageTypes":["red_envelope"],"senderName":"Alice","groupName":"VIP群","messageTime":1700000000,"content":""}`

	zh, err := renderAlert(raw, "", "zh-CN", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(zh, "🔔 <b>#红包</b>") || !strings.Contains(zh, "[红包]") {
		t.Fatalf("expected red envelope header and fallback content in zh-CN, got:\n%s", zh)
	}

	en, err := renderAlert(raw, "", "en-US", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(en, "🔔 <b>#Red Envelope</b>") || !strings.Contains(en, "[Red Envelope]") {
		t.Fatalf("expected red envelope header and fallback content in en-US, got:\n%s", en)
	}

	// Custom template using {{messageType}} with non-empty content
	rawWithText := `{"matchedKeywords":[],"messageTypes":["red_envelope"],"senderName":"Bob","groupName":"G1","messageTime":1700000000,"content":"恭喜发财"}`
	custom, err := renderAlert(rawWithText, "[{{messageType}}] {{sender}}: {{content}}", "zh-CN", time.UTC)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if custom != "[红包] Bob: 恭喜发财" {
		t.Fatalf("unexpected custom template output: %q", custom)
	}

	// Discord alert rendering
	dc, err := renderDiscordAlert(raw, "", "zh-CN", time.UTC)
	if err != nil {
		t.Fatalf("unexpected discord render error: %v", err)
	}
	if !strings.Contains(dc, "🔔 #红包") || !strings.Contains(dc, "[红包]") {
		t.Fatalf("expected red envelope discord alert, got:\n%s", dc)
	}
}

func assertBalancedSimpleHTML(t *testing.T, s string) {
	t.Helper()
	var stack []string
	for i := 0; i < len(s); i++ {
		if s[i] != '<' {
			continue
		}
		end := strings.IndexByte(s[i:], '>')
		if end < 0 {
			t.Fatalf("unclosed '<' in %q", s)
		}
		tag := s[i+1 : i+end]
		i += end
		if strings.HasPrefix(tag, "/") {
			name := tag[1:]
			if len(stack) == 0 || stack[len(stack)-1] != name {
				t.Fatalf("cross-nested or unmatched closing tag </%s> (stack=%v) in %q", name, stack, s)
			}
			stack = stack[:len(stack)-1]
		} else {
			name := strings.Fields(tag)[0]
			stack = append(stack, name)
		}
	}
	if len(stack) != 0 {
		t.Fatalf("unclosed tags %v in %q", stack, s)
	}
}

func TestMarkdownOverlappingBoldItalicDoesNotCrossNest(t *testing.T) {
	for _, sample := range []string{
		"**bold *inside** outside*",
		"*italic **bold* end**",
		"**a** **b**",
		"*a **b** c*",
		"### *heading*\n**bold *nested* text**",
	} {
		got := citationHTML(sample, nil, "", "")
		assertBalancedSimpleHTML(t, got)
	}
	// Valid properly nested italic inside bold renders cleanly
	got3 := citationHTML("**bold *nested* text**", nil, "", "")
	if got3 != "<b>bold <i>nested</i> text</b>" {
		t.Fatalf("valid nested bold/italic failed: %q", got3)
	}
	// Escaped literal < and > inside italic still works cleanly
	got4 := citationHTML("*a < b*", nil, "", "")
	if got4 != "<i>a &lt; b</i>" {
		t.Fatalf("escaped literal < inside italic failed: %q", got4)
	}
}

func TestRedactSecrets(t *testing.T) {
	got := redactSecrets("dial proxy://u:my-proxy-pw@host failed for bot-tok-123", "bot-tok-123", "my-proxy-pw", "")
	if strings.Contains(got, "bot-tok-123") || strings.Contains(got, "my-proxy-pw") {
		t.Fatalf("secrets were not redacted: %q", got)
	}
	if got != "dial proxy://u:[redacted]@host failed for [redacted]" {
		t.Fatalf("unexpected redacted string: %q", got)
	}
}

func TestDiscordClientPoolingPruneAndTargetRefreshCache(t *testing.T) {
	w := &worker{}
	b1 := bot{ID: 1, Platform: "discord", Token: "tok-a", Root: "https://discord.com/api/v10"}
	c1 := w.discordClient(b1)
	c2 := w.discordClient(b1)
	if c1 != c2 {
		t.Fatalf("expected identical discord bot config to reuse pooled client")
	}
	b2 := bot{ID: 1, Platform: "discord", Token: "tok-b", Root: "https://discord.com/api/v10"}
	c3 := w.discordClient(b2)
	if c3 == c1 {
		t.Fatalf("expected changed discord bot config to rebuild pooled client")
	}
	w.pruneDiscordClients(map[int]bot{})
	if len(w.discordClients) != 0 {
		t.Fatalf("expected pruneDiscordClients to evict disabled/deleted bots, got %d", len(w.discordClients))
	}
	_ = w.discordClient(b1)
	_ = w.telegramClient(bot{ID: 2, Token: "tg-tok"})
	w.closeIdleClients()
	if len(w.discordClients) != 0 || len(w.tgClients) != 0 {
		t.Fatalf("expected closeIdleClients to clear cached clients")
	}

	now := time.Now()
	if !w.shouldRefreshTarget("discord", 1, "ch-1", now) {
		t.Fatalf("expected uncached target to require refresh")
	}
	w.markTargetRefreshed("discord", 1, "ch-1", now)
	if w.shouldRefreshTarget("discord", 1, "ch-1", now.Add(23*time.Hour)) {
		t.Fatalf("expected cached target within 24h TTL to skip refresh")
	}
	if !w.shouldRefreshTarget("discord", 1, "ch-1", now.Add(24*time.Hour)) {
		t.Fatalf("expected cached target after 24h TTL to require refresh")
	}
	// Verify cap stays bounded at targetRefreshCacheCap.
	for i := 0; i < targetRefreshCacheCap+10; i++ {
		w.markTargetRefreshed("telegram", 1, strings.Repeat("x", 1)+string(rune(i%90+33))+time.Duration(i).String(), now)
	}
	if len(w.targetRefreshCache) > targetRefreshCacheCap {
		t.Fatalf("targetRefreshCache exceeded cap: %d > %d", len(w.targetRefreshCache), targetRefreshCacheCap)
	}
}

func TestCitationSkipsLocalhostAndPublicationChunksHandlesLeadingBracket(t *testing.T) {
	localURL, _ := url.Parse("http://localhost:8787/")
	got := citationHTML("see [1001]", localURL, "acc", "grp")
	if strings.Contains(got, "localhost") || strings.Contains(got, "<a href=") {
		t.Fatalf("expected localhost citation link to be omitted, got %q", got)
	}

	body := "😀[" + strings.Repeat("a", 4000)
	chunks := publicationChunks(body)
	if len(chunks) < 2 || strings.Join(chunks, "") != body {
		t.Fatalf("unexpected chunks for leading surrogate+bracket: count=%d", len(chunks))
	}
}
