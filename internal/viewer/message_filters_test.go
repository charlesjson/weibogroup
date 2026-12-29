package viewer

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
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/lib/pq"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"

	"weibogroup/internal/models"
)

func TestNormalizeAndValidateMessageFilterRules(t *testing.T) {
	s := &Server{}
	ctx := context.Background()

	t.Run("accepts and normalizes valid rules", func(t *testing.T) {
		rules, err := s.normalizeAndValidateMessageFilterRules(ctx, []any{
			map[string]any{
				"matchType":  "regex",
				"pattern":    " 恭喜.*蝉联.*标识 ",
				"systemOnly": true,
				"note":       " 屏蔽夜猫/百灵通知 ",
			},
			map[string]any{
				"matchType": "sender_uid",
				"pattern":   "5394206608",
				"enabled":   false,
			},
			map[string]any{
				"matchType":  "sender_name",
				"pattern":    "粉丝群",
				"systemOnly": false,
			},
			map[string]any{
				"matchType": "keyword",
				"pattern":   "最佳手气",
			},
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(rules) != 4 {
			t.Fatalf("expected 4 rules, got %d", len(rules))
		}
		if rules[0].ID == "" || rules[0].Pattern != "恭喜.*蝉联.*标识" || rules[0].Note != "屏蔽夜猫/百灵通知" || !rules[0].Enabled || !rules[0].SystemOnly {
			t.Fatalf("unexpected normalized rule[0]: %+v", rules[0])
		}
		if rules[1].Enabled || !rules[1].SystemOnly {
			t.Fatalf("expected rule[1] enabled=false systemOnly=true, got %+v", rules[1])
		}
		if rules[2].SystemOnly || !rules[3].Enabled || !rules[3].SystemOnly {
			t.Fatalf("unexpected systemOnly/enabled flags: %+v %+v", rules[2], rules[3])
		}
	})

	t.Run("normalizes groupIds and scopes duplicates by groupIds", func(t *testing.T) {
		rules, err := s.normalizeAndValidateMessageFilterRules(ctx, []any{
			map[string]any{
				"id":         "dup-id",
				"matchType":  "keyword",
				"pattern":    "早上好",
				"systemOnly": false,
				"groupIds":   []any{" g2 ", "g1", "g2", ""},
			},
			map[string]any{
				"id":         "dup-id",
				"matchType":  "keyword",
				"pattern":    "早上好",
				"systemOnly": false,
				"groupIds":   []any{"g3"},
			},
		})
		if err != nil {
			t.Fatalf("unexpected error for distinct group scopes: %v", err)
		}
		if rules[0].ID != "dup-id" || rules[1].ID == "" || rules[1].ID == rules[0].ID {
			t.Fatalf("expected duplicate rule id to be reassigned uniquely, got %q and %q", rules[0].ID, rules[1].ID)
		}
		if !slices.Equal(rules[0].GroupIDs, []string{"g1", "g2"}) {
			t.Fatalf("expected sorted deduped groupIds [g1 g2], got %v", rules[0].GroupIDs)
		}
		_, err = s.normalizeAndValidateMessageFilterRules(ctx, []any{
			map[string]any{
				"matchType": "keyword",
				"pattern":   "x",
				"groupIds":  []any{"bad\nid"},
			},
		})
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_FILTER_RULE" {
			t.Fatalf("expected 400 INVALID_FILTER_RULE for invalid groupId, got %#v (err=%v)", ae, err)
		}
	})

	t.Run("rejects invalid inputs with structured 400 apiError", func(t *testing.T) {
		cases := []struct {
			name     string
			input    []any
			wantCode string
		}{
			{
				name:     "empty pattern",
				input:    []any{map[string]any{"matchType": "keyword", "pattern": "   "}},
				wantCode: "INVALID_FILTER_RULE",
			},
			{
				name:     "multiline pattern",
				input:    []any{map[string]any{"matchType": "keyword", "pattern": "line1\nline2"}},
				wantCode: "INVALID_FILTER_RULE",
			},
			{
				name:     "invalid regex",
				input:    []any{map[string]any{"matchType": "regex", "pattern": "[unclosed"}},
				wantCode: "INVALID_FILTER_REGEX",
			},
			{
				name:     "invalid sender uid",
				input:    []any{map[string]any{"matchType": "sender_uid", "pattern": "abc123"}},
				wantCode: "INVALID_SENDER_UID",
			},
			{
				name:     "zero sender uid",
				input:    []any{map[string]any{"matchType": "sender_uid", "pattern": "0"}},
				wantCode: "INVALID_SENDER_UID",
			},
			{
				name:     "unsupported matchType",
				input:    []any{map[string]any{"matchType": "glob", "pattern": "*"}},
				wantCode: "INVALID_FILTER_MATCH_TYPE",
			},
			{
				name:     "overlong note",
				input:    []any{map[string]any{"matchType": "keyword", "pattern": "夜猫", "note": strings.Repeat("字", 121)}},
				wantCode: "INVALID_FILTER_NOTE",
			},
			{
				name: "duplicate keyword ignoring case",
				input: []any{
					map[string]any{"matchType": "keyword", "pattern": "TestBot", "systemOnly": true},
					map[string]any{"matchType": "keyword", "pattern": "testbot", "systemOnly": true},
				},
				wantCode: "DUPLICATE_FILTER_RULE",
			},
		}
		for _, tc := range cases {
			_, err := s.normalizeAndValidateMessageFilterRules(ctx, tc.input)
			var ae apiError
			if !errors.As(err, &ae) || ae.status != 400 || ae.code != tc.wantCode {
				t.Fatalf("%s: got %#v (err=%v), want 400 %s", tc.name, ae, err, tc.wantCode)
			}
		}

		tooMany := make([]any, 101)
		for i := range tooMany {
			tooMany[i] = map[string]any{"matchType": "keyword", "pattern": "k"}
		}
		_, err := s.normalizeAndValidateMessageFilterRules(ctx, tooMany)
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "TOO_MANY_RULES" {
			t.Fatalf("tooMany: got %#v (err=%v), want 400 TOO_MANY_RULES", ae, err)
		}
	})
}

func TestMessageFilterGormExprs(t *testing.T) {
	cfg := messageFilterConfig{
		HideFansGroup: true,
		Rules: []messageFilterRule{
			{ID: "1", Enabled: true, MatchType: "keyword", Pattern: `100%_夜猫\bot`, SystemOnly: true},
			{ID: "2", Enabled: true, MatchType: "regex", Pattern: "恭喜.*标识", SystemOnly: false},
			{ID: "3", Enabled: true, MatchType: "sender_uid", Pattern: "99999", SystemOnly: false},
			{ID: "4", Enabled: true, MatchType: "sender_name", Pattern: "Alice", SystemOnly: false},
			{ID: "5", Enabled: false, MatchType: "sender_name", Pattern: "Ignored", SystemOnly: false},
		},
	}

	exprs := messageFilterGormExprs(cfg, "m")
	if len(exprs) != 5 {
		t.Fatalf("expected 5 GORM clause expressions (hideFansGroup + 4 enabled rules), got %d", len(exprs))
	}
	if _, ok := exprs[0].(clause.AndConditions); !ok {
		t.Fatalf("expected hideFansGroup clause.AndConditions, got %T", exprs[0])
	}
	if _, ok := exprs[1].(clause.OrConditions); !ok {
		t.Fatalf("expected systemOnly keyword rule to wrap with clause.OrConditions, got %T", exprs[1])
	}

	db, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}
	var rows []struct{ MessageID string }
	stmt := applyMessageFilterToGorm(
		db.Table("messages AS m").Select("m.message_id").Where("m.is_deleted = 0"),
		cfg, "m",
	).Find(&rows).Statement
	sqlText := stmt.SQL.String()
	for _, needle := range []string{
		"m.is_deleted = 0",
		`"m"."is_system"`,
		`"m"."sender_uid"`,
		"LOWER(m.sender_name) <>",
		"NOT ILIKE",
		`ESCAPE '\'`,
		"!~*",
	} {
		if !strings.Contains(sqlText, needle) {
			t.Fatalf("generated SQL missing %q:\n%s", needle, sqlText)
		}
	}
	wantVars := []any{
		"5394206608", "粉丝群",
		1, "5394206608", "粉丝群", `%100\%\_夜猫\\bot%`,
		"恭喜.*标识",
		"99999",
		"alice",
	}
	if !slices.Equal(stmt.Vars, wantVars) {
		t.Fatalf("vars = %#v, want %#v", stmt.Vars, wantVars)
	}

	allSys := messageFilterConfig{
		HideAllSystem: true,
		HideFansGroup: true,
		Rules: []messageFilterRule{
			{ID: "1", Enabled: true, MatchType: "keyword", Pattern: "x", SystemOnly: true},
		},
	}
	if got := len(messageFilterGormExprs(allSys, "m")); got != 1 {
		t.Fatalf("expected hideAllSystem to supersede hideFansGroup & systemOnly rules, got %d exprs", got)
	}

	scoped := messageFilterConfig{
		ExemptSpecialFollows: true,
		specialFollowUIDs:    []string{"11111", "22222"},
		Rules: []messageFilterRule{
			{ID: "g", Enabled: true, MatchType: "sender_uid", Pattern: "99999", GroupIDs: []string{"grp-a", "grp-b"}},
		},
	}
	scopedStmt := applyMessageFilterToGorm(
		db.Table("messages AS m").Select("m.message_id"),
		scoped, "m",
	).Find(&rows).Statement
	scopedSQL := scopedStmt.SQL.String()
	for _, needle := range []string{`"m"."sender_uid" IN`, `"m"."group_id" NOT IN`, `"m"."sender_uid" <>`} {
		if !strings.Contains(scopedSQL, needle) {
			t.Fatalf("scoped/exempt SQL missing %q:\n%s", needle, scopedSQL)
		}
	}
	wantScopedVars := []any{"11111", "22222", "grp-a", "grp-b", "99999"}
	if !slices.Equal(scopedStmt.Vars, wantScopedVars) {
		t.Fatalf("scoped vars = %#v, want %#v", scopedStmt.Vars, wantScopedVars)
	}
}

