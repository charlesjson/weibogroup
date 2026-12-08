package viewer

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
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

func TestMessageFilterClauses(t *testing.T) {
	cfg := messageFilterConfig{
		HideFansGroup: true,
		Rules: []messageFilterRule{
			{ID: "1", Enabled: true, MatchType: "keyword", Pattern: "100%_夜猫", SystemOnly: true},
			{ID: "2", Enabled: true, MatchType: "regex", Pattern: "恭喜.*标识", SystemOnly: false},
			{ID: "3", Enabled: false, MatchType: "sender_uid", Pattern: "99999", SystemOnly: false},
		},
	}
	var args []any
	clauses := messageFilterClauses(cfg, "m", func(v any) string {
		args = append(args, v)
		return "?"
	})
	if len(clauses) != 3 {
		t.Fatalf("expected 3 clauses (hideFansGroup + 2 enabled rules), got %d: %v", len(clauses), clauses)
	}
	joined := strings.Join(clauses, " AND ")
	if !strings.Contains(joined, "m.is_system = 1") || !strings.Contains(joined, "ILIKE ? ESCAPE '\\'") || !strings.Contains(joined, "~* ?") {
		t.Fatalf("unexpected SQL filter clauses: %s", joined)
	}
	wantArgs := []any{"5394206608", "粉丝群", "5394206608", "粉丝群", `%100\%\_夜猫%`, "恭喜.*标识"}
	if !slices.Equal(args, wantArgs) {
		t.Fatalf("args = %#v, want %#v", args, wantArgs)
	}

	allSys := messageFilterConfig{
		HideAllSystem: true,
		HideFansGroup: true,
		Rules:         []messageFilterRule{{ID: "1", Enabled: true, MatchType: "keyword", Pattern: "x", SystemOnly: true}},
	}
	var allArgs []any
	allClauses := messageFilterClauses(allSys, "m", func(v any) string {
		allArgs = append(allArgs, v)
		return "?"
	})
	if len(allClauses) != 1 || len(allArgs) != 2 {
		t.Fatalf("hideAllSystem should supersede hideFansGroup & systemOnly rules: clauses=%v args=%v", allClauses, allArgs)
	}
}

func TestMessageFilterRouteSchemasLoaded(t *testing.T) {
	schemas, err := loadRequestContracts("../../dist/viewer-docs")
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
	if err := patchContract.Body.check(object{"hideFansGroup": true}, "body"); err != nil {
		t.Fatalf("expected valid PATCH body to pass: %v", err)
	}
}
