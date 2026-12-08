package weiboclient

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const (
	defaultBrowserAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
	PassportOrigin      = "https://passport.weibo.com"
	PrimaryInfoURL      = "https://api.weibo.com/webim/query_primary_info.json?source=209678993"
	ChatURL             = "https://api.weibo.com/chat"
	WeiboSource         = "209678993"
)

// BrowserUserAgent returns the configured Weibo client User-Agent string.
func BrowserUserAgent() string {
	if ua := strings.TrimSpace(os.Getenv("WEIBO_BROWSER_USER_AGENT")); ua != "" {
		return ua
	}
	return defaultBrowserAgent
}

// Obj is a generic JSON object alias matching collectorapi wire encoding.
type Obj = map[string]any

// Failure classifies upstream/session failures identically to TypeScript's WeiboApiErrorCode.
type Failure string

func (f Failure) Error() string { return string(f) }

const (
	ErrAuth       Failure = "auth"
	ErrMalformed  Failure = "malformed"
	ErrNetwork    Failure = "http"
	ErrRisk       Failure = "risk-control"
	ErrRateLimit  Failure = "rate-limit"
	ErrPermission Failure = "permission"
	ErrTimeout    Failure = "timeout"
)

// DecimalID matches positive base-10 numeric Weibo IDs.
var DecimalID = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)

// Session encapsulates an authenticated (or QR-onboarding) Weibo HTTP & WebIM client.
type Session struct {
	client    *http.Client
	jar       *SessionJar
	uid       string
	qrid      string
	expired   atomic.Bool
	live      liveStream
	refreshMu sync.Mutex
}

// NewWeiboHTTPTransport returns an HTTP/1.1 + TLS 1.2 transport configured for
// Weibo's SHANHAI-SERVER endpoints, avoiding HTTP/2 connection-reuse and TLS 1.3
// bad record MAC failures while preserving browser headers.
func NewWeiboHTTPTransport() *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.ForceAttemptHTTP2 = false
	tr.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
	tr.TLSClientConfig = &tls.Config{
		MinVersion: tls.VersionTLS12,
		MaxVersion: tls.VersionTLS12,
	}
	return tr
}

// NewSession constructs a Session using optional custom RoundTripper and persisted cookies.
func NewSession(transport http.RoundTripper, saved []StoredCookie) *Session {
	if transport == nil {
		transport = NewWeiboHTTPTransport()
	}
	jar := NewJar(saved)
	client := &http.Client{
		Transport: transport,
		Jar:       jar,
		Timeout:   20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return &Session{client: client, jar: jar}
}

func (s *Session) UID() string       { return s.uid }
func (s *Session) SetUID(uid string) { s.uid = uid }
func (s *Session) QRID() string      { return s.qrid }
func (s *Session) Jar() *SessionJar  { return s.jar }
func (s *Session) Expired() bool     { return s.expired.Load() }
func (s *Session) MarkExpired()      { s.expired.Store(true) }
func (s *Session) CloseLive()        { s.live.closeTransport() }
func (s *Session) SetDialer(d *websocket.Dialer) {
	s.live.dialer = d
}

// Restore loads saved cookies for uid and verifies identity via query_primary_info.
func (s *Session) Restore(ctx context.Context, uid string, cookies []StoredCookie) (any, error) {
	if !DecimalID.MatchString(uid) {
		return nil, ErrMalformed
	}
	s.jar = NewJar(cookies)
	s.client.Jar = s.jar
	result, err := s.Verify(ctx, uid)
	if err != nil {
		if (errors.Is(err, ErrAuth) || errors.Is(err, ErrMalformed)) && s.jar.HasSSOCookies() {
			s.uid = uid
			res, rerr := s.Refresh(ctx, RefreshOptions{Mode: RefreshRecovery})
			if rerr == nil && res != nil && res.Primary != nil {
				return res.Primary, nil
			}
			s.uid = ""
			if rerr != nil {
				return nil, rerr
			}
		}
		return nil, err
	}
	s.uid = uid
	return result, nil
}

// Call executes an authenticated Weibo API request without following redirects.
func (s *Session) Call(ctx context.Context, method, raw, body string) ([]byte, *http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, raw, strings.NewReader(body))
	if err != nil {
		return nil, nil, ErrMalformed
	}
	req.Header.Set("User-Agent", BrowserUserAgent())
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	referer := ChatURL
	if req.URL.Hostname() == "weibo.com" {
		referer = "https://weibo.com/"
	}
	if req.URL.Hostname() == "passport.weibo.com" || req.URL.Hostname() == "v2.qr.weibo.cn" {
		referer = PassportOrigin + "/sso/signin"
	}
	req.Header.Set("Referer", referer)
	if method == http.MethodPost && req.URL.Hostname() == "api.weibo.com" {
		req.Header.Set("Origin", "https://api.weibo.com")
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, nil, ErrTimeout
		}
		return nil, nil, ErrNetwork
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		// Error bodies may contain an HTML challenge or JSON error envelope.
		// Classify a bounded prefix locally; never return upstream content.
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
		return nil, resp, Refusal(resp.StatusCode, b)
	}
	const limit = 8 << 20
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(b) > limit {
		return nil, resp, ErrNetwork
	}
	return b, resp, nil
}

