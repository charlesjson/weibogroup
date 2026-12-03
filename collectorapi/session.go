package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
const passport = "https://passport.weibo.com"
const primaryURL = "https://api.weibo.com/webim/query_primary_info.json?source=209678993"
const chatURL = "https://api.weibo.com/chat"

type obj = map[string]any
type failure string

func (f failure) Error() string { return string(f) }

const (
	auth      failure = "auth"
	malformed failure = "malformed"
	network   failure = "http"
	risk      failure = "risk-control"
)

var decimal = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)

type session struct {
	client  *http.Client
	jar     *sessionJar
	uid     string
	qrid    string
	expired atomic.Bool
	live    liveStream
}

func newSession(transport http.RoundTripper, saved []StoredCookie) *session {
	jar := newJar(saved)
	client := &http.Client{Transport: transport, Jar: jar, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &session{client: client, jar: jar}
}
func (s *session) call(ctx context.Context, method, raw, body string) ([]byte, *http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, raw, strings.NewReader(body))
	if err != nil {
		return nil, nil, malformed
	}
	req.Header.Set("User-Agent", agent)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	referer := chatURL
	if req.URL.Hostname() == "weibo.com" {
		referer = "https://weibo.com/"
	}
	if req.URL.Hostname() == "passport.weibo.com" || req.URL.Hostname() == "v2.qr.weibo.cn" {
		referer = passport + "/sso/signin"
	}
	req.Header.Set("Referer", referer)
	if body != "" {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, nil, failure("timeout")
		}
		return nil, nil, network
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		// Error bodies may contain an HTML challenge or JSON error envelope.
		// Classify a bounded prefix locally; never return upstream content.
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
		return nil, resp, refusal(resp.StatusCode, b)
	}
	const limit = 8 << 20
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(b) > limit {
		return nil, resp, network
	}
	return b, resp, nil
}
func refusal(status int, body []byte) error {
	if status == 429 {
		return failure("rate-limit")
	}
	if v, e := parse(body); e == nil {
		if classified := upstreamError(object(v)); classified != nil && classified != network {
			return classified
		}
	}
	if status == 401 || status == 403 {
		if classified := identityPageError(body); classified != malformed {
			return classified
		}
		msg := strings.ToLower(string(body))
		switch {
		case strings.Contains(msg, "captcha") || strings.Contains(msg, "安全验证") || strings.Contains(msg, "visitor/visitor"):
			return risk
		case strings.Contains(msg, "rate limit") || strings.Contains(msg, "频繁"):
			return failure("rate-limit")
		case status == 401 || strings.Contains(msg, "login required") || strings.Contains(msg, "请先登录") || strings.Contains(msg, "未登录"):
			return auth
		default:
			return failure("permission")
		}
	}
	return network
}
func parse(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var v any
	if d.Decode(&v) != nil || d.Decode(new(any)) != io.EOF {
		return nil, malformed
	}
	return precise(v), nil
}
func precise(v any) any {
	switch a := v.(type) {
	case json.Number:
		if strings.ContainsAny(string(a), ".eE") {
			return a
		}
		i, e := a.Int64()
		if e != nil || i > 9007199254740991 || i < -9007199254740991 {
			return string(a)
		}
	case []any:
		for i := range a {
			a[i] = precise(a[i])
		}
	case obj:
		for k := range a {
			a[k] = precise(a[k])
		}
	}
	return v
}
func asID(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return string(x)
	}
	return ""
}
func object(v any) obj { x, _ := v.(obj); return x }

var paths = map[string]map[string]bool{
	"api.weibo.com":        {"/webim/query_primary_info.json": true, "/webim/groupchat/query_messages.json": true, "/webim/2/direct_messages/contacts.json": true, "/webim/query_group.json": true, "/2/users/show.json": true, "/2/profile/career.json": true},
	"upload.api.weibo.com": {"/2/mss/meta_query.json": true},
	"weibo.com":            {"/ajax/profile/info": true, "/ajax/profile/detail": true, "/ajax/statuses/show": true, "/ajax/statuses/longtext": true},
}

