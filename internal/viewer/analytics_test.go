package viewer

import (
	"slices"
	"testing"
)

func TestContentPredicateBindingOrder(t *testing.T) {
	cases := []struct {
		name     string
		term     string
		wantSQL  string
		wantArgs []any
	}{
		{
			name:     "two-char Chinese keyword",
			term:     "美股",
			wantSQL:  "(weibogroup_text_bigrams(m.content) @> array[?]::text[] and m.content like ?)",
			wantArgs: []any{"美股", "%美股%"},
		},
		{
			name:     "two-char wildcard keyword",
			term:     "5%",
			wantSQL:  "(weibogroup_text_bigrams(m.content) @> array[?]::text[] and m.content like ?)",
			wantArgs: []any{"5%", `%5\%%`},
		},
		{
			name:     "one-char keyword",
			term:     "股",
			wantSQL:  "m.content like ?",
			wantArgs: []any{"%股%"},
		},
		{
			name:     "three-char keyword",
			term:     "比特币",
			wantSQL:  "m.content like ?",
			wantArgs: []any{"%比特币%"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var b bindings
			gotSQL := contentPredicate(tc.term, like(tc.term), &b)
			if gotSQL != tc.wantSQL {
				t.Fatalf("SQL = %q, want %q", gotSQL, tc.wantSQL)
			}
			if !slices.Equal(b, tc.wantArgs) {
				t.Fatalf("args = %#v, want %#v", b, tc.wantArgs)
			}
		})
	}
}
