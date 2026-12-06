package archive

import "testing"

func TestShouldSkipMigrations(t *testing.T) {
	cases := []struct {
		val  string
		want bool
	}{
		{"", false},
		{"0", false},
		{"false", false},
		{"no", false},
		{"1", true},
		{"true", true},
		{"TRUE", true},
		{"yes", true},
		{"  1  ", true},
	}
	for _, tc := range cases {
		t.Setenv("WEIBO_SKIP_MIGRATIONS", tc.val)
		if got := shouldSkipMigrations(); got != tc.want {
			t.Errorf("WEIBO_SKIP_MIGRATIONS=%q -> %v, want %v", tc.val, got, tc.want)
		}
	}
}