// Refusal maps non-2xx HTTP responses into typed Failures.
func Refusal(status int, body []byte) error {
	if status == 429 {
		return ErrRateLimit
	}
	if v, e := ParseJSON(body); e == nil {
		if classified := UpstreamError(Object(v)); classified != nil && classified != ErrNetwork {
			return classified
		}
	}
	if status == 401 || status == 403 {
		if classified := IdentityPageError(body); classified != ErrMalformed {
			return classified
		}
		msg := strings.ToLower(string(body))
		switch {
		case strings.Contains(msg, "captcha") || strings.Contains(msg, "安全验证") || strings.Contains(msg, "visitor/visitor"):
			return ErrRisk
		case strings.Contains(msg, "rate limit") || strings.Contains(msg, "频繁"):
			return ErrRateLimit
		case status == 401 || strings.Contains(msg, "login required") || strings.Contains(msg, "请先登录") || strings.Contains(msg, "未登录"):
			return ErrAuth
		default:
			return ErrPermission
		}
	}
	return ErrNetwork
}

// ParseJSON decodes single-document JSON while preserving >53-bit integer IDs as strings.
func ParseJSON(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var v any
	if d.Decode(&v) != nil || d.Decode(new(any)) != io.EOF {
		return nil, ErrMalformed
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
	case Obj:
		for k := range a {
			a[k] = precise(a[k])
		}
	}
	return v
}

// AsID converts JSON string or Number IDs to strings.
func AsID(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return string(x)
	}
	return ""
}

// Object casts v to a JSON map when applicable.
func Object(v any) Obj { x, _ := v.(Obj); return x }

var allowedAPIPaths = map[string]map[string]bool{
	"api.weibo.com": {
		"/webim/query_primary_info.json":                    true,
		"/webim/groupchat/query_messages.json":              true,
		"/webim/groupchat/query_join_groups.json":           true,
		"/webim/2/direct_messages/contacts.json":            true,
		"/webim/2/direct_messages/conversation.json":        true,
		"/webim/2/direct_messages/public/contacts.json":     true,
		"/webim/2/direct_messages/public/conversation.json": true,
		"/webim/query_group.json":                           true,
		"/2/users/show.json":                                true,
		"/2/profile/career.json":                            true,
	},
	"upload.api.weibo.com": {
		"/2/mss/meta_query.json": true,
	},
	"weibo.com": {
		"/ajax/profile/info":      true,
		"/ajax/profile/detail":    true,
		"/ajax/statuses/show":     true,
		"/ajax/statuses/longtext": true,
	},
}