func (s *session) get(ctx context.Context, raw string) (any, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || !paths[u.Host][u.Path] {
		return nil, malformed
	}
	b, r, e := s.call(ctx, "GET", raw, "")
	if e != nil {
		return nil, e
	}
	if r.StatusCode >= 300 {
		loc, _ := r.Location()
		if loc != nil && (loc.Hostname() == "passport.weibo.com" || loc.Hostname() == "passport.weibo.cn") {
			path := strings.ToLower(loc.Path)
			switch {
			case strings.Contains(path, "visitor") || strings.Contains(path, "captcha") || strings.Contains(path, "verify"):
				return nil, risk
			case strings.Contains(path, "signin") || strings.Contains(path, "login"):
				return nil, auth
			default:
				return nil, failure("permission")
			}
		}
		return nil, network
	}
	// meta_query also serves JSONP. Accept only our fixed callback wrapper.
	if u.Host == "upload.api.weibo.com" && u.Query().Get("callback") == "weiboMeta" {
		str := strings.TrimSpace(string(b))
		if strings.HasPrefix(str, "weiboMeta(") {
			str = strings.TrimSuffix(str, ";")
			if !strings.HasSuffix(str, ")") {
				return nil, malformed
			}
			b = []byte(str[len("weiboMeta(") : len(str)-1])
		}
	}
	v, e := parse(b)
	if e != nil {
		if u.Host == "api.weibo.com" && u.Path == "/webim/query_primary_info.json" && r.StatusCode == 200 {
			return nil, identityPageError(b)
		}
		return nil, e
	}
	if err := upstreamError(object(v)); err != nil {
		// Profile endpoints use ok:0 for permanently removed users. The TypeScript
		// mapper distinguishes that response from a temporary refusal.
		if !(strings.HasPrefix(u.Path, "/ajax/profile/") && err == network) {
			return nil, err
		}
	}
	return v, nil
}

