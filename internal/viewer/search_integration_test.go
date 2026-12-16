package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

func openViewerSearchTestDB(t *testing.T) (*sql.DB, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PostgreSQL search integration test")
	}
	adminDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	schema := "vw_search_" + strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			return r
		}
		return '_'
	}, strings.ToLower(t.Name()))
	if len(schema) > 48 {
		schema = schema[:48]
	}
	ctx := context.Background()
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
	if _, err := adminDB.ExecContext(ctx, `CREATE SCHEMA "`+schema+`"`); err != nil {
		adminDB.Close()
		t.Fatalf("create schema: %v", err)
	}
	adminDB.Close()

	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	db, err := sql.Open("postgres", dsn+sep+"search_path="+schema+",public")
	if err != nil {
		t.Fatalf("open schema db: %v", err)
	}
	if err := migrations.Apply(ctx, db); err != nil {
		db.Close()
		t.Fatalf("apply migrations: %v", err)
	}
	orm, err := workerconfig.OpenGorm(db)
	if err != nil {
		db.Close()
		t.Fatalf("open gorm: %v", err)
	}
	t.Cleanup(func() {
		db.Close()
		a2, err := sql.Open("postgres", dsn)
		if err == nil {
			_, _ = a2.ExecContext(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
			a2.Close()
		}
	})
	return db, orm
}

