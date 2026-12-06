package weiboclient

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// Asset performs a single GET hop for an allowlisted Weibo media or shortlink
// host. Redirect validation and storage belong to the caller.
func (s *Session) Asset(ctx context.Context, raw string, limit int, refresh bool) (any, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || limit < 1 || limit > 5<<20 {
		return nil, ErrMalformed
	}
	host := u.Host
	short := host == "t.cn"
	if !short && !strings.HasSuffix(host, ".sinaimg.cn") && !strings.HasSuffix(host, ".weibo.com") && host != "img.t.sinajs.cn" {
		return nil, ErrMalformed
	}
	if short && (u.RawQuery != "" || len(u.Path) > 33) {
		return nil, ErrMalformed
	}
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if e != nil {
		return nil, ErrMalformed
	}
	req.Header.Set("Accept", "*/*")
	req.Header.Set("Referer", ChatURL)
	req.Header.Set("User-Agent", BrowserUserAgent())
	if refresh {
		req.Header.Set("Cache-Control", "no-cache")
	}
	res, e := s.client.Do(req)
	if e != nil {
		return nil, ErrNetwork
	}
	defer res.Body.Close()
	// A CDN may deny a single asset without expiring the authenticated chat session.
	var body []byte
	if !short && res.StatusCode >= 200 && res.StatusCode < 300 {
		if res.ContentLength > int64(limit) {
			return nil, ErrNetwork
		}
		body, e = io.ReadAll(io.LimitReader(res.Body, int64(limit)+1))
		if e != nil || len(body) > limit {
			return nil, ErrNetwork
		}
	}
	return Obj{
		"status":   res.StatusCode,
		"location": res.Header.Get("Location"),
		"type":     res.Header.Get("Content-Type"),
		"body":     body,
	}, nil
}