func TestMessageFilterRouteSchemasLoaded(t *testing.T) {
	schemas, err := loadRequestContracts()
	if err != nil {
		t.Fatalf("loadRequestContracts failed: %v", err)
	}
	if _, ok := schemas["GET /api/admin/message-filters"]; !ok {
		t.Fatal("missing GET /api/admin/message-filters contract")
	}
	patchContract, ok := schemas["PATCH /api/admin/message-filters"]
	if !ok {
		t.Fatal("missing PATCH /api/admin/message-filters contract")
	}
	if err := patchContract.Body.check(object{}, "body"); err == nil {
		t.Fatal("expected empty PATCH body to be rejected by minProperties")
	}
	if err := patchContract.Body.check(object{"hideFansGroup": true, "exemptSpecialFollows": true}, "body"); err != nil {
		t.Fatalf("expected valid PATCH body with exemptSpecialFollows to pass: %v", err)
	}
	if err := patchContract.Body.check(object{
		"rules": []any{
			object{"matchType": "keyword", "pattern": "spam", "groupIds": []any{"10001"}},
		},
	}, "body"); err != nil {
		t.Fatalf("expected valid PATCH body with rule groupIds to pass: %v", err)
	}
}

func TestIsExactBigramCandidate(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"夜猫", true},
		{"12", true},
		{"！？", true},
		{"ab", false},
		{"AB", false},
		{"a1", false},
		{"夜", false},
		{"夜猫子", false},
		{"夜%", false},
		{"_夜", false},
		{`\夜`, false},
	}
	for _, tc := range cases {
		if got := isExactBigramCandidate(tc.in); got != tc.want {
			t.Errorf("isExactBigramCandidate(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestBuildMessageFilterStatsQuerySQL(t *testing.T) {
	db, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}

	t.Run("no active filters omits total_blocked", func(t *testing.T) {
		cfg := messageFilterConfig{
			Rules: []messageFilterRule{
				{ID: "r-off", Enabled: false, MatchType: "keyword", Pattern: "夜猫", SystemOnly: false},
			},
		}
		q, meta := buildMessageFilterStatsQuery(db, "owner-1", cfg, nil)
		var dummy []map[string]any
		stmt := q.Find(&dummy).Statement
		sqlText := stmt.SQL.String()
		if meta.hasTotalBlocked {
			t.Fatal("expected hasTotalBlocked=false when no toggle or rule is enabled")
		}
		if !slices.Equal(meta.ruleIndices, []int{0}) {
			t.Fatalf("expected ruleIndices=[0], got %v", meta.ruleIndices)
		}
		if strings.Contains(sqlText, "AS total_blocked") {
			t.Fatalf("did not expect total_blocked column in SQL:\n%s", sqlText)
		}
		selectPart, wherePart, ok := strings.Cut(sqlText, " FROM ")
		if !ok {
			t.Fatalf("unexpected SQL without FROM:\n%s", sqlText)
		}
		if strings.Contains(selectPart, "weibogroup_text_bigrams") {
			t.Fatalf("SELECT FILTER clause must not invoke weibogroup_text_bigrams per row:\n%s", selectPart)
		}
		if !strings.Contains(wherePart, "weibogroup_text_bigrams(m.content) @> ARRAY[") {
			t.Fatalf("WHERE clause should keep weibogroup_text_bigrams for GIN index scan:\n%s", wherePart)
		}
		if !strings.Contains(selectPart, "AS r_0") {
			t.Fatalf("disabled rule should still be counted in SELECT:\n%s", selectPart)
		}
	})

	t.Run("all rule types, escaping, group scope, and special-follow exemption", func(t *testing.T) {
		cfg := messageFilterConfig{
			HideFansGroup:        true,
			ExemptSpecialFollows: true,
			specialFollowUIDs:    []string{"777", "888"},
			specialFollowsLoaded: true,
			Rules: []messageFilterRule{
				{ID: "r0", Enabled: true, MatchType: "keyword", Pattern: "夜猫", SystemOnly: true},
				{ID: "r1", Enabled: true, MatchType: "keyword", Pattern: `100%_a\b`, SystemOnly: false, GroupIDs: []string{"g1", "g2"}},
				{ID: "r2", Enabled: true, MatchType: "regex", Pattern: "恭喜.*标识", SystemOnly: false},
				{ID: "r3", Enabled: true, MatchType: "regex", Pattern: "^$", SystemOnly: false},
				{ID: "r4", Enabled: true, MatchType: "sender_uid", Pattern: "99999", SystemOnly: false},
				{ID: "r5", Enabled: true, MatchType: "sender_name", Pattern: "Alice", SystemOnly: false},
				{ID: "r6", Enabled: false, MatchType: "keyword", Pattern: "paused", SystemOnly: false},
				{ID: "r-bad-re", Enabled: true, MatchType: "regex", Pattern: "[unclosed", SystemOnly: false},
			},
		}
		q, meta := buildMessageFilterStatsQuery(db, "owner-1", cfg, nil)
		var dummy []map[string]any
		stmt := q.Find(&dummy).Statement
		sqlText := stmt.SQL.String()

		if !meta.hasTotalBlocked {
			t.Fatal("expected hasTotalBlocked=true")
		}
		if !slices.Equal(meta.ruleIndices, []int{0, 1, 2, 3, 4, 5, 6}) {
			t.Fatalf("unexpected ruleIndices: %v", meta.ruleIndices)
		}
		if !slices.Equal(meta.regexIndices, []int{2, 3}) {
			t.Fatalf("unexpected regexIndices: %v", meta.regexIndices)
		}
		if !slices.Equal(meta.omittedRuleIDs, []string{"r-bad-re"}) {
			t.Fatalf("expected invalid Go regex rule in omittedRuleIDs, got %v", meta.omittedRuleIDs)
		}

		selectPart, wherePart, ok := strings.Cut(sqlText, " FROM ")
		if !ok {
			t.Fatalf("unexpected SQL without FROM:\n%s", sqlText)
		}
		if strings.Contains(selectPart, "weibogroup_text_bigrams") {
			t.Fatalf("SELECT FILTER clause must not invoke weibogroup_text_bigrams:\n%s", selectPart)
		}
		if !strings.Contains(wherePart, "weibogroup_text_bigrams(m.content) @> ARRAY[") {
			t.Fatalf("WHERE clause missing bigram prefilter:\n%s", wherePart)
		}
		for _, needle := range []string{
			"AS hide_all_system_count",
			"AS hide_fans_group_count",
			"AS total_blocked",
			"AS r_0", "AS r_1", "AS r_2", "AS r_3", "AS r_4", "AS r_5", "AS r_6",
			`m.content ILIKE`,
			`ESCAPE '\'`,
			"COALESCE(m.content, '') ~*",
			"m.content ~*",
			"LOWER(m.sender_name) =",
		} {
			if !strings.Contains(selectPart, needle) {
				t.Fatalf("SELECT missing %q:\n%s", needle, selectPart)
			}
		}
		if strings.Contains(selectPart, "AS r_7") {
			t.Fatalf("invalid regex rule r_7 should not be in SELECT:\n%s", selectPart)
		}
		for _, needle := range []string{
			"JOIN accounts AS a ON a.account_id = m.account_id",
			"a.owner_user_id =",
			"m.is_deleted =",
			`"m"."sender_uid" IS NULL OR "m"."sender_uid" NOT IN`,
			`"m"."group_id" IN`,
		} {
			if !strings.Contains(wherePart, needle) {
				t.Fatalf("WHERE missing %q:\n%s", needle, wherePart)
			}
		}
		// Verify LIKE escaping and lowercasing in bound vars.
		if !slices.Contains(stmt.Vars, any(`%100\%\_a\\b%`)) {
			t.Fatalf("expected escaped LIKE pattern in vars: %#v", stmt.Vars)
		}
		if !slices.Contains(stmt.Vars, any("alice")) {
			t.Fatalf("expected lowercased sender_name in vars: %#v", stmt.Vars)
		}
		// Verify placeholder count matches bound Vars count.
		lastPlaceholder := fmt.Sprintf("$%d", len(stmt.Vars))
		overPlaceholder := fmt.Sprintf("$%d", len(stmt.Vars)+1)
		if !strings.Contains(sqlText, lastPlaceholder) || strings.Contains(sqlText, overPlaceholder) {
			t.Fatalf("placeholder mismatch: len(Vars)=%d, SQL:\n%s", len(stmt.Vars), sqlText)
		}
	})

	t.Run("hideAllSystem supersedes systemOnly rules in total_blocked while still counting each rule", func(t *testing.T) {
		cfg := messageFilterConfig{
			HideAllSystem: true,
			Rules: []messageFilterRule{
				{ID: "sys-rule", Enabled: true, MatchType: "keyword", Pattern: "最佳手气", SystemOnly: true},
			},
		}
		q, meta := buildMessageFilterStatsQuery(db, "owner-1", cfg, nil)
		var dummy []map[string]any
		stmt := q.Find(&dummy).Statement
		sqlText := stmt.SQL.String()
		if !meta.hasTotalBlocked {
			t.Fatal("expected hasTotalBlocked=true")
		}
		// total_blocked should only contain sysExpr (not 最佳手气), while r_0 contains 最佳手气.
		totalIdx := strings.Index(sqlText, "AS total_blocked")
		r0Idx := strings.Index(sqlText, "AS r_0")
		if totalIdx < 0 || r0Idx < 0 {
			t.Fatalf("missing total_blocked or r_0 in SQL:\n%s", sqlText)
		}
		// Expect 最佳手气 only twice in Vars: once for r_0 FILTER and once for WHERE union.
		countPat := 0
		for _, v := range stmt.Vars {
			if v == "%最佳手气%" {
				countPat++
			}
		}
		if countPat != 2 {
			t.Fatalf("expected %%最佳手气%% bound twice (r_0 + WHERE), got %d in %#v", countPat, stmt.Vars)
		}
	})
}

type fakeSQLHandler func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error)

