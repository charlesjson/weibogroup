package main

import (
	"context"
	"database/sql/driver"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestListChineseSeparators(t *testing.T) {
	got := list("燃气，通气、停水, 检修\n抢修")
	want := []string{"燃气", "通气", "停水", "检修", "抢修"}
	if len(got) != len(want) {
		t.Fatalf("list() = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("list()[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestValidateRegexPatterns(t *testing.T) {
	s := scope{bot: bot{Locale: "zh-CN"}, actor: tgUser{Language: "zh"}}
	if msg, ok := validateRegexPatterns([]string{`^燃气.*通气$`, `\d{4}`}, s); !ok {
		t.Fatalf("expected valid regexes to pass, got: %s", msg)
	}
	if msg, ok := validateRegexPatterns([]string{`[unclosed`}, s); ok || !strings.Contains(msg, "无效的正则表达式") {
		t.Fatalf("expected invalid regex error, got ok=%v msg=%q", ok, msg)
	}
	tooLong := strings.Repeat("a", 201)
	if msg, ok := validateRegexPatterns([]string{tooLong}, s); ok || !strings.Contains(msg, "200") {
		t.Fatalf("expected regex length error, got ok=%v msg=%q", ok, msg)
	}
}

func TestRulesPaginationAndCardButtons(t *testing.T) {
	rules := make([]chatRule, 18)
	for i := range rules {
		rules[i] = chatRule{
			id:          i + 1,
			dest:        100 + i,
			destCount:   1,
			enabled:     1,
			destEnabled: 1,
			name:        fmt.Sprintf("Rule %d", i+1),
			mode:        "contains",
			lists:       map[string][]string{"keywords": {"kw"}, "accounts": {}, "groups": {}, "senders": {}, "sendernames": {}},
		}
	}
	s := scope{bot: bot{Locale: "zh-CN"}, actor: tgUser{Language: "zh"}, rank: 3}

	p1 := s.rulesPage(rules, 1)
	if !strings.Contains(p1.text, "第 1/3 页 · 共 18 条") {
		t.Fatalf("unexpected page 1 header:\n%s", p1.text)
	}
	// 8 rule buttons + 1 nav row (Next) + 1 Back to Menu row = 10 rows
	if len(p1.buttons) != 10 {
		t.Fatalf("expected 10 button rows on page 1, got %d", len(p1.buttons))
	}
	if p1.buttons[8][0]["callback_data"] != "rl:2" {
		t.Fatalf("expected next page button rl:2, got %#v", p1.buttons[8])
	}

	p3 := s.rulesPage(rules, 3)
	if !strings.Contains(p3.text, "第 3/3 页 · 共 18 条") {
		t.Fatalf("unexpected page 3 header:\n%s", p3.text)
	}
	// 2 rule buttons + 1 nav row (Prev) + 1 Back to Menu row = 4 rows
	if len(p3.buttons) != 4 || p3.buttons[2][0]["callback_data"] != "rl:2" {
		t.Fatalf("unexpected page 3 buttons: %#v", p3.buttons)
	}

	// Owner card on shared rule has both per-destination mute, global mute, delete, and back-to-list
	shared := rules[0]
	shared.destCount = 2
	ownerCard := s.card(shared)
	var allCB []string
	for _, row := range ownerCard.buttons {
		for _, b := range row {
			allCB = append(allCB, b["callback_data"].(string))
		}
	}
	joined := strings.Join(allCB, " ")
	for _, want := range []string{"sr:1:dmute", "sr:1:mute", "sr:1:matchtype", "sr:1:senders", "sr:1:delask", "rl:1", "mn:home"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected callback %q in owner shared rule card, got: %s", want, joined)
		}
	}

	// Admin card on shared rule shows per-destination mute (dmute) and NO global mute or delete
	sAdmin := s
	sAdmin.rank = 2
	adminCard := sAdmin.card(shared)
	allCB = nil
	for _, row := range adminCard.buttons {
		for _, b := range row {
			allCB = append(allCB, b["callback_data"].(string))
		}
	}
	joined = strings.Join(allCB, " ")
	if !strings.Contains(joined, "sr:1:dmute") || strings.Contains(joined, "sr:1:mute") || strings.Contains(joined, "sr:1:delask") {
		t.Fatalf("unexpected admin shared rule card callbacks: %s", joined)
	}
}

func TestPendingEditStateAndTTL(t *testing.T) {
	w := &worker{}
	w.setPendingEdit(1, "100", "200", pendingEdit{ruleID: 9, field: "keywords", expiresAt: time.Now().Add(5 * time.Minute)})
	got, ok := w.getPendingEdit(1, "100", "200")
	if !ok || got.ruleID != 9 || got.field != "keywords" {
		t.Fatalf("expected active pending edit, got %+v %v", got, ok)
	}
	// Other user in same chat must NOT see pending edit
	if _, ok := w.getPendingEdit(1, "100", "201"); ok {
		t.Fatalf("pending edit leaked across users")
	}
	// Expired edit is pruned
	w.setPendingEdit(1, "100", "200", pendingEdit{ruleID: 9, field: "keywords", expiresAt: time.Now().Add(-1 * time.Second)})
	if _, ok := w.getPendingEdit(1, "100", "200"); ok {
		t.Fatalf("expired pending edit should not be returned")
	}
}

func sampleRuleSQLRow(id, destID, destCount, enabled, destEnabled int, mode, keywordsJSON string) ([]string, [][]driver.Value) {
	return []string{"id", "dest_id", "dest_count", "enabled", "dest_enabled", "name", "match_type", "template", "keywords", "message_types", "source_accounts", "source_groups", "source_sender_uids", "source_sender_names"},
		[][]driver.Value{{
			int64(id), int64(destID), int64(destCount), int64(enabled), int64(destEnabled),
			"TestRule", mode, "", []byte(keywordsJSON), []byte(`[]`), []byte(`[]`), []byte(`[]`), []byte(`[]`), []byte(`[]`),
		}}
}

func TestInteractiveMatchTypePickerAndPendingEditFlow(t *testing.T) {
	updatedMatchType := ""
	updatedKeywords := ""
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM monitor_rules AS r"):
			cols, rows := sampleRuleSQLRow(5, 50, 1, 1, 1, "contains", `["hello"]`)
			return cols, rows, 1, nil
		case strings.Contains(query, `UPDATE "monitor_rules"`):
			if strings.Contains(query, `"match_type"`) {
				updatedMatchType, _ = args[0].(string)
			}
			if strings.Contains(query, `"keywords"`) {
				updatedKeywords, _ = args[0].(string)
			}
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	s := scope{
		bot:        bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:       tgChat{ID: 100, Type: "private"},
		actor:      tgUser{ID: 100, Language: "zh"},
		chatID:     "100",
		userID:     "100",
		rank:       2,
		isCallback: true,
	}

	// 1. Tap Edit Match Type -> 3-button inline picker
	picker, err := w.ruleCommand(context.Background(), orm, s, "card", "5", "matchtype", 10)
	if err != nil {
		t.Fatalf("matchtype picker failed: %v", err)
	}
	if len(picker.buttons) != 2 || len(picker.buttons[0]) != 3 || picker.buttons[0][2]["callback_data"] != "sr:5:setmt:regex" {
		t.Fatalf("unexpected matchtype picker buttons: %#v", picker.buttons)
	}

	// 2. Tap sr:5:setmt:regex -> updates immediately and returns refreshed card
	card, err := w.ruleCommand(context.Background(), orm, s, "card", "5", "setmt:regex", 10)
	if err != nil || updatedMatchType != "regex" || card.callback != "已更新" || !strings.Contains(card.text, "正则表达式") {
		t.Fatalf("setmt:regex failed: err=%v mt=%q cb=%q text=%s", err, updatedMatchType, card.callback, card.text)
	}

	// 3. Tap Edit Keywords -> records pending edit & returns prompt with cancel/back buttons
	prompt, err := w.ruleCommand(context.Background(), orm, s, "card", "5", "keywords", 10)
	if err != nil {
		t.Fatalf("keywords edit prompt failed: %v", err)
	}
	if _, ok := w.getPendingEdit(1, "100", "100"); !ok {
		t.Fatalf("expected pending edit to be stored")
	}
	if !strings.Contains(prompt.text, "<code>/setrule 5 keywords &lt;value&gt;</code>") {
		t.Fatalf("expected copyable /setrule fallback in prompt, got:\n%s", prompt.text)
	}

	// 4. Send text with Chinese comma -> applies update, clears pending edit, returns updated card
	sMsg := s
	sMsg.isCallback = false
	updatedCard, err := w.ruleCommand(context.Background(), orm, sMsg, "pendingedit", "燃气，通气", "", 11)
	if err != nil {
		t.Fatalf("pendingedit failed: %v", err)
	}
	if updatedKeywords != `["燃气","通气"]` {
		t.Fatalf("expected Chinese-split JSON keywords, got: %q", updatedKeywords)
	}
	if _, ok := w.getPendingEdit(1, "100", "100"); ok {
		t.Fatalf("expected pending edit to be cleared after success")
	}
	if !strings.Contains(updatedCard.text, "已更新规则 #5") || len(updatedCard.buttons) == 0 {
		t.Fatalf("expected updated card with buttons, got:\n%s", updatedCard.text)
	}
}

func TestSharedRulePerDestinationMuteAndInvalidAccountError(t *testing.T) {
	destUpdated := false
	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM monitor_rules AS r"):
			cols, rows := sampleRuleSQLRow(8, 88, 3, 1, 1, "contains", `["kw"]`)
			return cols, rows, 1, nil
		case strings.Contains(query, `UPDATE "monitor_rule_destinations"`):
			destUpdated = true
			return nil, nil, 1, nil
		case strings.Contains(query, `FROM "accounts"`):
			return []string{"account_id"}, nil, 0, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	sAdmin := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:   tgChat{ID: -100, Type: "supergroup"},
		actor:  tgUser{ID: 50, Language: "zh"},
		chatID: "-100",
		userID: "50",
		rank:   2,
	}

	// Admin muting a shared rule updates monitor_rule_destinations (not rejected with sharedRule.ownerOnly!)
	ans, err := w.ruleCommand(context.Background(), orm, sAdmin, "mute", "8", "", 1)
	if err != nil || !destUpdated || !strings.Contains(ans.text, "本会话静音") {
		t.Fatalf("expected per-destination mute for admin on shared rule, err=%v destUpdated=%v text=%s", err, destUpdated, ans.text)
	}

	// Invalid account in /setrule returns accountNotFound (NOT command.requireOwner!)
	sOwner := sAdmin
	sOwner.rank = 3
	ans, err = w.ruleCommand(context.Background(), orm, sOwner, "setrule", "8 accounts missing_acc", "", 2)
	if err != nil || !strings.Contains(ans.text, "未找到微博账号：missing_acc") {
		t.Fatalf("expected accountNotFound message, err=%v text=%s", err, ans.text)
	}
}

func TestStatsAndRecentQueriesScopedByChat(t *testing.T) {
	orm, getCalls := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, `FROM "rule_hits"`):
			return []string{"count"}, [][]driver.Value{{int64(7)}}, 1, nil
		case strings.Contains(query, `GROUP BY "status"`):
			return []string{"status", "cnt"}, [][]driver.Value{{"sent", int64(5)}, {"dead", int64(1)}}, 2, nil
		case strings.Contains(query, `FROM "push_jobs"`):
			return []string{"id", "rule_id", "status", "alert_json", "last_error", "created_at"}, [][]driver.Value{
				{int64(99), int64(5), "dead", `{"ruleId":5,"matchedKeywords":["燃气"],"senderName":"张三","content":"测试内容"}`, "403 Forbidden: bot was blocked", time.Now().Unix()},
			}, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	s := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:   tgChat{ID: 42, Type: "private"},
		actor:  tgUser{ID: 42, Language: "zh"},
		chatID: "42",
		userID: "42",
		rank:   1,
	}
	rules := []chatRule{{id: 5, enabled: 1, destEnabled: 1}}

	statsAns, err := w.stats(context.Background(), orm, s, "stats", "7d", rules)
	if err != nil {
		t.Fatalf("/stats failed: %v", err)
	}
	if !strings.Contains(statsAns.text, "命中：7") || !strings.Contains(statsAns.text, "推送：6（成功 5，失败 1）") {
		t.Fatalf("unexpected /stats output:\n%s", statsAns.text)
	}

	recentAns, err := w.stats(context.Background(), orm, s, "recent", "5", rules)
	if err != nil {
		t.Fatalf("/recent failed: %v", err)
	}
	if !strings.Contains(recentAns.text, "R#5") || !strings.Contains(recentAns.text, "#燃气") || !strings.Contains(recentAns.text, "403 Forbidden") {
		t.Fatalf("expected enriched /recent output with rule, keyword, and last_error, got:\n%s", recentAns.text)
	}

	// Verify SQL filters target_chat inside the push_jobs query (no outer subquery bug) and created_at on rule_hits
	foundHitsWindow := false
	foundPushChatFilter := false
	for _, c := range getCalls() {
		if strings.Contains(c.Query, `FROM "rule_hits"`) && strings.Contains(c.Query, "created_at >=") {
			foundHitsWindow = true
		}
		if strings.Contains(c.Query, `FROM "push_jobs"`) && strings.Contains(c.Query, "target_chat =") && !strings.Contains(c.Query, "AS q") {
			foundPushChatFilter = true
		}
	}
	if !foundHitsWindow || !foundPushChatFilter {
		t.Fatalf("expected direct chat filter and windowed hits query; hitsWindow=%v pushChatFilter=%v", foundHitsWindow, foundPushChatFilter)
	}
}

func TestRuleCommandAvoidsFullRulesScanAndDeadHitsSubquery(t *testing.T) {
	orm, getCalls := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM monitor_rules AS r"):
			if strings.Contains(query, "rule_hits") {
				t.Errorf("unexpected dead rule_hits subquery in rules query: %s", query)
			}
			cols, rows := sampleRuleSQLRow(5, 50, 1, 1, 1, "contains", `["kw"]`)
			return cols, rows, 1, nil
		case strings.Contains(query, `FROM "push_jobs"`):
			return []string{"id"}, nil, 0, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	unbound := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:   tgChat{ID: 100, Type: "private"},
		actor:  tgUser{ID: 100, Language: "zh"},
		chatID: "100",
		userID: "100",
		rank:   0,
	}
	if _, err := w.ruleCommand(context.Background(), orm, unbound, "status", "", "", 1); err != nil {
		t.Fatalf("unbound /status failed: %v", err)
	}
	if _, err := w.ruleCommand(context.Background(), orm, unbound, "recent", "5", "", 2); err != nil {
		t.Fatalf("/recent failed: %v", err)
	}
	for _, c := range getCalls() {
		if strings.Contains(c.Query, "monitor_rules") {
			t.Fatalf("unbound /status and /recent must not query monitor_rules, got: %s", c.Query)
		}
	}
	bound := unbound
	bound.rank = 2
	if _, err := w.ruleCommand(context.Background(), orm, bound, "card", "5", "", 3); err != nil {
		t.Fatalf("card failed: %v", err)
	}
	foundByID := false
	for _, c := range getCalls() {
		if strings.Contains(c.Query, "FROM monitor_rules AS r") && strings.Contains(c.Query, "r.id =") {
			if !strings.Contains(c.Query, `FROM "monitor_rule_destinations"`) || strings.Contains(c.Query, "monitor_rule_destinations x") {
				t.Fatalf("expected composable GORM dest_count subquery in rules query, got: %s", c.Query)
			}
			foundByID = true
		}
	}
	if !foundByID {
		t.Fatalf("expected single-rule card command to query by r.id = ?")
	}
}

