package collector

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

func TestQuoteResolutionHelpers(t *testing.T) {
	if got := runePrefix("你好世界abc", 3); got != "你好世" {
		t.Fatalf("runePrefix = %q, want %q", got, "你好世")
	}
	if got := runePrefix("abc", 10); got != "abc" {
		t.Fatalf("runePrefix short = %q, want %q", got, "abc")
	}
	if got := escapeLikePattern(`50%_test\`); got != `50\%\_test\\` {
		t.Fatalf("escapeLikePattern = %q", got)
	}
	if compareMessageID("99", "100") >= 0 {
		t.Fatalf("expected 99 < 100")
	}
	if !quoteTextMatches("前面很长的内容…", []string{"前面很长的内容后面还有更多"}) {
		t.Fatalf("expected ellipsis prefix match to succeed")
	}
	if quoteTextMatches("不同内容…", []string{"前面很长的内容"}) {
		t.Fatalf("expected mismatched ellipsis prefix to fail")
	}

	sB := "CADgen的肉身"
	idB := "200"
	sA := "o0李筱楼0o"
	idA := "100"
	uidA := "2732035312"
	current := &ParsedQuote{
		Text:   "@o0李筱楼0o 学到了",
		Nested: nil,
	}
	inherited := &ParsedQuote{
		Sender:        &sB,
		MessageID:     &idB,
		Text:          "@o0李筱楼0o 学到了",
		QuotedContent: "以前肯德基的豆浆",
		Nested: &ParsedQuote{
			Sender:        &sA,
			SenderUID:     &uidA,
			MessageID:     &idA,
			Text:          "以前肯德基的豆浆",
			QuotedContent: "以前肯德基的豆浆",
		},
	}
	merged := mergeSourceQuote(current, inherited, 1)
	if merged == nil || merged.Sender == nil || *merged.Sender != sB || merged.MessageID == nil || *merged.MessageID != idB {
		t.Fatalf("unexpected merged outer quote: %+v", merged)
	}
	if merged.QuotedContent != "以前肯德基的豆浆" {
		t.Fatalf("expected inherited quotedContent, got %q", merged.QuotedContent)
	}
	if merged.Nested == nil || merged.Nested.MessageID == nil || *merged.Nested.MessageID != idA {
		t.Fatalf("expected nested link to %s, got %+v", idA, merged.Nested)
	}
}

func TestQuoteResolutionNestedReplyTruncatedAndReverse(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	const accountID = "acc-quote-1"
	const groupID = "grp-quote-1"
	const ownerID = "owner-quote-1"

	pw := "hash"
	if err := store.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID: ownerID, Username: "quote-tester", PasswordHash: &pw, Role: "admin", Status: "active", CreatedAt: 100, UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := store.gdb(ctx).Create(&models.Account{
		AccountID: accountID, OwnerUserID: ownerID, ProfileDir: t.TempDir(), UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := store.gdb(ctx).Create(&models.Group{
		AccountID: accountID, GroupID: groupID, Name: "Test Quote Group", Tracked: 1, UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 1. Reply-to-reply + multi-level grafting: A <- B <- C (C has no sender, quotes B's reply text)
	textA := "以前肯德基的豆浆，加上一个100%的黑巧，味道好极了。"
	contentB := "「" + textA + quoteSeparator + "@o0李筱楼0o 学到了"
	contentC := "「@o0李筱楼0o 学到了" + quoteSeparator + "还有，我想了下，用牛奶泡黑巧。"

	ts := func(v int64) *int64 { return &v }
	str := func(s string) *string { return &s }

	for _, m := range []StoredMessage{
		{
			AccountID: accountID, GroupID: groupID, MessageID: "1001", MessageTime: ts(1000),
			SenderUID: "uid-a", SenderName: "o0李筱楼0o", Content: str(textA), MessageKind: "user_message",
			Source: "realtime", RawJSON: []byte(`{}`),
		},
		{
			AccountID: accountID, GroupID: groupID, MessageID: "1002", MessageTime: ts(1010),
			SenderUID: "uid-b", SenderName: "CADgen的肉身", Content: str(contentB), MessageKind: "user_message",
			Quote: ParseQuoteContent(contentB), Source: "realtime", RawJSON: []byte(`{}`),
		},
		{
			AccountID: accountID, GroupID: groupID, MessageID: "1003", MessageTime: ts(1020),
			SenderUID: "uid-a", SenderName: "o0李筱楼0o", Content: str(contentC), MessageKind: "user_message",
			Quote: ParseQuoteContent(contentC), Source: "realtime", RawJSON: []byte(`{}`),
		},
	} {
		if _, err := store.UpsertMessage(ctx, m, false, nil); err != nil {
			t.Fatalf("upsert %s: %v", m.MessageID, err)
		}
	}

	// 2. Truncated '…' quote against a long message (300 runes)
	longText := strings.Repeat("长文本测试内容", 45)
	truncQuoteContent := "「" + runePrefix(longText, 80) + "…" + quoteSeparator + "同意这个长文本"
	for _, m := range []StoredMessage{
		{
			AccountID: accountID, GroupID: groupID, MessageID: "2001", MessageTime: ts(2000),
			SenderUID: "uid-long", SenderName: "长文作者", Content: str(longText), MessageKind: "user_message",
			Source: "realtime", RawJSON: []byte(`{}`),
		},
		{
			AccountID: accountID, GroupID: groupID, MessageID: "2002", MessageTime: ts(2010),
			SenderUID: "uid-c", SenderName: "读者", Content: str(truncQuoteContent), MessageKind: "user_message",
			Quote: ParseQuoteContent(truncQuoteContent), Source: "realtime", RawJSON: []byte(`{}`),
		},
	} {
		if _, err := store.UpsertMessage(ctx, m, false, nil); err != nil {
			t.Fatalf("upsert %s: %v", m.MessageID, err)
		}
	}

	if err := store.EnqueueQuoteRepairs(ctx, accountID, groupID, []string{"1002", "1003", "2002"}); err != nil {
		t.Fatal(err)
	}
	repaired, deferred, err := store.RunQuoteRepairBatch(ctx, 20, 3000)
	if err != nil || deferred != 0 || repaired != 3 {
		t.Fatalf("RunQuoteRepairBatch = (%d, %d, %v), want (3, 0, nil)", repaired, deferred, err)
	}

	loadQuote := func(mid string) ParsedQuote {
		t.Helper()
		var row struct {
			Quote []byte `gorm:"column:quote"`
		}
		if err := store.gdb(ctx).Model(&models.Message{}).
			Where("account_id = ? AND group_id = ? AND message_id = ?", accountID, groupID, mid).
			Select("quote").Take(&row).Error; err != nil {
			t.Fatalf("load quote %s: %v", mid, err)
		}
		var q ParsedQuote
		if err := json.Unmarshal(row.Quote, &q); err != nil {
			t.Fatalf("unmarshal quote %s: %v (%s)", mid, err, string(row.Quote))
		}
		return q
	}

	qC := loadQuote("1003")
	if qC.MessageID == nil || *qC.MessageID != "1002" {
		t.Fatalf("C quote messageId = %v, want 1002", qC.MessageID)
	}
	if qC.Sender == nil || *qC.Sender != "CADgen的肉身" {
		t.Fatalf("C quote sender = %v, want CADgen的肉身", qC.Sender)
	}
	if qC.Nested == nil || qC.Nested.MessageID == nil || *qC.Nested.MessageID != "1001" {
		t.Fatalf("C nested quote messageId = %+v, want 1001", qC.Nested)
	}
	if qC.Nested.Sender == nil || *qC.Nested.Sender != "o0李筱楼0o" {
		t.Fatalf("C nested quote sender = %+v, want o0李筱楼0o", qC.Nested)
	}

	qTrunc := loadQuote("2002")
	if qTrunc.MessageID == nil || *qTrunc.MessageID != "2001" {
		t.Fatalf("truncated quote messageId = %v, want 2001", qTrunc.MessageID)
	}

	// 3. Reverse linking: insert citing message first, repair (unresolved), then insert source and repair source.
	revCite := "「晚到原消息正文" + quoteSeparator + "先入库的回复"
	if _, err := store.UpsertMessage(ctx, StoredMessage{
		AccountID: accountID, GroupID: groupID, MessageID: "3002", MessageTime: ts(3020),
		SenderUID: "uid-r2", SenderName: "回复者", Content: str(revCite), MessageKind: "user_message",
		Quote: ParseQuoteContent(revCite), Source: "realtime", RawJSON: []byte(`{}`),
	}, false, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.EnqueueQuoteRepairs(ctx, accountID, groupID, []string{"3002"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if qBefore := loadQuote("3002"); qBefore.MessageID != nil {
		t.Fatalf("expected unresolved before source arrives, got %+v", qBefore)
	}

	if _, err := store.UpsertMessage(ctx, StoredMessage{
		AccountID: accountID, GroupID: groupID, MessageID: "3001", MessageTime: ts(3000),
		SenderUID: "uid-r1", SenderName: "原作者", Content: str("晚到原消息正文"), MessageKind: "user_message",
		Source: "history", RawJSON: []byte(`{}`),
	}, false, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.EnqueueQuoteRepairs(ctx, accountID, groupID, []string{"3001"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	qAfter := loadQuote("3002")
	if qAfter.MessageID == nil || *qAfter.MessageID != "3001" {
		t.Fatalf("reverse-linked messageId = %v, want 3001", qAfter.MessageID)
	}
	if qAfter.Sender == nil || *qAfter.Sender != "原作者" {
		t.Fatalf("reverse-linked sender = %v, want 原作者", qAfter.Sender)
	}
}