// Only identity verification may interpret an HTML login page as expiry.
func identityPageError(body []byte) error {
	if len(body) > 16<<10 {
		body = body[:16<<10]
	}
	page := strings.ToLower(strings.TrimSpace(string(body)))
	if !strings.HasPrefix(page, "<") {
		return malformed
	}
	switch {
	case strings.Contains(page, "captcha"), strings.Contains(page, "安全验证"), strings.Contains(page, "visitor/visitor"):
		return risk
	case strings.Contains(page, "login required"), strings.Contains(page, "请先登录"), strings.Contains(page, "未登录"),
		strings.Contains(page, "<title>登录 - 微博</title>"), strings.Contains(page, "<title>微博登录</title>"),
		strings.Contains(page, "passport.weibo.com/sso/signin") && (strings.Contains(page, "location.replace") || strings.Contains(page, "http-equiv=")):
		return auth
	default:
		return malformed
	}
}
func upstreamError(m obj) error {
	if m == nil {
		return nil
	}
	code := asID(m["error_code"])
	switch code {
	case "21301", "21314", "21327", "100002", "100006":
		return auth
	case "10022", "10023":
		return failure("rate-limit")
	}
	rejected := code != "" && code != "0" || m["result"] == false || m["ok"] == false || asID(m["ok"]) == "0"
	if value := m["error"]; value != nil && value != false && value != "" && asID(value) != "0" {
		rejected = true
	}
	if !rejected {
		return nil
	}
	var msg string
	for _, k := range []string{"error", "msg", "message"} {
		if t, ok := m[k].(string); ok {
			msg += " " + strings.ToLower(t)
		}
	}
	if strings.Contains(msg, "安全验证") || strings.Contains(msg, "captcha") {
		return risk
	}
	if strings.Contains(msg, "频繁") || strings.Contains(msg, "rate limit") {
		return failure("rate-limit")
	}
	if strings.Contains(msg, "登录") || strings.Contains(msg, "login") || strings.Contains(msg, "unauthorized") {
		return auth
	}
	return network
}
func (s *session) verify(ctx context.Context, expected string) (any, error) {
	v, e := s.get(ctx, primaryURL)
	if e != nil {
		return nil, e
	}
	id := asID(object(object(v)["profile"])["id"])
	if !decimal.MatchString(id) {
		return nil, malformed
	}
	if expected != "" && id != expected {
		return nil, auth
	}
	return v, nil
}
func (s *session) qr(ctx context.Context, start bool) (any, error) {
	if s.uid != "" {
		return nil, auth
	}
	route := "/sso/v2/qrcode/check"
	params := url.Values{"entry": {"weibo"}}
	if start {
		route = "/sso/v2/qrcode/image"
		params.Set("size", "180")
		s.qrid = ""
	} else {
		if s.qrid == "" {
			return nil, malformed
		}
		params.Set("qrid", s.qrid)
		params.Set("url", chatURL)
		params.Set("ver", "20250520")
	}
	b, resp, e := s.call(ctx, "GET", passport+route+"?"+params.Encode(), "")
	if e != nil {
		return nil, e
	}
	if resp.StatusCode != 200 {
		return nil, network
	}
	v, e := parse(b)
	if e != nil {
		return nil, e
	}
	body := object(v)
	data := object(body["data"])
	switch asID(body["retcode"]) {
	case "50114001":
		return obj{"state": "awaiting_scan"}, nil
	case "50114002":
		return obj{"state": "awaiting_confirm"}, nil
	case "50114003", "50114004", "50114015":
		s.qrid = ""
		return obj{"state": "expired"}, nil
	case "20000000":
	default:
		msg, _ := body["msg"].(string)
		if strings.Contains(msg, "验证") || strings.Contains(strings.ToLower(msg), "verify") {
			return nil, risk
		}
		return nil, malformed
	}
	if start {
		qrid, _ := data["qrid"].(string)
		img, _ := data["image"].(string)
		if strings.HasPrefix(img, "//") {
			img = "https:" + img
		}
		u, e := url.Parse(img)
		if e != nil || u.Scheme != "https" || u.Host != "v2.qr.weibo.cn" || u.User != nil || u.Path != "/inf/gen" || qrid == "" {
			return nil, malformed
		}
		b, r, e := s.call(ctx, "GET", u.String(), "")
		if e != nil {
			return nil, e
		}
		mime := http.DetectContentType(b)
		if r.StatusCode != 200 || len(b) > 256<<10 || mime != "image/png" && mime != "image/jpeg" && mime != "image/gif" {
			return nil, malformed
		}
		s.qrid = qrid
		return obj{"state": "awaiting_scan", "image": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b)}, nil
	}
	redirect, _ := data["url"].(string)
	s.qrid = ""
	for i := 0; i < 8; i++ {
		u, e := url.Parse(redirect)
		if e != nil || u.Scheme != "https" || u.User != nil || !loginHost(u.Host) {
			return nil, risk
		}
		_, r, e := s.call(ctx, "GET", u.String(), "")
		if e != nil {
			return nil, e
		}
		if r.StatusCode == 200 {
			break
		}
		next, e := r.Location()
		if r.StatusCode < 300 || r.StatusCode >= 400 || e != nil || i == 7 {
			return nil, risk
		}
		redirect = next.String()
	}
	primary, e := s.verify(ctx, asID(data["uid"]))
	if e != nil {
		return nil, e
	}
	s.uid = asID(object(object(primary)["profile"])["id"])
	_, cookies := s.jar.snapshot()
	return obj{"state": "confirmed", "primary": primary, "cookies": cookies}, nil
}
func loginHost(host string) bool {
	switch host {
	case "passport.weibo.com", "passport.weibo.cn", "login.sina.com.cn", "weibo.com", "www.weibo.com", "api.weibo.com":
		return true
	}
	return false
}
func timeout(ms int) time.Duration {
	if ms <= 0 || ms > 20000 {
		ms = 20000
	}
	return time.Duration(ms) * time.Millisecond
}
func seq(n int) string { return strconv.Itoa(n) }