type fakeSQLDriver struct {
	mu      sync.Mutex
	handler fakeSQLHandler
}

func (d *fakeSQLDriver) Open(_ string) (driver.Conn, error) {
	return &fakeSQLConn{drv: d}, nil
}

type fakeSQLConn struct{ drv *fakeSQLDriver }

func (c *fakeSQLConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("not implemented") }
func (c *fakeSQLConn) Close() error                        { return nil }
func (c *fakeSQLConn) Begin() (driver.Tx, error)           { return &fakeSQLTx{}, nil }
func (c *fakeSQLConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	return &fakeSQLTx{}, nil
}

func (c *fakeSQLConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.drv.mu.Lock()
	h := c.drv.handler
	c.drv.mu.Unlock()
	cols, rows, err := h(query, args)
	if err != nil {
		return nil, err
	}
	return &fakeSQLRows{cols: cols, rows: rows}, nil
}

func (c *fakeSQLConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.drv.mu.Lock()
	h := c.drv.handler
	c.drv.mu.Unlock()
	_, _, err := h(query, args)
	if err != nil {
		return nil, err
	}
	return driver.RowsAffected(1), nil
}

type fakeSQLTx struct{}

func (*fakeSQLTx) Commit() error   { return nil }
func (*fakeSQLTx) Rollback() error { return nil }

