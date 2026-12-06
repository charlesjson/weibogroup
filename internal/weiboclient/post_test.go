package weiboclient

import (
	"net/url"
	"testing"
	"time"
)

func TestPostBIDAndFileURL(t *testing.T) {
	mid := "5029837461529384"
	bid := PostBID(mid)
	if bid == "" || BIDToMID(bid) != mid {
		t.Fatalf("roundtrip mid=%q bid=%q back=%q", mid, bid, BIDToMID(bid))
	}
	if BIDToMID("") != "" || BIDToMID("invalid!") != "" || PostBID("notdigits") != "" {
		t.Fatal("expected invalid BID/MID conversions to return empty string")
	}
	if got := FileMSGetURL("12345"); got != "https://upload.api.weibo.com/2/mss/msget?fid=12345&source="+WeiboSource {
		t.Fatalf("FileMSGetURL = %q", got)
	}
}

func TestCookieHeaderMatching(t *testing.T) {
	future := float64(time.Now().Add(time.Hour).Unix())
	cookies := []StoredCookie{
		{Name: "root", Value: "1", Domain: ".weibo.com", Path: "/", Secure: true, Expires: future},
		{Name: "specific", Value: "2", Domain: "api.weibo.com", Path: "/chat", Expires: future},
		{Name: "expired", Value: "3", Domain: ".weibo.com", Expires: 1},
		{Name: "partition", Value: "4", Domain: ".weibo.com", PartitionKey: "x"},
		{Name: "httpOnlySec", Value: "5", Domain: ".weibo.com", Path: "/", Secure: true},
	}

	u, _ := url.Parse("https://api.weibo.com/chat/file")
	if got := CookieHeaderFor(cookies, u); got != "specific=2; root=1; httpOnlySec=5" {
		t.Fatalf("https CookieHeaderFor = %q", got)
	}
	// Caller slice order must remain intact (root before specific).
	if cookies[0].Name != "root" {
		t.Fatal("CookieHeaderFor mutated caller slice order")
	}

	httpURL, _ := url.Parse("http://api.weibo.com/chat/file")
	if got := CookieHeaderFor(cookies, httpURL); got != "specific=2" {
		t.Fatalf("http CookieHeaderFor = %q, want specific=2 only", got)
	}

	cdnURL, _ := url.Parse("https://wx1.sinaimg.cn/large/a.jpg")
	if got := CookieHeaderFor(cookies, cdnURL); got != "" {
		t.Fatalf("expected empty Cookie header for CDN, got %q", got)
	}

	raw := `[{"name":"root","value":"1","domain":".weibo.com","path":"/","secure":true},{"name":"specific","value":"2","domain":"api.weibo.com","path":"/chat"},{"name":"expired","value":"3","domain":".weibo.com","expires":1},{"name":"partition","value":"4","domain":".weibo.com","partitionKey":"x"}]`
	if got := CookieHeaderFromJSON(raw, u); got != "specific=2; root=1" {
		t.Fatalf("CookieHeaderFromJSON = %q", got)
	}
	if got := CookieHeaderFromJSON("{bad", u); got != "" {
		t.Fatalf("expected empty on malformed json, got %q", got)
	}
}
