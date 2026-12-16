package collector

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"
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

	// P0-1: quoteNeedsResolution skips fully resolved nodes, checks nested, Sender==nil, and media placeholders.
	resolvedLeaf := &ParsedQuote{
		Sender:        &sA,
		MessageID:     &idA,
		QuotedContent: "hello",
		Text:          "reply",
		Nested:        &ParsedQuote{Text: "hello"},
	}
	if quoteNeedsResolution(resolvedLeaf) {
		t.Fatalf("expected fully resolved 1-level quote not to need resolution")
	}
	missingSender := &ParsedQuote{
		MessageID:     &idA,
		QuotedContent: "hello",
		Text:          "reply",
	}
	if !quoteNeedsResolution(missingSender) {
		t.Fatalf("expected linked quote with missing sender to need resolution")
	}
	outerLinkedInnerUnlinked := &ParsedQuote{
		Sender:        &sB,
		MessageID:     &idB,
		QuotedContent: "middle",
		Text:          "outer",
		Nested: &ParsedQuote{
			Sender:        &sA,
			QuotedContent: "origin",
			Text:          "middle",
		},
	}
	if !quoteNeedsResolution(outerLinkedInnerUnlinked) {
		t.Fatalf("expected outer-linked + inner-unlinked quote to need resolution")
	}
	outerLinkedInnerLinked := &ParsedQuote{
		Sender:        &sB,
		MessageID:     &idB,
		QuotedContent: "middle",
		Text:          "outer",
		Nested:        resolvedLeaf,
	}
	if quoteNeedsResolution(outerLinkedInnerLinked) {
		t.Fatalf("expected fully resolved nested quote not to need resolution")
	}
	mediaUnlinked := &ParsedQuote{QuotedContent: "图片", Text: "look"}
	if quoteNeedsResolution(mediaUnlinked) {
		t.Fatalf("expected unlinked media placeholder not to need resolution")
	}
	mediaStaleLink := &ParsedQuote{MessageID: &idA, QuotedContent: "图片", Text: "look"}
	if !quoteNeedsResolution(mediaStaleLink) {
		t.Fatalf("expected media placeholder with stale messageId to need resolution")
	}

	// P0-2: boundaryStrictlyPrecedes handles time, same-second numeric ID, and NULL timestamps.
	b100 := quoteBoundary{MessageID: "100", MessageTime: sql.NullInt64{Int64: 1000, Valid: true}}
	b101Same := quoteBoundary{MessageID: "101", MessageTime: sql.NullInt64{Int64: 1000, Valid: true}}
	b99Later := quoteBoundary{MessageID: "99", MessageTime: sql.NullInt64{Int64: 1001, Valid: true}}
	bNull := quoteBoundary{MessageID: "50"}
	if !boundaryStrictlyPrecedes(b100, b101Same) || boundaryStrictlyPrecedes(b101Same, b100) {
		t.Fatalf("expected same-second ID ordering 100 < 101")
	}
	if !boundaryStrictlyPrecedes(b100, b99Later) || boundaryStrictlyPrecedes(b99Later, b100) {
		t.Fatalf("expected time ordering 1000 < 1001")
	}
	if boundaryStrictlyPrecedes(b100, bNull) {
		t.Fatalf("expected conservative false when target has NULL time")
	}
	if !boundaryStrictlyPrecedes(bNull, b100) {
		t.Fatalf("expected NULL-time 50 < 100")
	}

	// P1-4: truncatedReversePrefixKeys emits 1..min(len,6) Unicode prefixes without duplicates.
	if got := truncatedReversePrefixKeys([]string{""}); len(got) != 0 {
		t.Fatalf("expected empty keys for empty text, got %v", got)
	}
	if got := truncatedReversePrefixKeys([]string{"a"}); !slices.Equal(got, []string{"a"}) {
		t.Fatalf("1-char keys = %v, want [a]", got)
	}
	if got := truncatedReversePrefixKeys([]string{"abc"}); !slices.Equal(got, []string{"a", "ab", "abc"}) {
		t.Fatalf("3-char keys = %v", got)
	}
	gotCJK := truncatedReversePrefixKeys([]string{"你好世界测试一下"})
	wantCJK := []string{"你", "你好", "你好世", "你好世界", "你好世界测", "你好世界测试"}
	if !slices.Equal(gotCJK, wantCJK) {
		t.Fatalf("CJK keys = %v, want %v", gotCJK, wantCJK)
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
		AccountID: accountID, OwnerUserID: ownerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: 100,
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

func setupQuoteTestGroup(t *testing.T, store *Store, ownerID, accountID, groupID string) ResolvedGroup {
	t.Helper()
	ctx := context.Background()
	pw := "hash"
	if err := store.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID: ownerID, Username: ownerID, PasswordHash: &pw, Role: "admin", Status: "active", CreatedAt: 100, UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := store.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.Account{
		AccountID: accountID, OwnerUserID: ownerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := store.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.Group{
		AccountID: accountID, GroupID: groupID, Name: "Quote Test Group", Tracked: 1, UpdatedAt: 100,
	}).Error; err != nil {
		t.Fatal(err)
	}
	return ResolvedGroup{AccountID: accountID, ID: groupID, Name: "Quote Test Group"}
}

func loadStoredQuote(t *testing.T, store *Store, accountID, groupID, mid string) ParsedQuote {
	t.Helper()
	var row struct {
		Quote []byte `gorm:"column:quote"`
	}
	if err := store.gdb(context.Background()).Model(&models.Message{}).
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

func countQuoteRepairJobs(t *testing.T, store *Store, accountID, groupID string) int64 {
	t.Helper()
	var n int64
	if err := store.gdb(context.Background()).Model(&models.QuoteRepairJob{}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Count(&n).Error; err != nil {
		t.Fatalf("count quote_repair_jobs: %v", err)
	}
	return n
}

func countUnlinkedQuoteRefs(t *testing.T, store *Store, accountID, groupID string) int64 {
	t.Helper()
	var n int64
	if err := store.gdb(context.Background()).Table("unlinked_quote_refs").
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Count(&n).Error; err != nil {
		t.Fatalf("count unlinked_quote_refs: %v", err)
	}
	return n
}

func rawGroupMsg(mid, gid string, ts int64, uid, name, content string) map[string]any {
	m := map[string]any{
		"id":         mid,
		"gid":        gid,
		"time":       ts,
		"type":       321,
		"media_type": 0,
		"content":    content,
		"from_uid":   uid,
	}
	if name != "" {
		m["from_user"] = map[string]any{"id": uid, "screen_name": name}
	}
	return m
}

func TestQuoteRepairP01EnqueueNestedAndSenderBackfill(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	grp := setupQuoteTestGroup(t, store, "owner-p01", "acc-p01", "grp-p01")

	// 1. Insert source + citing quote via PersistBatch and resolve.
	srcRaw := rawGroupMsg("4001", grp.ID, 4000, "101", "Alice", "原始消息P01")
	citeRaw := rawGroupMsg("4002", grp.ID, 4010, "102", "Bob", "「@Alice:原始消息P01"+quoteSeparator+"收到")
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{srcRaw, citeRaw}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	// Only citing msg (4002) should have been enqueued; 4001 is strictly newer than empty group & has Quote==nil.
	if got := countQuoteRepairJobs(t, store, grp.AccountID, grp.ID); got != 1 {
		t.Fatalf("expected 1 repair job (4002 only), got %d", got)
	}
	if _, deferred, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil || deferred != 0 {
		t.Fatalf("RunQuoteRepairBatch err=%v deferred=%d", err, deferred)
	}
	if q := loadStoredQuote(t, store, grp.AccountID, grp.ID, "4002"); q.MessageID == nil || *q.MessageID != "4001" {
		t.Fatalf("4002 messageId = %v, want 4001", q.MessageID)
	}
	if refs := countUnlinkedQuoteRefs(t, store, grp.AccountID, grp.ID); refs != 0 {
		t.Fatalf("expected 0 unlinked_quote_refs after link, got %d", refs)
	}

	// 2. P0-1: Repeat poll of unchanged resolved quote must enqueue 0 jobs.
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{srcRaw, citeRaw}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := countQuoteRepairJobs(t, store, grp.AccountID, grp.ID); got != 0 {
		t.Fatalf("expected 0 repair jobs on repeat unchanged poll, got %d", got)
	}

	// 3. Nested quote where outer is already linked (C -> B) while inner (B -> A) arrives later.
	contentB := "「晚到的根消息A" + quoteSeparator + "中间回复B"
	contentC := "「@Bob:中间回复B" + quoteSeparator + "外层回复C"
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("4102", grp.ID, 4110, "102", "Bob", contentB),
		rawGroupMsg("4103", grp.ID, 4120, "103", "Carol", contentC),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	qC := loadStoredQuote(t, store, grp.AccountID, grp.ID, "4103")
	if qC.MessageID == nil || *qC.MessageID != "4102" {
		t.Fatalf("expected C outer linked to 4102, got %+v", qC)
	}
	if qC.Nested == nil || qC.Nested.MessageID != nil {
		t.Fatalf("expected C inner unresolved before A arrives, got %+v", qC.Nested)
	}
	// Now A arrives via catchup (older than B & C).
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("4101", grp.ID, 4100, "101", "Alice", "晚到的根消息A"),
	}, nil, "catchup", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	qCAfter := loadStoredQuote(t, store, grp.AccountID, grp.ID, "4103")
	if qCAfter.Nested == nil || qCAfter.Nested.MessageID == nil || *qCAfter.Nested.MessageID != "4101" {
		t.Fatalf("expected C inner reverse-linked to 4101, got %+v", qCAfter.Nested)
	}

	// 4. Linked quote with Sender == nil gets sender backfilled when source sender_name is updated.
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("4201", grp.ID, 4200, "104", "", "无昵称原消息"),
		rawGroupMsg("4202", grp.ID, 4210, "102", "Bob", "「无昵称原消息"+quoteSeparator+"回复无昵称"),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	qNoSender := loadStoredQuote(t, store, grp.AccountID, grp.ID, "4202")
	if qNoSender.MessageID == nil || *qNoSender.MessageID != "4201" || qNoSender.Sender != nil {
		t.Fatalf("expected 4202 linked to 4201 with nil sender, got %+v", qNoSender)
	}
	// Update 4201 with sender_name -> wr.Changed=true, wr.Inserted=false -> must enqueue & backfill sender!
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("4201", grp.ID, 4200, "104", "Dave", "无昵称原消息"),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	qWithSender := loadStoredQuote(t, store, grp.AccountID, grp.ID, "4202")
	if qWithSender.Sender == nil || *qWithSender.Sender != "Dave" {
		t.Fatalf("expected 4202 sender backfilled to Dave, got %+v", qWithSender)
	}
	if refs := countUnlinkedQuoteRefs(t, store, grp.AccountID, grp.ID); refs != 0 {
		t.Fatalf("expected 0 unlinked_quote_refs at end of P0-1 test, got %d", refs)
	}
}

func TestQuoteRepairP02RealtimeSkipAndOutOfOrderReverse(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	grp := setupQuoteTestGroup(t, store, "owner-p02", "acc-p02", "grp-p02")

	// Seed an initial message.
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("5001", grp.ID, 5000, "201", "Alice", "第一条消息"),
	}, nil, "realtime", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := countQuoteRepairJobs(t, store, grp.AccountID, grp.ID); got != 0 {
		t.Fatalf("expected 0 jobs for initial plain realtime message, got %d", got)
	}

	// Strictly newer plain realtime message must NOT enqueue a repair job.
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("5002", grp.ID, 5010, "201", "Alice", "第二条普通消息"),
	}, nil, "realtime", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := countQuoteRepairJobs(t, store, grp.AccountID, grp.ID); got != 0 {
		t.Fatalf("expected 0 jobs for strictly newer plain realtime message, got %d", got)
	}

	// Out-of-order realtime arrival: reply 5020 arrives BEFORE source 5015.
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("5020", grp.ID, 5020, "202", "Bob", "「@Alice:乱序到达的实时消息"+quoteSeparator+"秒回"),
	}, nil, "realtime", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if q := loadStoredQuote(t, store, grp.AccountID, grp.ID, "5020"); q.MessageID != nil {
		t.Fatalf("expected 5020 unlinked before 5015 arrives, got %+v", q)
	}
	if refs := countUnlinkedQuoteRefs(t, store, grp.AccountID, grp.ID); refs != 1 {
		t.Fatalf("expected 1 unlinked_quote_refs row for 5020, got %d", refs)
	}

	// Source 5015 arrives with source="realtime" (older than pre-batch newest 5020) -> MUST enqueue & reverse-link!
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("5015", grp.ID, 5015, "201", "Alice", "乱序到达的实时消息"),
	}, nil, "realtime", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := countQuoteRepairJobs(t, store, grp.AccountID, grp.ID); got != 1 {
		t.Fatalf("expected 1 job for out-of-order realtime source 5015, got %d", got)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if q := loadStoredQuote(t, store, grp.AccountID, grp.ID, "5020"); q.MessageID == nil || *q.MessageID != "5015" {
		t.Fatalf("expected 5020 reverse-linked to 5015, got %+v", q)
	}
	if refs := countUnlinkedQuoteRefs(t, store, grp.AccountID, grp.ID); refs != 0 {
		t.Fatalf("expected 0 unlinked_quote_refs after out-of-order link, got %d", refs)
	}
}