type fakeSQLRows struct {
	cols []string
	rows [][]driver.Value
	idx  int
}

func (r *fakeSQLRows) Columns() []string { return r.cols }
func (r *fakeSQLRows) Close() error      { return nil }
func (r *fakeSQLRows) Next(dest []driver.Value) error {
	if r.idx >= len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.idx])
	r.idx++
	return nil
}

var (
	registerFakeSQLOnce sync.Once
	globalFakeSQLDriver = &fakeSQLDriver{}
)

func openFakePostgresGorm(t *testing.T, handler fakeSQLHandler) *gorm.DB {
	t.Helper()
	registerFakeSQLOnce.Do(func() {
		sql.Register("weibogroup_fake_pg", globalFakeSQLDriver)
	})
	globalFakeSQLDriver.mu.Lock()
	globalFakeSQLDriver.handler = handler
	globalFakeSQLDriver.mu.Unlock()

	sqlDB, err := sql.Open("weibogroup_fake_pg", "")
	if err != nil {
		t.Fatalf("open fake sql db: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	orm, err := gorm.Open(postgres.New(postgres.Config{Conn: sqlDB}), &gorm.Config{
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open fake gorm: %v", err)
	}
	return orm
}

func TestComputeMessageFilterStatsExecutionAndFallback(t *testing.T) {
	t.Run("scans counts and lazy-loads special follow UIDs", func(t *testing.T) {
		var sawSpecialFollowQuery bool
		var sawExemptClause bool
		orm := openFakePostgresGorm(t, func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error) {
			if strings.Contains(query, `FROM "special_follows"`) {
				sawSpecialFollowQuery = true
				return []string{"uid"}, [][]driver.Value{{"555001"}, {"555002"}}, nil
			}
			if strings.Contains(query, `COUNT(*) FILTER`) {
				sawExemptClause = strings.Contains(query, `"m"."sender_uid" IS NULL OR "m"."sender_uid" NOT IN`)
				return []string{"hide_all_system_count", "hide_fans_group_count", "total_blocked", "r_0", "r_1"},
					[][]driver.Value{{int64(40), int64(25), int64(37), int64(12), int64(3)}}, nil
			}
			return nil, nil, fmt.Errorf("unexpected query: %s", query)
		})
		srv := &Server{orm: orm}
		cfg := messageFilterConfig{
			HideFansGroup:        true,
			ExemptSpecialFollows: true,
			Rules: []messageFilterRule{
				{ID: "rule-a", Enabled: true, MatchType: "keyword", Pattern: "夜猫"},
				{ID: "rule-b", Enabled: false, MatchType: "sender_uid", Pattern: "999"},
			},
		}
		stats, err := srv.computeMessageFilterStats(context.Background(), orm, "owner-1", cfg)
		if err != nil {
			t.Fatalf("computeMessageFilterStats failed: %v", err)
		}
		if !sawSpecialFollowQuery || !sawExemptClause {
			t.Fatalf("expected special_follows lookup (%v) and NOT IN exemption (%v)", sawSpecialFollowQuery, sawExemptClause)
		}
		if stats.HideAllSystemCount != 40 || stats.HideFansGroupCount != 25 || stats.TotalBlocked != 37 {
			t.Fatalf("unexpected top-level counts: %+v", stats)
		}
		if stats.RuleCounts["rule-a"] != 12 || stats.RuleCounts["rule-b"] != 3 {
			t.Fatalf("unexpected ruleCounts: %+v", stats.RuleCounts)
		}
		if stats.ComputedAt <= 0 {
			t.Fatalf("expected positive computedAt, got %d", stats.ComputedAt)
		}
	})

	t.Run("probes and skips PG-invalid legacy regex while keeping valid rule counts", func(t *testing.T) {
		statsCalls := 0
		probed := []string{}
		orm := openFakePostgresGorm(t, func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error) {
			if strings.HasPrefix(strings.TrimSpace(query), "SELECT ('' ~*") {
				pat, _ := args[0].Value.(string)
				probed = append(probed, pat)
				if pat == `bad\zregex` {
					return nil, nil, &pq.Error{Code: "2201B", Message: "invalid regular expression: invalid escape"}
				}
				return []string{"?column?"}, [][]driver.Value{{false}}, nil
			}
			if strings.Contains(query, `COUNT(*) FILTER`) {
				statsCalls++
				if statsCalls == 1 {
					return nil, nil, &pq.Error{Code: "2201B", Message: "invalid regular expression: invalid escape"}
				}
				// Second attempt omits r_0 (the bad regex) and keeps r_1 (good regex) + r_2 (keyword).
				return []string{"hide_all_system_count", "hide_fans_group_count", "total_blocked", "r_1", "r_2"},
					[][]driver.Value{{int64(10), int64(4), int64(9), int64(6), int64(5)}}, nil
			}
			return nil, nil, fmt.Errorf("unexpected query: %s", query)
		})
		srv := &Server{orm: orm}
		cfg := messageFilterConfig{
			Rules: []messageFilterRule{
				{ID: "bad-re", Enabled: true, MatchType: "regex", Pattern: `bad\zregex`},
				{ID: "good-re", Enabled: true, MatchType: "regex", Pattern: "恭喜.*标识"},
				{ID: "kw", Enabled: true, MatchType: "keyword", Pattern: "夜猫"},
			},
		}
		stats, err := srv.computeMessageFilterStats(context.Background(), orm, "owner-1", cfg)
		if err != nil {
			t.Fatalf("expected fallback to succeed, got err: %v", err)
		}
		if statsCalls != 2 {
			t.Fatalf("expected 2 stats query attempts, got %d", statsCalls)
		}
		if !slices.Equal(probed, []string{`bad\zregex`, "恭喜.*标识"}) {
			t.Fatalf("unexpected regex probe order: %v", probed)
		}
		if _, exists := stats.RuleCounts["bad-re"]; exists {
			t.Fatalf("expected skipped invalid regex rule to be omitted from RuleCounts, got %+v", stats.RuleCounts)
		}
		if stats.RuleCounts["good-re"] != 6 || stats.RuleCounts["kw"] != 5 || stats.TotalBlocked != 9 {
			t.Fatalf("unexpected fallback stats: %+v", stats)
		}
	})
}

