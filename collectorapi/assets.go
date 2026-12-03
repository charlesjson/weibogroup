package main

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// A single GET hop. The TypeScript cache owns redirect validation, content
// classification and storage. The jar computes the credentials for each hop.
func (s *session) asset(ctx context.Context, raw string, limit int, refresh bool) (any, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || limit < 1 || limit > 5<<20 {
		return nil, malformed
	}
	host := u.Host
	short := host == "t.cn"
	if !short && !strings.HasSuffix(host, ".sinaimg.cn") && !strings.HasSuffix(host, ".weibo.com") && host != "img.t.sinajs.cn" {
		return nil, malformed
	}
	if short && (u.RawQuery != "" || len(u.Path) > 33) {
		return nil, malformed
	}
	req, e := http.NewRequestWithContext(ctx, "GET", raw, nil)
	if e != nil {
		return nil, malformed
	}
	req.Header.Set("Accept", "*/*")
	req.Header.Set("Referer", chatURL)
	req.Header.Set("User-Agent", agent)
	if refresh {
		req.Header.Set("Cache-Control", "no-cache")
	}
	res, e := s.client.Do(req)
	if e != nil {
		return nil, network
	}
	defer res.Body.Close()
	// A CDN may deny a single asset without expiring the authenticated chat session.
	var body []byte
	if !short && res.StatusCode >= 200 && res.StatusCode < 300 {
		if res.ContentLength > int64(limit) {
			return nil, failure("http")
		}
		body, e = io.ReadAll(io.LimitReader(res.Body, int64(limit)+1))
		if e != nil || len(body) > limit {
			return nil, network
		}
	}
	return obj{"status": res.StatusCode, "location": res.Header.Get("Location"), "type": res.Header.Get("Content-Type"), "body": body}, nil
}
