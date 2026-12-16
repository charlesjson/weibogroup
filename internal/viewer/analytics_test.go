package viewer

import (
	"slices"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"weibogroup/internal/models"
)

func TestContentClauseBindingOrder(t *testing.T) {
	dryDB, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=invalid"}), &gorm.Config{
		DryRun:                 true,
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open dry-run gorm: %v", err)
	}
	cases := []struct {
		name     string
		term     string
		wantSQL  string
		wantArgs []any
	}{
		{
			name:     "two-char Chinese keyword",
			term:     "美股",
			wantSQL:  `weibogroup_text_bigrams(m.content) @> ARRAY[$1]::text[] AND m.content LIKE $2`,
			wantArgs: []any{"美股", "%美股%"},
		},
		{
			name:     "two-char wildcard keyword",
			term:     "5%",
			wantSQL:  `weibogroup_text_bigrams(m.content) @> ARRAY[$1]::text[] AND m.content LIKE $2`,
			wantArgs: []any{"5%", `%5\%%`},
		},
		{
			name:     "one-char keyword",
			term:     "股",
			wantSQL:  `m.content LIKE $1`,
			wantArgs: []any{"%股%"},
		},
		{
			name:     "three-char keyword",
			term:     "比特币",
			wantSQL:  `m.content LIKE $1`,
			wantArgs: []any{"%比特币%"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var rows []models.Message
			stmt := dryDB.Table("messages AS m").Where(contentClause(tc.term, like(tc.term))).Find(&rows).Statement
			if stmt.Error != nil {
				t.Fatalf("dry-run statement error: %v", stmt.Error)
			}
			gotSQL := stmt.SQL.String()
			if !strings.Contains(gotSQL, tc.wantSQL) {
				t.Fatalf("SQL = %q, want substring %q", gotSQL, tc.wantSQL)
			}
			if !slices.Equal(stmt.Vars, tc.wantArgs) {
				t.Fatalf("args = %#v, want %#v", stmt.Vars, tc.wantArgs)
			}
		})
	}
}