func TestMessageFiltersEndpointsStatsBehavior(t *testing.T) {
	storedRulesJSON, _ := json.Marshal([]messageFilterRule{
		{ID: "r1", Enabled: true, MatchType: "keyword", Pattern: "最佳手气", SystemOnly: true},
	})

	t.Run("GET returns settings and stats", func(t *testing.T) {
		orm := openFakePostgresGorm(t, func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error) {
			if strings.Contains(query, `FROM "message_filter_settings"`) {
				return []string{"owner_user_id", "hide_all_system", "hide_fans_group", "exempt_special_follows", "rules_json", "updated_at"},
					[][]driver.Value{{"owner-1", false, true, false, string(storedRulesJSON), int64(1700000000)}}, nil
			}
			if strings.Contains(query, `COUNT(*) FILTER`) {
				return []string{"hide_all_system_count", "hide_fans_group_count", "total_blocked", "r_0"},
					[][]driver.Value{{int64(20), int64(11), int64(15), int64(8)}}, nil
			}
			return nil, nil, fmt.Errorf("unexpected query: %s", query)
		})
		srv := &Server{orm: orm}
		req := &request{
			Request: httptest.NewRequest(http.MethodGet, "/api/admin/message-filters", nil),
			owner:   "owner-1",
		}
		raw, err := srv.getMessageFilters(req)
		if err != nil {
			t.Fatalf("getMessageFilters error: %v", err)
		}
		resp := raw.(object)
		stats, ok := resp["stats"].(messageFilterStats)
		if !ok {
			t.Fatalf("expected stats in response, got %#v", resp)
		}
		if stats.TotalBlocked != 15 || stats.HideFansGroupCount != 11 || stats.HideAllSystemCount != 20 || stats.RuleCounts["r1"] != 8 {
			t.Fatalf("unexpected stats payload: %+v", stats)
		}
	})

	t.Run("GET degrades gracefully when stats query fails", func(t *testing.T) {
		orm := openFakePostgresGorm(t, func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error) {
			if strings.Contains(query, `FROM "message_filter_settings"`) {
				return []string{"owner_user_id", "hide_all_system", "hide_fans_group", "exempt_special_follows", "rules_json", "updated_at"},
					[][]driver.Value{{"owner-1", false, true, false, string(storedRulesJSON), int64(1700000000)}}, nil
			}
			if strings.Contains(query, `COUNT(*) FILTER`) {
				return nil, nil, errors.New("statement timeout")
			}
			return nil, nil, fmt.Errorf("unexpected query: %s", query)
		})
		srv := &Server{orm: orm}
		req := &request{
			Request: httptest.NewRequest(http.MethodGet, "/api/admin/message-filters", nil),
			owner:   "owner-1",
		}
		raw, err := srv.getMessageFilters(req)
		if err != nil {
			t.Fatalf("expected graceful degradation on stats error, got err: %v", err)
		}
		resp := raw.(object)
		if resp["settings"] == nil {
			t.Fatalf("expected settings in degraded response: %#v", resp)
		}
		if _, hasStats := resp["stats"]; hasStats {
			t.Fatalf("did not expect stats when computation failed: %#v", resp)
		}
	})

	t.Run("PATCH saves rules and returns updated stats", func(t *testing.T) {
		orm := openFakePostgresGorm(t, func(query string, args []driver.NamedValue) ([]string, [][]driver.Value, error) {
			if strings.Contains(query, `FROM "message_filter_settings"`) {
				return []string{"owner_user_id", "hide_all_system", "hide_fans_group", "exempt_special_follows", "rules_json", "updated_at"},
					[][]driver.Value{{"owner-1", false, false, false, "[]", int64(1700000000)}}, nil
			}
			if strings.Contains(query, `INSERT INTO "message_filter_settings"`) {
				return nil, nil, nil
			}
			if strings.Contains(query, `COUNT(*) FILTER`) {
				return []string{"hide_all_system_count", "hide_fans_group_count", "total_blocked", "r_0"},
					[][]driver.Value{{int64(5), int64(2), int64(7), int64(7)}}, nil
			}
			return nil, nil, fmt.Errorf("unexpected query: %s", query)
		})
		srv := &Server{orm: orm}
		req := &request{
			Request: httptest.NewRequest(http.MethodPatch, "/api/admin/message-filters", nil),
			owner:   "owner-1",
			body: object{
				"rules": []any{
					object{"id": "new-1", "enabled": true, "matchType": "keyword", "pattern": "广告", "systemOnly": false},
				},
			},
		}
		raw, err := srv.updateMessageFilters(req)
		if err != nil {
			t.Fatalf("updateMessageFilters error: %v", err)
		}
		resp := raw.(object)
		stats, ok := resp["stats"].(messageFilterStats)
		if !ok || stats.TotalBlocked != 7 || stats.RuleCounts["new-1"] != 7 {
			t.Fatalf("unexpected PATCH stats response: %#v", resp)
		}
	})
}

