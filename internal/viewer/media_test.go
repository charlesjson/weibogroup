package viewer

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

type mediaTransport func(*http.Request) (*http.Response, error)

func (f mediaTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestMediaFetchBoundaries(t *testing.T) {
	var calls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/retry":
			if calls.Load() < 3 {
				w.WriteHeader(503)
				return
			}
			w.Header().Set("Content-Type", "image/png")
			w.Write([]byte("image"))
		case "/partial":
			if r.Header.Get("Range") != "bytes=2-4" {
				t.Error("missing Range")
			}
			w.Header().Set("Content-Range", "bytes 2-4/10")
			w.Header().Set("Content-Type", "video/mp4")
			w.Write([]byte("234"))
		case "/large":
			w.Header().Set("Content-Length", "101")
			w.WriteHeader(200)
		case "/redirect":
			w.Header().Set("Location", "https://foreign.invalid/private")
			w.WriteHeader(302)
		case "/wait":
			<-r.Context().Done()
		}
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	m := newMediaProxy()
	m.client.Transport = mediaTransport(func(r *http.Request) (*http.Response, error) {
		copy := r.Clone(r.Context())
		u := *r.URL
		u.Scheme = target.Scheme
		u.Host = target.Host
		copy.URL = &u
		return http.DefaultTransport.RoundTrip(copy)
	})
	fetch := func(path string) (mediaReply, error) {
		u, _ := mediaURL("https://fixture.sinaimg.cn" + path)
		return m.fetch(context.Background(), u, "", "bytes=2-4", false, false, 100)
	}
	reply, e := fetch("/retry")
	if e != nil || string(reply.body) != "image" || calls.Load() != 3 {
		t.Fatalf("retry: %+v %v calls %d", reply, e, calls.Load())
	}
	reply, e = fetch("/partial")
	if e != nil || reply.headers["content-range"] != "bytes 2-4/10" {
		t.Fatal(reply, e)
	}
	for _, tc := range []struct{ path, code string }{{"/large", "ASSET_TOO_LARGE"}, {"/redirect", "ASSET_URL_NOT_ALLOWED"}} {
		_, e = fetch(tc.path)
		var ae apiError
		if !errors.As(e, &ae) || ae.code != tc.code {
			t.Fatal(tc, e)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	u, _ := mediaURL("https://fixture.sinaimg.cn/wait")
	_, e = m.fetch(ctx, u, "", "", false, false, 100)
	var ae apiError
	if !errors.As(e, &ae) || ae.code != "ASSET_FETCH_TIMEOUT" {
		t.Fatal(e)
	}
	if len(m.fetchSlots) != 0 {
		t.Fatal("fetch slot retained after disconnect")
	}
}
func TestMediaURLAndCookieScope(t *testing.T) {
	for _, u := range []string{"https://example.com/x", "https://sinaimg.cn/x", "https://evil.sinaimg.cn.evil/x", "https://user@a.sinaimg.cn/x", "https://a.sinaimg.cn:8443/x", "file:///tmp/x"} {
		if _, e := mediaURL(u); e == nil {
			t.Fatal(u)
		}
	}
	u, e := mediaURL("http://a.sinaimg.cn/x")
	if e != nil || u.Scheme != "https" {
		t.Fatal(u, e)
	}
	raw := `[{"name":"root","value":"1","domain":".weibo.com","path":"/","secure":true},{"name":"specific","value":"2","domain":"api.weibo.com","path":"/chat"},{"name":"expired","value":"3","domain":".weibo.com","expires":1},{"name":"partition","value":"4","domain":".weibo.com","partitionKey":"x"}]`
	u, _ = url.Parse("https://api.weibo.com/chat/file")
	if got := mediaCookies(raw, u); got != "specific=2; root=1" {
		t.Fatal(got)
	}
	u, _ = url.Parse("https://a.sinaimg.cn/chat")
	if mediaCookies(raw, u) != "" {
		t.Fatal("cookie leaked to CDN")
	}
}
func TestMediaTranscodeTimeoutAndRelease(t *testing.T) {
	m := newMediaProxy()
	if _, err := m.transcode(context.Background(), []byte("not amr")); err == nil {
		t.Fatal("accepted non-AMR")
	}
	path := filepath.Join(t.TempDir(), "ffmpeg")
	if e := os.WriteFile(path, []byte("#!/bin/sh\nexec /bin/sleep 10\n"), 0700); e != nil {
		t.Fatal(e)
	}
	m.ffmpeg = path
	m.transcodeTimeout = 40 * time.Millisecond
	for i := 0; i < 3; i++ {
		_, err := m.transcode(context.Background(), []byte("#!AMR\n"))
		var ae apiError
		if !errors.As(err, &ae) || ae.code != "ASSET_TRANSCODE_TIMEOUT" {
			t.Fatal(err)
		}
		if len(m.transcodeSlots) != 0 {
			t.Fatal("slot retained")
		}
	}
	m.ffmpeg = "ffmpeg"
	m.transcodeTimeout = 5 * time.Second
	// AMR-NB 4.75 kbit/s silence frames. This invokes the installed ffmpeg, not a fake runner.
	input := append([]byte("#!AMR\n"), bytes.Repeat(append([]byte{4}, make([]byte, 12)...), 50)...)
	output, err := m.transcode(context.Background(), input)
	if err != nil || len(output) == 0 {
		t.Fatalf("real ffmpeg: %v, bytes %d", err, len(output))
	}
}