func TestQuoteRepairP13CacheTieBreakAndLegacyFallback(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	grp := setupQuoteTestGroup(t, store, "owner-p13", "acc-p13", "grp-p13")

	// 1. Tie-breaking between older plain message (content="好的", Alice) and newer reply (quote.text="好的", Bob).
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("6001", grp.ID, 6000, "301", "Alice", "好的"),
		rawGroupMsg("6002", grp.ID, 6010, "302", "Bob", "「@Alice:随便"+quoteSeparator+"好的"),
		rawGroupMsg("6003", grp.ID, 6020, "303", "Carol", "「@Bob:好的"+quoteSeparator+"同意Bob"),
		rawGroupMsg("6004", grp.ID, 6030, "304", "Dave", "「好的"+quoteSeparator+"无发送者歧义"),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if qBob := loadStoredQuote(t, store, grp.AccountID, grp.ID, "6003"); qBob.MessageID == nil || *qBob.MessageID != "6002" {
		t.Fatalf("expected 6003 to link to Bob's newer reply 6002, got %+v", qBob)
	}
	if qAmbig := loadStoredQuote(t, store, grp.AccountID, grp.ID, "6004"); qAmbig.MessageID != nil {
		t.Fatalf("expected ambiguous senderless quote 6004 to stay unlinked, got %+v", qAmbig)
	}

	// 2. Legacy fallback: old message with quote=NULL and content="「@x:old」\n---\n遗留回复正文".
	legacyContent := "「@Old:旧内容" + quoteSeparator + "遗留回复正文"
	tLegacy := int64(6100)
	if _, err := store.UpsertMessage(ctx, StoredMessage{
		AccountID: grp.AccountID, GroupID: grp.ID, MessageID: "6101", MessageTime: &tLegacy,
		SenderUID: "305", SenderName: "Eve", Content: &legacyContent, MessageKind: "user_message",
		Quote: nil, Source: "history", RawJSON: []byte(`{}`),
	}, false, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("6102", grp.ID, 6110, "306", "Frank", "「@Eve:遗留回复正文"+quoteSeparator+"引用遗留"),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	// Bypass recent window by calling findQuoteSourceByContent with nil cache directly to exercise DB expr[2].
	found, err := findQuoteSourceByContent(ctx, store, grp.AccountID, grp.ID, "遗留回复正文", "Eve", quoteBoundary{
		MessageID: "6102", MessageTime: sql.NullInt64{Int64: 6110, Valid: true},
	}, nil)
	if err != nil || found == nil || found.MessageID != "6101" {
		t.Fatalf("expected legacy split_part fallback to find 6101, got (%+v, %v)", found, err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if qLegacy := loadStoredQuote(t, store, grp.AccountID, grp.ID, "6102"); qLegacy.MessageID == nil || *qLegacy.MessageID != "6101" {
		t.Fatalf("expected 6102 linked to legacy 6101, got %+v", qLegacy)
	}

	// 3. Regression: when expr[0] returns a single mismatched-sender message (Bob), expr[2] legacy fallback must still run for Alice.
	legacyAlice := "「@Old:前文" + quoteSeparator + "旧短语"
	tLegacyAlice := int64(6200)
	if _, err := store.UpsertMessage(ctx, StoredMessage{
		AccountID: grp.AccountID, GroupID: grp.ID, MessageID: "6201", MessageTime: &tLegacyAlice,
		SenderUID: "307", SenderName: "Alice", Content: &legacyAlice, MessageKind: "user_message",
		Quote: nil, Source: "history", RawJSON: []byte(`{}`),
	}, false, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("6202", grp.ID, 6210, "302", "Bob", "旧短语"),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	foundAlice, err := findQuoteSourceByContent(ctx, store, grp.AccountID, grp.ID, "旧短语", "Alice", quoteBoundary{
		MessageID: "6203", MessageTime: sql.NullInt64{Int64: 6220, Valid: true},
	}, nil)
	if err != nil || foundAlice == nil || foundAlice.MessageID != "6201" {
		t.Fatalf("expected legacy fallback to prefer Alice's 6201 over Bob's 6202, got (%+v, %v)", foundAlice, err)
	}
}

func TestQuoteRepairP14TruncatedShortLongAndDeepNested(t *testing.T) {
	db, _ := openCollectorTestDB(t)
	ctx := context.Background()
	store := NewStore(db)
	grp := setupQuoteTestGroup(t, store, "owner-p14", "acc-p14", "grp-p14")

	longText := strings.Repeat("深度截断测试长文本", 35)
	// Insert citing messages FIRST (sources arrive later via reverse lookup).
	// Includes 1-char truncated ("a…"), 3-char CJK truncated ("前面很…"), 80-char truncated, and depth-3 nested!
	depth3Content := "「@L2:「@L1:「@L0:「@Root:深层根消息D3" + quoteSeparator + "层0」\n- - - - - - - - - - - - - - -\n层1」\n- - - - - - - - - - - - - - -\n层2" + quoteSeparator + "层3"
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("7101", grp.ID, 7100, "402", "Bob", "「@Alice:a…"+quoteSeparator+"单字截断回复"),
		rawGroupMsg("7102", grp.ID, 7110, "402", "Bob", "「@Alice:前面很…"+quoteSeparator+"三字中文截断回复"),
		rawGroupMsg("7103", grp.ID, 7120, "402", "Bob", "「@Alice:"+runePrefix(longText, 80)+"…"+quoteSeparator+"长文截断回复"),
		rawGroupMsg("7104", grp.ID, 7130, "403", "Carol", depth3Content),
	}, nil, "latest-poll", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}
	if refs := countUnlinkedQuoteRefs(t, store, grp.AccountID, grp.ID); refs < 4 {
		t.Fatalf("expected >=4 unlinked_quote_refs before sources arrive, got %d", refs)
	}

	// Now insert all sources via backfill (older than citing messages).
	if _, err := PersistMessagesAtomically(ctx, store, grp, []map[string]any{
		rawGroupMsg("7001", grp.ID, 7000, "401", "Alice", "abc"),
		rawGroupMsg("7002", grp.ID, 7010, "401", "Alice", "前面很长的内容测试"),
		rawGroupMsg("7003", grp.ID, 7020, "401", "Alice", longText),
		rawGroupMsg("7004", grp.ID, 7030, "404", "Root", "深层根消息D3"),
	}, nil, "backfill", nil, IngestOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.RunQuoteRepairBatch(ctx, 20, 3000); err != nil {
		t.Fatal(err)
	}

	if q1 := loadStoredQuote(t, store, grp.AccountID, grp.ID, "7101"); q1.MessageID == nil || *q1.MessageID != "7001" {
		t.Fatalf("1-char truncated reverse link failed: got %+v, want 7001", q1)
	}
	if q2 := loadStoredQuote(t, store, grp.AccountID, grp.ID, "7102"); q2.MessageID == nil || *q2.MessageID != "7002" {
		t.Fatalf("3-char CJK truncated reverse link failed: got %+v, want 7002", q2)
	}
	if q3 := loadStoredQuote(t, store, grp.AccountID, grp.ID, "7103"); q3.MessageID == nil || *q3.MessageID != "7003" {
		t.Fatalf("80-char truncated reverse link failed: got %+v, want 7003", q3)
	}
	qD3 := loadStoredQuote(t, store, grp.AccountID, grp.ID, "7104")
	if qD3.Nested == nil || qD3.Nested.Nested == nil || qD3.Nested.Nested.Nested == nil ||
		qD3.Nested.Nested.Nested.MessageID == nil || *qD3.Nested.Nested.Nested.MessageID != "7004" {
		t.Fatalf("depth-3 nested reverse link failed: got %+v", qD3)
	}
}

func TestQuoteQueryShapesAndBatchCache(t *testing.T) {
	ctx := context.Background()
	store, queries := newRecordedStore(t)

	// 1. Verify P1-4 / P2-5 reverse lookup SQL shape against unlinked_quote_refs (no LIKE, no depth JSONB, bounded LIMIT).
	texts := []string{"你好世界测试一下"}
	textSet := map[string]struct{}{"你好世界测试一下": {}}
	if _, err := findReverseQuoteCandidates(ctx, store, "acc-1", "grp-1", []string{"900"}, texts, textSet, 1000, true); err != nil {
		t.Fatalf("findReverseQuoteCandidates: %v", err)
	}
	if len(*queries) != 2 {
		t.Fatalf("expected exactly 2 reverse lookup queries (exact + truncated), got %d", len(*queries))
	}
	exactQ, truncQ := (*queries)[0], (*queries)[1]
	for name, rec := range map[string]recordedQuery{"exact": exactQ, "truncated": truncQ} {
		q := rec.SQL
		if !strings.Contains(q, "unlinked_quote_refs AS r") || !strings.Contains(q, "JOIN messages AS m") {
			t.Fatalf("%s query missing unlinked_quote_refs join: %s", name, q)
		}
		if !strings.Contains(q, "r.quoted_prefix IN") || !strings.Contains(q, "LIMIT ") {
			t.Fatalf("%s query missing IN or LIMIT: %s", name, q)
		}
		if !strings.Contains(q, "r.message_time >= ") || !strings.Contains(q, "r.message_id NOT IN") {
			t.Fatalf("%s query missing time bound or target exclusion: %s", name, q)
		}
		if strings.Contains(q, "LIKE") || strings.Contains(q, "->'nested'") {
			t.Fatalf("%s query must not use LIKE or nested JSONB scans: %s", name, q)
		}
		if len(rec.Args) < 2 || rec.Args[len(rec.Args)-1].Value != int64(quoteReverseLookupLimit) || rec.Args[len(rec.Args)-2].Value != int64(1000) {
			t.Fatalf("%s query expected trailing args [1000, %d], got %+v", name, quoteReverseLookupLimit, rec.Args)
		}
	}
	if !strings.Contains(exactQ.SQL, "NOT r.is_truncated") {
		t.Fatalf("exact query missing NOT r.is_truncated: %s", exactQ.SQL)
	}
	if !strings.Contains(truncQ.SQL, "r.is_truncated") || strings.Contains(truncQ.SQL, "NOT r.is_truncated") {
		t.Fatalf("truncated query missing r.is_truncated: %s", truncQ.SQL)
	}

	// 2. Verify P0-2 newestVisibleQuoteBoundary SQL uses idx_messages_visible_order + LIMIT 1.
	*queries = nil
	if _, err := store.newestVisibleQuoteBoundary(ctx, "acc-1", "grp-1", []string{"900"}); err != nil {
		t.Fatalf("newestVisibleQuoteBoundary: %v", err)
	}
	if len(*queries) != 1 || !strings.Contains((*queries)[0].SQL, "COALESCE(message_time, 0) DESC") || !strings.Contains((*queries)[0].SQL, "LIMIT ") {
		t.Fatalf("unexpected newestVisibleQuoteBoundary query: %+v", *queries)
	}

	// 3. Verify P1-3 quoteBatchCache recent-window zero-SQL hit, tie-break, ambiguity, truncated match, and resolvedTree attachment.
	cache := newQuoteBatchCache()
	srcBob := quoteSource{
		MessageID: "200", MessageTime: sql.NullInt64{Int64: 2000, Valid: true},
		SenderName: "Bob", Content: "「@Alice:x" + quoteSeparator + "好的", VisibleText: "好的",
	}
	srcAlice := quoteSource{
		MessageID: "100", MessageTime: sql.NullInt64{Int64: 1000, Valid: true},
		SenderName: "Alice", Content: "好的", VisibleText: "",
	}
	srcLong := quoteSource{
		MessageID: "150", MessageTime: sql.NullInt64{Int64: 1500, Valid: true},
		SenderName: "Carol", Content: "前面很长的内容后面还有更多",
	}
	cache.windowSources = []quoteSource{srcBob, srcLong, srcAlice}
	cache.windowByText["好的"] = []quoteSource{srcBob, srcAlice}
	cache.windowMaxTime = 2500
	cache.windowLoaded = true
	cache.windowComplete = false

	idA := "100"
	sA := "Alice"
	resolvedBobQuote := &ParsedQuote{Sender: &sA, MessageID: &idA, QuotedContent: "x", Text: "好的"}
	cache.setResolvedTree("200", resolvedBobQuote)

	boundary := quoteBoundary{MessageID: "300", MessageTime: sql.NullInt64{Int64: 2100, Valid: true}}
	*queries = nil
	hit, err := findQuoteSourceByContent(ctx, store, "acc-1", "grp-1", "好的", "Bob", boundary, cache)
	if err != nil || hit == nil || hit.MessageID != "200" {
		t.Fatalf("expected 0-SQL cache hit for Bob (200), got (%+v, %v)", hit, err)
	}
	if hit.Quote == nil || hit.Quote.MessageID == nil || *hit.Quote.MessageID != "100" {
		t.Fatalf("expected resolvedTree attached to cached hit, got %+v", hit.Quote)
	}
	if len(*queries) != 0 {
		t.Fatalf("expected 0 SQL queries on contiguous window hit, got %d", len(*queries))
	}

	// Ambiguous senderless quote with 2 in-window matches returns (nil, nil) with 0 SQL.
	ambig, err := findQuoteSourceByContent(ctx, store, "acc-1", "grp-1", "好的", "", boundary, cache)
	if err != nil || ambig != nil || len(*queries) != 0 {
		t.Fatalf("expected 0-SQL nil for ambiguous in-window matches, got (%+v, %v, queries=%d)", ambig, err, len(*queries))
	}

	// Truncated quote with sender hits in-window with 0 SQL.
	truncHit, err := findQuoteSourceByContent(ctx, store, "acc-1", "grp-1", "前面很长的内容…", "Carol", boundary, cache)
	if err != nil || truncHit == nil || truncHit.MessageID != "150" || len(*queries) != 0 {
		t.Fatalf("expected 0-SQL truncated cache hit (150), got (%+v, %v, queries=%d)", truncHit, err, len(*queries))
	}

	// 4. Verify DB fallback runs expr[2] (split_part) ONLY with quote IS NULL guard when expr[0]+expr[1] return nothing.
	*queries = nil
	if _, err := findQuoteSourceByContent(ctx, store, "acc-1", "grp-1", "不存在的正文", "Nobody", boundary, nil); err != nil {
		t.Fatalf("findQuoteSourceByContent DB fallback: %v", err)
	}
	if len(*queries) != 3 {
		t.Fatalf("expected 3 DB fallback queries when all miss, got %d", len(*queries))
	}
	if !strings.Contains((*queries)[2].SQL, "split_part") || !strings.Contains((*queries)[2].SQL, "quote IS NULL OR quote = 'null'::jsonb") {
		t.Fatalf("expected expr[2] legacy split_part to guard quote IS NULL, got: %s", (*queries)[2].SQL)
	}

	// 5. Regression: when expr[0] returns a single mismatched-sender row (Bob) for quotedSender="Alice",
	// findQuoteSourceByContent must NOT short-circuit to Bob and must run expr[2] to prefer Alice's legacy row.
	var fallbackQueries []string
	fbConn := &quoteFallbackMockConn{
		queries: &fallbackQueries,
		legacyRow: []driver.Value{
			"101", int64(1000), "Alice", "u-alice", "「@x:old" + quoteSeparator + "好的", nil,
		},
		bobRow: []driver.Value{
			"102", int64(1500), "Bob", "u-bob", "好的", nil,
		},
	}
	fbDB := sql.OpenDB(&quoteFallbackMockConnector{conn: fbConn})
	t.Cleanup(func() { _ = fbDB.Close() })
	fbORM, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 fbDB,
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open fallback mock gorm: %v", err)
	}
	fbStore := &Store{orm: fbORM}
	gotAlice, err := findQuoteSourceByContent(ctx, fbStore, "acc-1", "grp-1", "好的", "Alice", boundary, nil)
	if err != nil {
		t.Fatalf("findQuoteSourceByContent mismatch fallback: %v", err)
	}
	if gotAlice == nil || gotAlice.MessageID != "101" || gotAlice.SenderName != "Alice" {
		t.Fatalf("expected legacy Alice row 101 over Bob 102, got %+v", gotAlice)
	}
	if len(fallbackQueries) != 3 || !strings.Contains(fallbackQueries[2], "split_part") {
		t.Fatalf("expected expr[2] split_part fallback to execute (3 queries), got %d: %v", len(fallbackQueries), fallbackQueries)
	}
}

type quoteFallbackMockConnector struct {
	conn *quoteFallbackMockConn
}

func (c *quoteFallbackMockConnector) Connect(context.Context) (driver.Conn, error) { return c.conn, nil }
func (c *quoteFallbackMockConnector) Driver() driver.Driver                        { return nil }

type quoteFallbackMockConn struct {
	queries   *[]string
	bobRow    []driver.Value
	legacyRow []driver.Value
}

func (c *quoteFallbackMockConn) Prepare(string) (driver.Stmt, error) { return nil, nil }
func (c *quoteFallbackMockConn) Close() error                        { return nil }
func (c *quoteFallbackMockConn) Begin() (driver.Tx, error)           { return mockTx{}, nil }
func (c *quoteFallbackMockConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	*c.queries = append(*c.queries, query)
	cols := []string{"message_id", "message_time", "sender_name", "sender_uid", "content", "quote"}
	switch {
	case strings.Contains(query, "split_part"):
		return &mockRows{cols: cols, data: [][]driver.Value{c.legacyRow}}, nil
	case strings.Contains(query, "quote->>'text'"):
		return &mockRows{cols: cols}, nil
	default:
		return &mockRows{cols: cols, data: [][]driver.Value{c.bobRow}}, nil
	}
}