func TestMessageFilterStatsPostgresIntegration(t *testing.T) {
	_, orm := openViewerSearchTestDB(t)
	ctx := context.Background()

	owner := "owner-filter-stats"
	otherOwner := "owner-other"
	if err := orm.WithContext(ctx).Create(&models.Account{AccountID: "acc-1", OwnerUserID: owner, ProfileDir: "p1", Enabled: 1, UpdatedAt: 1}).Error; err != nil {
		t.Fatalf("seed acc-1: %v", err)
	}
	if err := orm.WithContext(ctx).Create(&models.Account{AccountID: "acc-other", OwnerUserID: otherOwner, ProfileDir: "p2", Enabled: 1, UpdatedAt: 1}).Error; err != nil {
		t.Fatalf("seed acc-other: %v", err)
	}

	strPtr := func(v string) *string { return &v }
	i64Ptr := func(v int64) *int64 { return &v }

	seedMsgs := []models.Message{
		// 1: fans group system message with 2-char CJK keyword + regex match
		{AccountID: "acc-1", GroupID: "g1", MessageID: "1", MessageTime: i64Ptr(1001), SenderUID: strPtr(fansGroupSenderUID), SenderName: strPtr(fansGroupSenderName), Content: strPtr("恭喜小明获得夜猫标识"), IsSystem: 1, InsertedAt: 1, UpdatedAt: 1},
		// 2: plain system notice (not fans group) with keyword
		{AccountID: "acc-1", GroupID: "g1", MessageID: "2", MessageTime: i64Ptr(1002), SenderUID: strPtr("10001"), SenderName: strPtr("系统"), Content: strPtr("张三撤回了一条消息 夜猫"), IsSystem: 1, InsertedAt: 1, UpdatedAt: 1},
		// 3: regular chat with LIKE metachars 100%_test\ok in g1
		{AccountID: "acc-1", GroupID: "g1", MessageID: "3", MessageTime: i64Ptr(1003), SenderUID: strPtr("20001"), SenderName: strPtr("Bob"), Content: strPtr("折扣 100%_TEST\\ok 限时"), IsSystem: 0, InsertedAt: 1, UpdatedAt: 1},
		// 4: regular chat that looks like LIKE wildcard if unescaped (should NOT match 100%_test\ok)
		{AccountID: "acc-1", GroupID: "g1", MessageID: "4", MessageTime: i64Ptr(1004), SenderUID: strPtr("20002"), SenderName: strPtr("Carol"), Content: strPtr("折扣 100XXTEST\\ok 限时"), IsSystem: 0, InsertedAt: 1, UpdatedAt: 1},
		// 5: regular chat in g2 by special-follow sender with keyword 夜猫
		{AccountID: "acc-1", GroupID: "g2", MessageID: "5", MessageTime: i64Ptr(1005), SenderUID: strPtr("30001"), SenderName: strPtr("VIP"), Content: strPtr("我是夜猫子"), IsSystem: 0, InsertedAt: 1, UpdatedAt: 1},
		// 6: regular chat with NULL content and NULL sender_uid (tests regex matching empty string ^$ and NULL sender exemption)
		{AccountID: "acc-1", GroupID: "g2", MessageID: "6", MessageTime: i64Ptr(1006), SenderUID: nil, SenderName: strPtr("alice"), Content: nil, IsSystem: 0, InsertedAt: 1, UpdatedAt: 1},
		// 7: deleted message (must never be counted)
		{AccountID: "acc-1", GroupID: "g1", MessageID: "7", MessageTime: i64Ptr(1007), SenderUID: strPtr(fansGroupSenderUID), SenderName: strPtr(fansGroupSenderName), Content: strPtr("夜猫 deleted"), IsSystem: 1, IsDeleted: 1, InsertedAt: 1, UpdatedAt: 1},
		// 8: other owner's message (must never leak into owner's counts)
		{AccountID: "acc-other", GroupID: "g1", MessageID: "8", MessageTime: i64Ptr(1008), SenderUID: strPtr(fansGroupSenderUID), SenderName: strPtr(fansGroupSenderName), Content: strPtr("夜猫 other owner"), IsSystem: 1, InsertedAt: 1, UpdatedAt: 1},
	}
	for i := range seedMsgs {
		if err := orm.WithContext(ctx).Create(&seedMsgs[i]).Error; err != nil {
			t.Fatalf("seed msg %d: %v", i, err)
		}
	}
	if err := orm.WithContext(ctx).Create(&models.SpecialFollow{
		OwnerUserID: owner,
		UID:         "30001",
		Enabled:     true,
		CreatedAt:   1,
		UpdatedAt:   1,
	}).Error; err != nil {
		t.Fatalf("seed special follow: %v", err)
	}

	countActualBlocked := func(cfg messageFilterConfig) int64 {
		var total, visible int64
		base := func() *gorm.DB {
			return orm.WithContext(ctx).Table("messages AS m").
				Joins("JOIN accounts AS a ON a.account_id = m.account_id").
				Where("a.owner_user_id = ? AND m.is_deleted = 0", owner)
		}
		if err := base().Count(&total).Error; err != nil {
			t.Fatalf("count total: %v", err)
		}
		if err := applyMessageFilterToGorm(base(), cfg, "m").Count(&visible).Error; err != nil {
			t.Fatalf("count visible: %v", err)
		}
		return total - visible
	}

	cfg := messageFilterConfig{
		HideFansGroup:        true,
		ExemptSpecialFollows: true,
		Rules: []messageFilterRule{
			{ID: "kw-bigram", Enabled: true, MatchType: "keyword", Pattern: "夜猫", SystemOnly: false},
			{ID: "kw-escape-g1", Enabled: true, MatchType: "keyword", Pattern: `100%_test\ok`, SystemOnly: false, GroupIDs: []string{"g1"}},
			{ID: "re-badge", Enabled: true, MatchType: "regex", Pattern: "恭喜.*标识", SystemOnly: true},
			{ID: "re-empty", Enabled: false, MatchType: "regex", Pattern: "^$", SystemOnly: false},
			{ID: "sender-name", Enabled: true, MatchType: "sender_name", Pattern: "ALICE", SystemOnly: false},
		},
	}

	srv := &Server{orm: orm}
	stats, err := srv.computeMessageFilterStats(ctx, orm, owner, cfg)
	if err != nil {
		t.Fatalf("computeMessageFilterStats failed: %v", err)
	}

	// Verify exact parity with applyMessageFilterToGorm for totalBlocked, switches, and every rule.
	cfgWithSF := cfg
	cfgWithSF.specialFollowUIDs = []string{"30001"}
	cfgWithSF.specialFollowsLoaded = true

	if want := countActualBlocked(cfgWithSF); stats.TotalBlocked != want {
		t.Fatalf("TotalBlocked = %d, want %d (stats=%+v)", stats.TotalBlocked, want, stats)
	}
	if want := countActualBlocked(messageFilterConfig{HideAllSystem: true, ExemptSpecialFollows: true, specialFollowUIDs: []string{"30001"}}); stats.HideAllSystemCount != want {
		t.Fatalf("HideAllSystemCount = %d, want %d", stats.HideAllSystemCount, want)
	}
	if want := countActualBlocked(messageFilterConfig{HideFansGroup: true, ExemptSpecialFollows: true, specialFollowUIDs: []string{"30001"}}); stats.HideFansGroupCount != want {
		t.Fatalf("HideFansGroupCount = %d, want %d", stats.HideFansGroupCount, want)
	}
	for _, rule := range cfg.Rules {
		single := rule
		single.Enabled = true
		want := countActualBlocked(messageFilterConfig{
			ExemptSpecialFollows: true,
			specialFollowUIDs:    []string{"30001"},
			Rules:                []messageFilterRule{single},
		})
		if got := stats.RuleCounts[rule.ID]; got != want {
			t.Errorf("RuleCounts[%q] = %d, want %d", rule.ID, got, want)
		}
	}
}