func TestDecodeEmptyRuleBlobsAndTemplateUpdateOnECMAScriptRegex(t *testing.T) {
	r, err := decodeChatRuleRow(chatRuleRow{
		ID:        1,
		DestID:    10,
		MatchType: "regex",
		Keywords:  nil,
	})
	if err != nil || len(r.lists["keywords"]) != 0 {
		t.Fatalf("expected empty JSON blobs to decode cleanly, got err=%v lists=%#v", err, r.lists)
	}

	orm, _ := openMockGormDB(t, func(query string, args []any) ([]string, [][]driver.Value, int64, error) {
		switch {
		case strings.Contains(query, "FROM monitor_rules AS r"):
			// ECMAScript lookbehind is valid in matcher (QuickJS) but rejected by Go RE2
			cols, rows := sampleRuleSQLRow(7, 70, 1, 1, 1, "regex", `["(?<=价格)\\d+"]`)
			return cols, rows, 1, nil
		case strings.Contains(query, `UPDATE "monitor_rule_destinations"`):
			return nil, nil, 1, nil
		}
		return nil, nil, 0, nil
	})
	w := &worker{db: orm, zone: time.UTC}
	s := scope{
		bot:    bot{ID: 1, Owner: "owner-1", Locale: "zh-CN"},
		chat:   tgChat{ID: 100, Type: "private"},
		actor:  tgUser{ID: 100, Language: "zh"},
		chatID: "100",
		userID: "100",
		rank:   2,
	}
	ans, err := w.ruleCommand(context.Background(), orm, s, "setrule", "7 template {{content}}", "", 1)
	if err != nil {
		t.Fatalf("template update failed: %v", err)
	}
	if !strings.Contains(ans.text, "已更新规则 #7") {
		t.Fatalf("expected template update to succeed on ECMAScript regex rule, got: %s", ans.text)
	}
}
