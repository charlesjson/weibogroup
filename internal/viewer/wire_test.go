package viewer

import (
	"errors"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
)

func TestCursorJSONPreservesSeparatorsAndLiteralEscapes(t *testing.T) {
	// A real separator and a literal six-character escape must yield different
	// filter keys. These are JSON.stringify's UTF-8 bytes, not escaped Go JSON.
	for _, value := range []string{"x\u2028y", "x\u2029y", "\\u2028", "\\\u2029"} {
		encoded := jsonBytes(value)
		expected := strconv.Quote(value)
		switch value {
		case "x\u2028y", "x\u2029y":
			expected = "\"" + value + "\""
		case "\\\u2029":
			expected = "\"\\\\\u2029\""
		}
		if string(encoded) != expected {
			t.Errorf("%q encoded as %s, want %s", value, encoded, expected)
		}
	}
}

func TestSemanticAssetVideoURL(t *testing.T) {
	for _, tc := range []struct {
		url         string
		short, want bool
	}{
		{"https://weibo.com/tv/show/1034:1234567890123", false, true},
		{"https://video.weibo.com/show?fid=1034%3A1234567890123", false, true},
		{"https://example.invalid/weibo.com/tv/show/1034:1234567890123", false, false},
		{"https://weibo.com/tv/show/123", false, false},
		{"https://t.cn/A12345", true, true}, {"https://t.cn/A12345?q=1", true, false},
	} {
		if got := videoURL(tc.url, tc.short); got != tc.want {
			t.Errorf("videoURL(%q) = %t, want %t", tc.url, got, tc.want)
		}
	}
}

func TestUnreadCursorRejectsNegativeAndMalformedOffsets(t *testing.T) {
	s := &Server{}
	s.unread.put("k1", snapshot{owner: "o1", account: "a1", group: "g1", ids: []string{"1", "2"}, total: 2})
	for _, cursor := range []string{"k1.-1", "k1.abc", "k1."} {
		req := httptest.NewRequest("GET", "/api/v1/accounts/a1/groups/g1/unread-messages?cursor="+url.QueryEscape(cursor), nil)
		req.SetPathValue("accountId", "a1")
		req.SetPathValue("groupId", "g1")
		r := &request{Request: req, routeMethod: "GET", owner: "o1", q: req.URL.Query(), w: httptest.NewRecorder()}
		_, err := s.unreadMessages(r)
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 409 || ae.code != "UNREAD_CURSOR_STALE" {
			t.Fatalf("cursor %q: got %#v (err=%v), want 409 UNREAD_CURSOR_STALE", cursor, ae, err)
		}
	}
}
