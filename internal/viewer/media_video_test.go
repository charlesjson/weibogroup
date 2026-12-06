package viewer

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
)

func TestParsePlayInfoQualityAndNormalization(t *testing.T) {
	base, _ := url.Parse("https://h5.video.weibo.com/api/component")
	raw := jsonBytes(object{
		"code": "100000",
		"data": object{
			"Component_Play_Playinfo": object{
				"title":       "测试视频标题",
				"duration":    12.5,
				"cover_image": "//wx2.sinaimg.cn/orj360/cover.jpg",
				"urls": object{
					"高清 480P":  "//f.video.weibocdn.com/480.mp4",
					"超清 720P":  "https://f.video.weibocdn.com/720.mp4",
					"蓝光 1080P": "http://f.video.weibocdn.com/1080.mp4",
				},
			},
		},
	})
	out, ok := parsePlayInfo(raw, base)
	if !ok {
		t.Fatal("expected parsePlayInfo to succeed")
	}
	if out["videoUrl"] != "https://f.video.weibocdn.com/1080.mp4" {
		t.Fatalf("expected 1080p stream upgraded to https, got %v", out["videoUrl"])
	}
	if out["thumbnailUrl"] != "https://wx2.sinaimg.cn/orj360/cover.jpg" {
		t.Fatalf("expected normalized cover URL, got %v", out["thumbnailUrl"])
	}
	if out["title"] != "测试视频标题" || out["durationSeconds"] != 12.5 {
		t.Fatalf("unexpected metadata: %+v", out)
	}
	if _, ok := parsePlayInfo([]byte(`{"code":"100001"}`), base); ok {
		t.Fatal("expected non-100000 code to fail")
	}
}

func TestResolveVideoByIDH5Fallback(t *testing.T) {
	const oid = "1034:5000123456789012"
	var tvCalls, h5Calls atomic.Int32
	var failTV atomic.Bool

	tvSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tvCalls.Add(1)
		if r.Method != "POST" || r.Header.Get("Cookie") == "" {
			t.Errorf("unexpected TV request: method=%s cookie=%q", r.Method, r.Header.Get("Cookie"))
		}
		if failTV.Load() {
			w.WriteHeader(500)
			return
		}
		w.Write(jsonBytes(object{
			"code": "100000",
			"data": object{
				"Component_Play_Playinfo": object{
					"urls": object{"超清 720P": "https://f.video.weibocdn.com/tv720.mp4"},
				},
			},
		}))
	}))
	defer tvSrv.Close()

	h5Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h5Calls.Add(1)
		if r.Method != "GET" {
			t.Errorf("expected GET on H5 fallback, got %s", r.Method)
		}
		if got := r.Header.Get("Cookie"); got != "" {
			t.Errorf("expected no Cookie header on H5 fallback, got %q", got)
		}
		if got := r.Header.Get("Referer"); got != "https://h5.video.weibo.com/" {
			t.Errorf("unexpected H5 Referer: %q", got)
		}
		if got := r.URL.Query().Get("page"); got != "/show/"+oid {
			t.Errorf("unexpected H5 page param: %q", got)
		}
		var dataParam map[string]any
		if err := json.Unmarshal([]byte(r.URL.Query().Get("data")), &dataParam); err != nil {
			t.Errorf("invalid data query JSON: %v", err)
		}
		w.Write(jsonBytes(object{
			"code": "100000",
			"data": object{
				"Component_Play_Playinfo": object{
					"title":       "免登录视频",
					"cover_image": "//wx1.sinaimg.cn/thumb.jpg",
					"urls":        object{"标清 480P": "https://f.video.weibocdn.com/h5_480.mp4"},
				},
			},
		}))
	}))
	defer h5Srv.Close()

	origTV, origH5 := videoTVEndpoint, videoH5Endpoint
	videoTVEndpoint, videoH5Endpoint = tvSrv.URL, h5Srv.URL
	defer func() {
		videoTVEndpoint, videoH5Endpoint = origTV, origH5
	}()

	client := &http.Client{}
	ctx := context.Background()

	// 1. Authenticated TV endpoint succeeds -> H5 not called.
	out, err := resolveVideoByID(ctx, client, oid, "SUB=test")
	if err != nil {
		t.Fatalf("TV success failed: %v", err)
	}
	if out["videoUrl"] != "https://f.video.weibocdn.com/tv720.mp4" {
		t.Fatalf("unexpected TV videoUrl: %v", out["videoUrl"])
	}
	if tvCalls.Load() != 1 || h5Calls.Load() != 0 {
		t.Fatalf("unexpected call counts after TV success: tv=%d h5=%d", tvCalls.Load(), h5Calls.Load())
	}

	// 2. Authenticated TV fails -> falls back to login-free H5 endpoint.
	failTV.Store(true)
	out, err = resolveVideoByID(ctx, client, oid, "SUB=test")
	if err != nil {
		t.Fatalf("TV->H5 fallback failed: %v", err)
	}
	if out["videoUrl"] != "https://f.video.weibocdn.com/h5_480.mp4" {
		t.Fatalf("unexpected H5 fallback videoUrl: %v", out["videoUrl"])
	}
	if tvCalls.Load() != 2 || h5Calls.Load() != 1 {
		t.Fatalf("unexpected call counts after fallback: tv=%d h5=%d", tvCalls.Load(), h5Calls.Load())
	}

	// 3. No cookies saved -> skips TV endpoint and goes straight to login-free H5.
	out, err = resolveVideoByID(ctx, client, oid, "")
	if err != nil {
		t.Fatalf("cookie-less H5 resolution failed: %v", err)
	}
	if out["videoUrl"] != "https://f.video.weibocdn.com/h5_480.mp4" {
		t.Fatalf("unexpected H5 videoUrl: %v", out["videoUrl"])
	}
	if tvCalls.Load() != 2 || h5Calls.Load() != 2 {
		t.Fatalf("expected TV to be skipped without cookie: tv=%d h5=%d", tvCalls.Load(), h5Calls.Load())
	}
}
