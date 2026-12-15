package viewer

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"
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
				"matchType":  "keyword",
				"pattern":    "早上好",
				"systemOnly": false,
				"groupIds":   []any{" g2 ", "g1", "g2", ""},
			},
			map[string]any{
				"matchType":  "keyword",
				"pattern":    "早上好",
				"systemOnly": false,
				"groupIds":   []any{"g3"},
			},
		})
		if err != nil {
			t.Fatalf("unexpected error for distinct group scopes: %v", err)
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
