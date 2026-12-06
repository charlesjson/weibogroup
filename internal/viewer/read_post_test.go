package viewer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"weibogroup/internal/weiboclient"
)

func TestPostBidMidAndTargetParsing(t *testing.T) {
	mid := "5029837461529384"
	bid := weiboclient.PostBID(mid)
	if bid == "" || weiboclient.BIDToMID(bid) != mid {
		t.Fatalf("roundtrip mid=%q bid=%q BIDToMID=%q", mid, bid, weiboclient.BIDToMID(bid))
	}

	for _, tc := range []struct {
		raw     string
		wantOK  bool
		wantMid string
		wantURL string
	}{
		{"https://weibo.com/detail/" + mid, true, mid, "https://weibo.com/detail/" + mid},
		{"https://m.weibo.cn/status/" + bid, true, mid, "https://weibo.com/detail/" + mid},
		{"https://www.weibo.com/123456/" + bid, true, mid, "https://weibo.com/detail/" + mid},
		{"https://t.cn/A6AbCdEf", true, "", "https://t.cn/A6AbCdEf"},
		{"https://evil.example.com/detail/" + mid, false, "", ""},
		{"http://weibo.com:8080/detail/" + mid, false, "", ""},
		{"https://user:pass@weibo.com/detail/" + mid, false, "", ""},
	} {
		got, ok := postTarget(tc.raw)
		if ok != tc.wantOK || (ok && (got.Mid != tc.wantMid || got.URL != tc.wantURL)) {
			t.Errorf("postTarget(%q) = (%+v, %v), want (%q, %q, %v)", tc.raw, got, ok, tc.wantMid, tc.wantURL, tc.wantOK)
		}
	}
}

func TestStatusBodyCompletenessAndQuotedPost(t *testing.T) {
	full := statusBody(object{
		"idstr":      "1234567890",
		"text_raw":   "Short body",
		"isLongText": true,
		"longText":   object{"longTextContent": "Expanded full post body"},
		"user":       object{"screen_name": "Alice"},
		"retweeted_status": object{
			"idstr":    "987654321",
			"text_raw": "Quoted complete text",
		},
	}, "", 0)
	if full == nil || full["complete"] != true || full["text"] != "Expanded full post body" || full["author"] != "Alice" {
		t.Fatalf("unexpected complete statusBody: %+v", full)
	}
	q := obj(full["quotedPost"])
	if q == nil || q["id"] != "987654321" || q["complete"] != true {
		t.Fatalf("unexpected quotedPost: %+v", q)
	}

	truncated := statusBody(object{
		"idstr":      "1234567890",
		"text_raw":   "Part... 展开全文",
		"isLongText": true,
	}, "", 0)
	if truncated == nil || truncated["complete"] != false {
		t.Fatalf("expected truncated statusBody complete=false, got %+v", truncated)
	}
}

func TestResolvePostTargetWithRedirects(t *testing.T) {
	mid := "5029837461529384"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/A6Step1":
			w.Header().Set("Location", "https://weibo.com/detail/"+mid)
			w.WriteHeader(http.StatusFound)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	// Route t.cn requests to local httptest server while testing target resolution logic.
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: mediaTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Hostname() == "t.cn" {
				cloned := r.Clone(r.Context())
				u := *r.URL
				u.Scheme = "http"
				u.Host = srv.Listener.Addr().String()
				cloned.URL = &u
				return http.DefaultTransport.RoundTrip(cloned)
			}
			return http.DefaultTransport.RoundTrip(r)
		}),
	}
	resolved, err := resolvePostTarget(context.Background(), "https://t.cn/A6Step1", time.Now().Add(2*time.Second), client)
	if err != nil || resolved.Mid != mid || resolved.URL != "https://weibo.com/detail/"+mid {
		t.Fatalf("resolvePostTarget failed: resolved=%+v err=%v", resolved, err)
	}
}