// Get fetches an allowlisted Weibo API endpoint and validates its JSON payload.
func (s *Session) Get(ctx context.Context, raw string) (any, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "https" || u.User != nil || !allowedAPIPaths[u.Host][u.Path] {
		return nil, ErrMalformed
	}
	b, r, e := s.Call(ctx, http.MethodGet, raw, "")
	if e != nil {
		return nil, e
	}
	if r.StatusCode >= 300 {
		loc, _ := r.Location()
		if loc != nil && (loc.Hostname() == "passport.weibo.com" || loc.Hostname() == "passport.weibo.cn") {
			return nil, classifyPassportRedirect(loc)
		}
		return nil, ErrNetwork
	}
	// meta_query also serves JSONP. Accept only our fixed callback wrapper.
	if u.Host == "upload.api.weibo.com" && u.Query().Get("callback") == "weiboMeta" {
		str := strings.TrimSpace(string(b))
		if strings.HasPrefix(str, "weiboMeta(") {
			str = strings.TrimSuffix(str, ";")
			if !strings.HasSuffix(str, ")") {
				return nil, ErrMalformed
			}
			b = []byte(str[len("weiboMeta(") : len(str)-1])
		}
	}
	v, e := ParseJSON(b)
	if e != nil {
		if u.Host == "api.weibo.com" && u.Path == "/webim/query_primary_info.json" && r.StatusCode == 200 {
			return nil, IdentityPageError(b)
		}
		return nil, e
	}
	if err := UpstreamError(Object(v)); err != nil {
		// Profile endpoints use ok:0 for permanently removed users. The TypeScript
		// mapper distinguishes that response from a temporary refusal.
		if !(strings.HasPrefix(u.Path, "/ajax/profile/") && err == ErrNetwork) {
			return nil, err
		}
	}
	return v, nil
}

func classifyPassportRedirect(loc *url.URL) error {
	path := strings.ToLower(loc.Path)
	switch {
	case strings.Contains(path, "visitor") || strings.Contains(path, "captcha") || strings.Contains(path, "verify"):
		return ErrRisk
	case strings.Contains(path, "signin") || strings.Contains(path, "login"):
		return ErrAuth
	default:
		return ErrPermission
	}
}

// IdentityPageError interprets HTML login/challenge pages only on identity/refresh checks.
func IdentityPageError(body []byte) error {
	if len(body) > 16<<10 {
		body = body[:16<<10]
	}
	page := strings.ToLower(strings.TrimSpace(string(body)))
	if !strings.HasPrefix(page, "<") {
		return ErrMalformed
	}
	switch {
	case strings.Contains(page, "captcha"), strings.Contains(page, "安全验证"), strings.Contains(page, "visitor/visitor"):
		return ErrRisk
	case strings.Contains(page, "login required"), strings.Contains(page, "请先登录"), strings.Contains(page, "未登录"),
		strings.Contains(page, "<title>登录 - 微博</title>"), strings.Contains(page, "<title>微博登录</title>"),
		strings.Contains(page, "passport.weibo.com/sso/signin") && (strings.Contains(page, "location.replace") || strings.Contains(page, "http-equiv=")):
		return ErrAuth
	default:
		return ErrMalformed
	}
}

// UpstreamError classifies application-level error fields inside a 200 JSON payload.
func UpstreamError(m Obj) error {
	if m == nil {
		return nil
	}
	code := AsID(m["error_code"])
	switch code {
	case "21301", "21314", "21327", "100002", "100006":
		return ErrAuth
	case "10022", "10023":
		return ErrRateLimit
	}
	rejected := code != "" && code != "0" || m["result"] == false || m["ok"] == false || AsID(m["ok"]) == "0"
	if value := m["error"]; value != nil && value != false && value != "" && AsID(value) != "0" {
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
		return ErrRisk
	}
	if strings.Contains(msg, "频繁") || strings.Contains(msg, "rate limit") {
		return ErrRateLimit
	}
	if strings.Contains(msg, "登录") || strings.Contains(msg, "login") || strings.Contains(msg, "unauthorized") {
		return ErrAuth
	}
	return ErrNetwork
}

// Verify checks primary chat identity and enforces expected UID when non-empty.
func (s *Session) Verify(ctx context.Context, expected string) (any, error) {
	v, e := s.Get(ctx, PrimaryInfoURL+"&t="+strconv.FormatInt(time.Now().UnixMilli(), 10))
	if e != nil {
		return nil, e
	}
	id := AsID(Object(Object(v)["profile"])["id"])
	if !DecimalID.MatchString(id) {
		return nil, ErrMalformed
	}
	if expected != "" && id != expected {
		return nil, ErrAuth
	}
	return v, nil
}