func TestSearchFromAndBooleanExpressions(t *testing.T) {
	db, orm := openViewerSearchTestDB(t)
	ctx := context.Background()
	t.Chdir(t.TempDir())

	allGroups := strings.Join([]string{
		"identity", "account-management", "read-state", "history-control", "chat-write",
		"notification-rules", "notification-targets", "notification-admin", "message-management",
		"exports", "semantic-search", "ai", "read-post", "realtime", "media", "health",
		"docs", "static", "directory", "history", "messages", "unread",
	}, ",")
	embSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		emb := make([]float64, 1536)
		emb[0] = 1.0
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{{"index": 0, "embedding": emb}},
		})
	}))
	defer embSrv.Close()

	cfg := workerconfig.Application{
		Config:                workerconfig.Config{Timezone: "Asia/Shanghai"},
		ViewerSemanticEnabled: true,
		SemanticSearch: workerconfig.SemanticSearchConfig{
			Enabled:          true,
			BaseURL:          embSrv.URL,
			APIKey:           "test-key",
			Model:            "text-embedding-3-small",
			Dimensions:       1536,
			CandidateLimit:   100,
			RequestTimeoutMS: 5000,
			LexicalWeight:    0.4,
			SemanticWeight:   0.6,
		},
		LLM: workerconfig.LLMConfig{RequestTimeoutMS: 5000, MaxResponseBytes: 1 << 20},
	}
	srv, err := New(db, cfg, allGroups, "", "", "")
	if err != nil {
		t.Fatalf("viewer.New failed: %v", err)
	}
	defer srv.Close()

	const ownerID = "search-owner-1"
	const otherOwnerID = "search-owner-other"
	const acc1 = "901001"
	const acc2 = "901002"
	const grp1 = "801001"
	const grp2 = "801002"
	const token = "search-integration-token"
	now := time.Now().Unix()
	pwHash := "hash"

	if err := orm.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID: ownerID, Username: "search-user", PasswordHash: &pwHash, Role: "admin", Status: "active", CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := orm.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.AppUser{
		ID: otherOwnerID, Username: "other-user", PasswordHash: &pwHash, Role: "user", Status: "active", CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := orm.WithContext(ctx).Omit("id").Create(&models.UserSession{
		UserID: ownerID, TokenHash: digest(token), ExpiresAt: now + 3600, LastSeenAt: now, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, acc := range []models.Account{
		{AccountID: acc1, OwnerUserID: ownerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: now},
		{AccountID: acc2, OwnerUserID: ownerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: now},
		{AccountID: "909999", OwnerUserID: otherOwnerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Create(&acc).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, grp := range []models.Group{
		{AccountID: acc1, GroupID: grp1, Name: "Alpha Group", Tracked: 1, UpdatedAt: now},
		{AccountID: acc2, GroupID: grp2, Name: "Beta Group", Tracked: 1, UpdatedAt: now},
		{AccountID: "909999", GroupID: "809999", Name: "Foreign Group", Tracked: 1, UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Create(&grp).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, usr := range []models.User{
		{AccountID: acc1, UID: "u-alice", ScreenName: "爱丽丝分析", RawJSON: []byte("{}"), UpdatedAt: now},
		{AccountID: acc1, UID: "u-bob", ScreenName: "阿波", RawJSON: []byte("{}"), UpdatedAt: now},
		{AccountID: acc2, UID: "u-carol", ScreenName: "卡罗尔", RawJSON: []byte("{}"), UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Create(&usr).Error; err != nil {
			t.Fatal(err)
		}
	}

	strPtr := func(s string) *string { return &s }
	intPtr := func(v int) *int { return &v }
	i64Ptr := func(v int64) *int64 { return &v }

	seedMsgs := []models.Message{
		// m1: Alice (u-alice, empty sender_name -> relies on users.screen_name = "爱丽丝分析"), mentions 比特币 & 行情, image
		{AccountID: acc1, GroupID: grp1, MessageID: "1001", MessageTime: i64Ptr(1700000100), SenderUID: strPtr("u-alice"), SenderName: nil, Content: strPtr("比特币最新行情突破"), MediaType: intPtr(1), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m2: 张三丰 (sender_name="张三丰", 3+ chars), mentions 比特币 & 风险, text only
		{AccountID: acc1, GroupID: grp1, MessageID: "1002", MessageTime: i64Ptr(1700000200), SenderUID: strPtr("u-zhang"), SenderName: strPtr("张三丰"), Content: strPtr("比特币注意短期风险"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m3: Bob (u-bob, users.screen_name="阿波", 2 chars, sender_name="B君"), mentions 以太坊升级
		{AccountID: acc1, GroupID: grp1, MessageID: "1003", MessageTime: i64Ptr(1700000300), SenderUID: strPtr("u-bob"), SenderName: strPtr("B君"), Content: strPtr("关注以太坊升级进展"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m4: 张三丰 with NULL content (important for NOT keyword parity!)
		{AccountID: acc1, GroupID: grp1, MessageID: "1004", MessageTime: i64Ptr(1700000400), SenderUID: strPtr("u-zhang"), SenderName: strPtr("张三丰"), Content: nil, MediaType: intPtr(1), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m5: System message mentioning 比特币 -> excluded by NOT msgtype:system
		{AccountID: acc1, GroupID: grp1, MessageID: "1005", MessageTime: i64Ptr(1700000500), SenderUID: strPtr("u-sys"), SenderName: strPtr("系统"), Content: strPtr("系统通知比特币"), IsSystem: 1, MediaType: intPtr(0), MessageKind: "system_notice", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m6: Deleted message -> must NEVER appear
		{AccountID: acc1, GroupID: grp1, MessageID: "1006", MessageTime: i64Ptr(1700000600), SenderUID: strPtr("u-zhang"), SenderName: strPtr("张三丰"), Content: strPtr("比特币已删除消息"), IsDeleted: 1, MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m7: Second account/group owned by same owner (for owner-wide search / timeline)
		{AccountID: acc2, GroupID: grp2, MessageID: "2001", MessageTime: i64Ptr(1700000700), SenderUID: strPtr("u-carol"), SenderName: strPtr("卡罗尔"), Content: strPtr("以太坊升级与比特币对比"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		// m8: Foreign owner's message -> must NEVER appear
		{AccountID: "909999", GroupID: "809999", MessageID: "9001", MessageTime: i64Ptr(1700000800), SenderUID: strPtr("u-zhang"), SenderName: strPtr("张三丰"), Content: strPtr("比特币外部账号"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
	}
	for _, msg := range seedMsgs {
		if err := orm.WithContext(ctx).Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}
	unitVec := func(hotIdx int) string {
		var b strings.Builder
		b.WriteByte('[')
		for i := 0; i < 1536; i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			if i == hotIdx {
				b.WriteString("1")
			} else {
				b.WriteString("0")
			}
		}
		b.WriteByte(']')
		return b.String()
	}
	for _, em := range []struct {
		acc, grp, mid string
		hot           int
	}{
		{acc1, grp1, "1001", 0}, // closely aligned to query vector [1,0,...]
		{acc1, grp1, "1002", 1},
		{acc1, grp1, "1003", 0},
	} {
		if err := orm.WithContext(ctx).Model(&models.MessageEmbedding{}).Create(map[string]any{
			"account_id":      em.acc,
			"group_id":        em.grp,
			"message_id":      em.mid,
			"model":           "text-embedding-3-small",
			"source_revision": int64(0),
			"embedding":       gorm.Expr("?::vector", unitVec(em.hot)),
			"status":          "ready",
			"embedded_at":     now,
			"updated_at":      now,
		}).Error; err != nil {
			t.Fatalf("seed embedding %s: %v", em.mid, err)
		}
	}

	query := func(params url.Values) (int, map[string]any) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/ui/messages?"+params.Encode(), nil)
		req.AddCookie(&http.Cookie{Name: "wg_session", Value: token})
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, req)
		var payload map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode response (%d): %v body=%s", w.Code, err, w.Body.String())
		}
		return w.Code, payload
	}
	msgIDs := func(payload map[string]any) []string {
		rawList, _ := payload["messages"].([]any)
		ids := make([]string, 0, len(rawList))
		for _, item := range rawList {
			m, _ := item.(map[string]any)
			ids = append(ids, m["messageId"].(string))
		}
		return ids
	}

	cases := []struct {
		name   string
		params url.Values
		want   []string
	}{
		{"from 3-char sender_name", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:张三丰"}}, []string{"1004", "1002"}},
		{"from 3-char screen_name via users join/subarray", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:爱丽丝"}}, []string{"1001"}},
		{"from 2-char screen_name (bigram/strpos)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:阿波"}}, []string{"1003"}},
		{"from 2-char sender_name (short)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:B君"}}, []string{"1003"}},
		{"from 1-char sender", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:丰"}}, []string{"1004", "1002"}},
		{"from 1-char pre-resolved user", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:析"}}, []string{"1001"}},
		{"from uid", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:u-alice"}}, []string{"1001"}},
		{"from owner-wide without accountId", url.Values{"q": {"from:爱丽丝"}}, []string{"1001"}},
		{"from owner-wide multi-account", url.Values{"q": {"from:卡罗尔"}}, []string{"2001"}},
		{"AND 3-char + 2-char", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币 AND 行情"}}, []string{"1001"}},
		{"OR", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"行情 OR 以太坊升级"}}, []string{"1003", "1001"}},
		{"from AND keyword", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:张三丰 AND 风险"}}, []string{"1002"}},
		{"from AND NOT keyword (includes NULL content m4!)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:张三丰 AND NOT 风险"}}, []string{"1004"}},
		{"AND NOT 1-char pre-resolved user", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币 AND NOT 析"}}, []string{"1005", "1002"}},
		{"NOT keyword alone includes NULL content", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"NOT 比特币"}}, []string{"1004", "1003"}},
		{"complex (from OR kw) AND NOT msgtype:system", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"(from:爱丽丝分析 OR 比特币) AND NOT msgtype:system"}}, []string{"1002", "1001"}},
		{"msgtype:image AND keyword", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"msgtype:image AND 比特币"}}, []string{"1001"}},
		{"account-wide no groupId", url.Values{"accountId": {acc1}, "limit": {"10"}}, []string{"1005", "1004", "1003", "1002", "1001"}},
		{"owner-wide no accountId/groupId", url.Values{"limit": {"10"}}, []string{"2001", "1005", "1004", "1003", "1002", "1001"}},
		{"sort relevance lexical", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币"}, "sort": {"relevance"}, "searchMode": {"lexical"}}, []string{"1002", "1001", "1005"}},
		{"from:3char + text in semantic mode", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:张三丰 风险"}, "sort": {"relevance"}, "searchMode": {"semantic"}}, []string{"1002"}},
		{"from:2char + text in semantic mode", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:阿波 升级"}, "sort": {"relevance"}, "searchMode": {"semantic"}}, []string{"1003"}},
		{"from:uid + text in hybrid mode", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:u-alice 行情"}, "sort": {"relevance"}, "searchMode": {"hybrid"}}, []string{"1001"}},
		{"explicit AND in hybrid mode", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币 AND 行情"}, "sort": {"relevance"}, "searchMode": {"hybrid"}}, []string{"1001"}},
	}
	_ = strconv.Itoa

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, payload := query(tc.params)
			if code != 200 {
				t.Fatalf("status=%d payload=%v", code, payload)
			}
			got := msgIDs(payload)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("q=%v got %v, want %v", tc.params, got, tc.want)
			}
		})
	}

	// Verify semantic/hybrid handle complex expressions (AND/OR/NOT) and non-semantic filters via lexical fallback cleanly.
	for _, tc := range []struct {
		name           string
		params         url.Values
		wantCode       int
		wantFallback   string
		wantIDsContain string
	}{
		{"semantic NOT fallback (complex_expression)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币 AND NOT 风险"}, "sort": {"relevance"}, "searchMode": {"semantic"}}, 200, "complex_expression", "1001"},
		{"semantic OR fallback (complex_expression)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"行情 OR 以太坊升级"}, "sort": {"relevance"}, "searchMode": {"semantic"}}, 200, "complex_expression", "1003"},
		{"semantic from:xxx alone fallback (no_semantic_terms)", url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"from:张三丰"}, "sort": {"relevance"}, "searchMode": {"semantic"}}, 200, "no_semantic_terms", "1002"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, payload := query(tc.params)
			if code != tc.wantCode {
				t.Fatalf("status=%d want=%d payload=%v", code, tc.wantCode, payload)
			}
			if tc.wantCode != 200 {
				return
			}
			ids := msgIDs(payload)
			if !slices.Contains(ids, tc.wantIDsContain) {
				t.Fatalf("expected %s in %v", tc.wantIDsContain, ids)
			}
			searchMeta, _ := payload["search"].(map[string]any)
			if searchMeta == nil || searchMeta["appliedMode"] != "lexical" || searchMeta["fallbackReason"] != tc.wantFallback {
				t.Fatalf("unexpected search metadata: %+v", searchMeta)
			}
			if _, ok := searchMeta["tookMs"].(float64); !ok {
				t.Fatalf("expected numeric tookMs in search metadata: %+v", searchMeta)
			}
		})
	}

	// Verify additive diagnostics & per-result metadata on hybrid search + context window parity.
	t.Run("hybrid search metadata and context window", func(t *testing.T) {
		code, payload := query(url.Values{"accountId": {acc1}, "groupId": {grp1}, "q": {"比特币"}, "sort": {"relevance"}, "searchMode": {"hybrid"}})
		if code != 200 {
			t.Fatalf("status=%d payload=%v", code, payload)
		}
		searchMeta, _ := payload["search"].(map[string]any)
		if searchMeta == nil || searchMeta["appliedMode"] != "hybrid" {
			t.Fatalf("unexpected hybrid search metadata: %+v", searchMeta)
		}
		for _, field := range []string{"tookMs", "embeddingMs", "lexicalCandidateCount", "semanticCandidateCount"} {
			if _, ok := searchMeta[field].(float64); !ok {
				t.Fatalf("expected numeric %s in hybrid search metadata: %+v", field, searchMeta)
			}
		}
		msgs, _ := payload["messages"].([]any)
		if len(msgs) == 0 {
			t.Fatal("expected hybrid results")
		}
		firstMsg, _ := msgs[0].(map[string]any)
		msgSearch, _ := firstMsg["search"].(map[string]any)
		if msgSearch == nil {
			t.Fatalf("expected per-message search metadata: %+v", firstMsg)
		}
		ms, _ := msgSearch["matchSource"].(string)
		if ms != "hybrid" && ms != "semantic" && ms != "lexical" {
			t.Fatalf("unexpected matchSource %q", ms)
		}
		if _, ok := msgSearch["snippetHighlights"].([]any); !ok {
			t.Fatalf("expected snippetHighlights array: %+v", msgSearch)
		}

		// Verify /api/ui/messages/context with combined parallel key fetch + single hydration.
		ctxParams := url.Values{"accountId": {acc1}, "groupId": {grp1}, "messageId": {"1002"}, "before": {"2"}, "after": {"2"}}
		req := httptest.NewRequest(http.MethodGet, "/api/ui/messages/context?"+ctxParams.Encode(), nil)
		req.AddCookie(&http.Cookie{Name: "wg_session", Value: token})
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("context status=%d body=%s", w.Code, w.Body.String())
		}
		var ctxPayload map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &ctxPayload); err != nil {
			t.Fatalf("decode context: %v", err)
		}
		gotCtxIDs := msgIDs(ctxPayload)
		wantCtxIDs := []string{"1001", "1002", "1003", "1004"}
		if !slices.Equal(gotCtxIDs, wantCtxIDs) {
			t.Fatalf("context messageIds=%v, want %v", gotCtxIDs, wantCtxIDs)
		}
	})
}

func TestKeywordStatsTwoCharKeyword(t *testing.T) {
	db, orm := openViewerSearchTestDB(t)
	ctx := context.Background()
	t.Chdir(t.TempDir())

	cfg := workerconfig.Application{
		Config: workerconfig.Config{Timezone: "Asia/Shanghai"},
	}
	srv, err := New(db, cfg, "account-management,messages", "", "", "")
	if err != nil {
		t.Fatalf("viewer.New failed: %v", err)
	}
	defer srv.Close()

	const ownerID = "kw-owner-1"
	const otherOwnerID = "kw-owner-other"
	const acc1 = "911001"
	const grp1 = "811001"
	const token = "kw-stats-token"
	now := time.Now().Unix()
	pwHash := "hash"

	for _, u := range []models.AppUser{
		{ID: ownerID, Username: "kw-user", PasswordHash: &pwHash, Role: "admin", Status: "active", CreatedAt: now, UpdatedAt: now},
		{ID: otherOwnerID, Username: "kw-other", PasswordHash: &pwHash, Role: "user", Status: "active", CreatedAt: now, UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&u).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := orm.WithContext(ctx).Omit("id").Create(&models.UserSession{
		UserID: ownerID, TokenHash: digest(token), ExpiresAt: now + 3600, LastSeenAt: now, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, acc := range []models.Account{
		{AccountID: acc1, OwnerUserID: ownerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: now},
		{AccountID: "919999", OwnerUserID: otherOwnerID, ProfileDir: t.TempDir(), Enabled: 1, UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Create(&acc).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, grp := range []models.Group{
		{AccountID: acc1, GroupID: grp1, Name: "Market Group", Tracked: 1, UpdatedAt: now},
		{AccountID: "919999", GroupID: "819999", Name: "Foreign Group", Tracked: 1, UpdatedAt: now},
	} {
		if err := orm.WithContext(ctx).Create(&grp).Error; err != nil {
			t.Fatal(err)
		}
	}

	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	tsOct1 := time.Date(2026, 10, 20, 12, 0, 0, 0, loc).Unix()
	tsOct2 := time.Date(2026, 10, 20, 18, 0, 0, 0, loc).Unix()
	tsNov := time.Date(2026, 11, 5, 12, 0, 0, 0, loc).Unix()
	strPtr := func(s string) *string { return &s }
	i64Ptr := func(v int64) *int64 { return &v }
	intPtr := func(v int) *int { return &v }

	seedMsgs := []models.Message{
		{AccountID: acc1, GroupID: grp1, MessageID: "3001", MessageTime: i64Ptr(tsOct1), Content: strPtr("今天美股大涨"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		{AccountID: acc1, GroupID: grp1, MessageID: "3002", MessageTime: i64Ptr(tsOct2), Content: strPtr("美股盘前走势"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		{AccountID: acc1, GroupID: grp1, MessageID: "3003", MessageTime: i64Ptr(tsNov), Content: strPtr("关注美股财报"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		{AccountID: acc1, GroupID: grp1, MessageID: "3004", MessageTime: i64Ptr(tsNov), Content: strPtr("今天A股震荡"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		{AccountID: acc1, GroupID: grp1, MessageID: "3005", MessageTime: i64Ptr(tsNov), Content: strPtr("美股已删除消息"), IsDeleted: 1, MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
		{AccountID: "919999", GroupID: "819999", MessageID: "3999", MessageTime: i64Ptr(tsNov), Content: strPtr("美股外部账号"), MediaType: intPtr(0), MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: now, UpdatedAt: now},
	}
	for _, msg := range seedMsgs {
		if err := orm.WithContext(ctx).Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}

	type wantBucket struct {
		label string
		count int64
	}
	cases := []struct {
		period string
		want   []wantBucket
	}{
		{"daily", []wantBucket{{"2026-10-20", 2}, {"2026-11-05", 1}}},
		{"weekly", []wantBucket{{"2026-W43", 2}, {"2026-W45", 1}}},
		{"monthly", []wantBucket{{"2026-10", 2}, {"2026-11", 1}}},
	}

	for _, endpoint := range []string{"/api/admin/stats/keyword", "/api/ui/analytics/keyword-stats"} {
		for _, tc := range cases {
			t.Run(endpoint+"_"+tc.period, func(t *testing.T) {
				q := url.Values{"keyword": {"美股"}, "period": {tc.period}}
				req := httptest.NewRequest(http.MethodGet, endpoint+"?"+q.Encode(), nil)
				req.AddCookie(&http.Cookie{Name: "wg_session", Value: token})
				w := httptest.NewRecorder()
				srv.ServeHTTP(w, req)
				if w.Code != 200 {
					t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
				}
				var payload struct {
					Buckets []struct {
						Label string `json:"label"`
						Count int64  `json:"count"`
					} `json:"buckets"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
					t.Fatalf("decode response: %v body=%s", err, w.Body.String())
				}
				if len(payload.Buckets) != len(tc.want) {
					t.Fatalf("buckets=%+v, want %+v", payload.Buckets, tc.want)
				}
				for i, b := range payload.Buckets {
					if b.Label != tc.want[i].label || b.Count != tc.want[i].count {
						t.Fatalf("bucket[%d]=%+v, want %+v", i, b, tc.want[i])
					}
				}
			})
		}
	}
}