// QR runs qr-start (start=true) or qr-check (start=false) onboarding steps.
func (s *Session) QR(ctx context.Context, start bool) (any, error) {
	if s.uid != "" {
		return nil, ErrAuth
	}
	route := "/sso/v2/qrcode/check"
	params := url.Values{"entry": {"weibo"}}
	if start {
		route = "/sso/v2/qrcode/image"
		params.Set("size", "180")
		s.qrid = ""
	} else {
		if s.qrid == "" {
			return nil, ErrMalformed
		}
		params.Set("qrid", s.qrid)
		params.Set("url", ChatURL)
		params.Set("ver", "20250520")
	}
	b, resp, e := s.Call(ctx, http.MethodGet, PassportOrigin+route+"?"+params.Encode(), "")
	if e != nil {
		return nil, e
	}
	if resp.StatusCode != 200 {
		return nil, ErrNetwork
	}
	v, e := ParseJSON(b)
	if e != nil {
		return nil, e
	}
	body := Object(v)
	data := Object(body["data"])
	switch AsID(body["retcode"]) {
	case "50114001":
		return Obj{"state": "awaiting_scan"}, nil
	case "50114002":
		return Obj{"state": "awaiting_confirm"}, nil
	case "50114003", "50114004", "50114015":
		s.qrid = ""
		return Obj{"state": "expired"}, nil
	case "20000000":
	default:
		msg, _ := body["msg"].(string)
		if strings.Contains(msg, "验证") || strings.Contains(strings.ToLower(msg), "verify") {
			return nil, ErrRisk
		}
		return nil, ErrMalformed
	}
	if start {
		qrid, _ := data["qrid"].(string)
		img, _ := data["image"].(string)
		if strings.HasPrefix(img, "//") {
			img = "https:" + img
		}
		u, e := url.Parse(img)
		if e != nil || u.Scheme != "https" || u.Host != "v2.qr.weibo.cn" || u.User != nil || u.Path != "/inf/gen" || qrid == "" {
			return nil, ErrMalformed
		}
		b, r, e := s.Call(ctx, http.MethodGet, u.String(), "")
		if e != nil {
			return nil, e
		}
		mime := http.DetectContentType(b)
		if r.StatusCode != 200 || len(b) > 256<<10 || (mime != "image/png" && mime != "image/jpeg" && mime != "image/gif") {
			return nil, ErrMalformed
		}
		s.qrid = qrid
		return Obj{"state": "awaiting_scan", "image": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b)}, nil
	}
	redirect, _ := data["url"].(string)
	s.qrid = ""
	const maxQRHops = 10
	for i := 0; i < maxQRHops; i++ {
		u, e := url.Parse(redirect)
		if e != nil || u.Scheme != "https" || u.User != nil || !LoginHost(u.Host) {
			return nil, ErrRisk
		}
		b, r, e := s.Call(ctx, http.MethodGet, u.String(), "")
		if e != nil {
			return nil, e
		}
		if r.StatusCode == 200 {
			if isSSOHost(u.Hostname()) {
				if target := extractSSOHtmlRedirect(b); target != "" {
					next, parseErr := url.Parse(target)
					if parseErr != nil || i == maxQRHops-1 {
						return nil, ErrRisk
					}
					if !next.IsAbs() {
						next = u.ResolveReference(next)
					}
					redirect = next.String()
					continue
				}
			}
			break
		}
		next, e := r.Location()
		if r.StatusCode < 300 || r.StatusCode >= 400 || e != nil || i == maxQRHops-1 {
			return nil, ErrRisk
		}
		if !next.IsAbs() {
			next = u.ResolveReference(next)
		}
		redirect = next.String()
	}
	primary, e := s.Verify(ctx, AsID(data["uid"]))
	if e != nil {
		return nil, e
	}
	s.uid = AsID(Object(Object(primary)["profile"])["id"])
	_, cookies := s.jar.Snapshot()
	return Obj{"state": "confirmed", "primary": primary, "cookies": cookies}, nil
}

// LoginHost returns true for allowlisted Weibo/Sina authentication redirect hosts.
func LoginHost(host string) bool {
	switch strings.ToLower(host) {
	case "passport.weibo.com", "passport.weibo.cn", "login.sina.com.cn", "weibo.com", "www.weibo.com", "api.weibo.com":
		return true
	}
	return false
}

// ClampTimeout bounds caller-supplied timeouts in milliseconds to [1ms, 20000ms].
func ClampTimeout(ms int) time.Duration {
	if ms <= 0 || ms > 20000 {
		ms = 20000
	}
	return time.Duration(ms) * time.Millisecond
}

func seq(n int) string { return strconv.Itoa(n) }
