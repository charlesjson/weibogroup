package weiboclient

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/publicsuffix"
)

// StoredCookie uses the existing Playwright/PG representation. A leading dot
// denotes Domain cookies; a bare hostname denotes host-only cookies.
type StoredCookie struct {
	Name         string  `json:"name"`
	Value        string  `json:"value"`
	Domain       string  `json:"domain"`
	Path         string  `json:"path"`
	Expires      float64 `json:"expires"`
	Secure       bool    `json:"secure"`
	HTTPOnly     bool    `json:"httpOnly"`
	SameSite     string  `json:"sameSite,omitempty"`
	PartitionKey any     `json:"partitionKey,omitempty"`
}

// CookieDiff reports non-sensitive cookie metadata changes after a transaction.
// Entries use "name@domain" labels and never contain cookie values.
type CookieDiff struct {
	Added    []string `json:"added,omitempty"`
	Changed  []string `json:"changed,omitempty"`
	Removed  []string `json:"removed,omitempty"`
	Extended []string `json:"extended,omitempty"`
}

// SessionJar wraps an HTTP cookie jar scoped strictly to Weibo/Sina domains
// while retaining metadata required by PostgreSQL session persistence.
type SessionJar struct {
	mu       sync.Mutex
	jar      *cookiejar.Jar
	stored   map[string]StoredCookie
	revision uint64
}

func trimCookieDomain(d string) string {
	return strings.TrimPrefix(strings.ToLower(d), ".")
}

func parseSameSite(s string) http.SameSite {
	switch s {
	case "Strict":
		return http.SameSiteStrictMode
	case "Lax":
		return http.SameSiteLaxMode
	case "None":
		return http.SameSiteNoneMode
	default:
		return 0
	}
}

func formatSameSite(s http.SameSite) string {
	switch s {
	case http.SameSiteStrictMode:
		return "Strict"
	case http.SameSiteLaxMode:
		return "Lax"
	case http.SameSiteNoneMode:
		return "None"
	default:
		return ""
	}
}

func cookieDomain(d string) bool {
	for _, parent := range []string{"weibo.com", "weibo.cn", "sina.com.cn"} {
		if d == parent || strings.HasSuffix(d, "."+parent) {
			return true
		}
	}
	return false
}

func toHTTPCookie(c StoredCookie) (*http.Cookie, string, bool) {
	host := trimCookieDomain(c.Domain)
	if !cookieDomain(host) || c.Name == "" || (c.Expires > 0 && c.Expires <= float64(time.Now().Unix())) {
		return nil, "", false
	}
	path := c.Path
	if !strings.HasPrefix(path, "/") {
		path = "/"
	}
	hc := &http.Cookie{
		Name:     c.Name,
		Value:    c.Value,
		Path:     path,
		Secure:   c.Secure,
		HttpOnly: c.HTTPOnly,
		SameSite: parseSameSite(c.SameSite),
	}
	if strings.HasPrefix(c.Domain, ".") {
		hc.Domain = host
	}
	if c.Expires > 0 {
		hc.Expires = time.Unix(int64(c.Expires), 0)
	}
	if hc.Valid() != nil {
		return nil, "", false
	}
	c.Path = path
	return hc, host, true
}

// NewJar builds a scoped SessionJar from persisted StoredCookie entries.
func NewJar(saved []StoredCookie) *SessionJar {
	j, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List})
	s := &SessionJar{jar: j, stored: make(map[string]StoredCookie)}
	for _, c := range saved {
		hc, host, ok := toHTTPCookie(c)
		if !ok {
			continue
		}
		if !strings.HasPrefix(c.Path, "/") {
			c.Path = "/"
		}
		u := &url.URL{Scheme: "https", Host: host, Path: c.Path}
		j.SetCookies(u, []*http.Cookie{hc})
		s.stored[host+"\n"+c.Path+"\n"+c.Name] = c
	}
	return s
}

// Cookies implements http.CookieJar.
func (s *SessionJar) Cookies(u *url.URL) []*http.Cookie { return s.jar.Cookies(u) }

var extraCookieExpiresLayouts = []string{
	"Monday, 02-Jan-2006 15:04:05 MST",
	"Monday, 02-Jan-2006 15:04:05 -0700",
	"Monday, 02 Jan 2006 15:04:05 MST",
	time.RFC1123,
	time.RFC1123Z,
	time.RFC850,
	time.ANSIC,
}

func parseCookieExpires(c *http.Cookie) int64 {
	if c.MaxAge > 0 {
		return time.Now().Unix() + int64(c.MaxAge)
	}
	if !c.Expires.IsZero() {
		return c.Expires.Unix()
	}
	if raw := strings.TrimSpace(c.RawExpires); raw != "" {
		for _, layout := range extraCookieExpiresLayouts {
			if t, err := time.Parse(layout, raw); err == nil {
				return t.Unix()
			}
		}
	}
	return -1
}

// SetCookies implements http.CookieJar, filtering out third-party domains and
// partitioned cookies while advancing the jar revision on each update.
func (s *SessionJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range cookies {
		host := strings.ToLower(u.Hostname())
		domain := trimCookieDomain(c.Domain)
		if domain != "" && domain != host && !strings.HasSuffix(host, "."+domain) {
			continue
		}
		storedDomain := host
		if domain != "" {
			storedDomain = "." + domain
			host = domain
		}
		if !cookieDomain(host) || c.Partitioned || c.Valid() != nil {
			continue
		}
		p := c.Path
		if !strings.HasPrefix(p, "/") {
			p = "/"
			if i := strings.LastIndex(u.Path, "/"); i > 0 {
				p = u.Path[:i]
			}
		}
		key := host + "\n" + p + "\n" + c.Name
		expires := parseCookieExpires(c)
		jarCookie := c
		if c.Expires.IsZero() && c.MaxAge == 0 && expires > 0 {
			cc := *c
			cc.Expires = time.Unix(expires, 0)
			jarCookie = &cc
		}
		s.jar.SetCookies(u, []*http.Cookie{jarCookie})
		if c.MaxAge < 0 || (expires != -1 && expires <= time.Now().Unix()) {
			delete(s.stored, key)
		} else {
			s.stored[key] = StoredCookie{
				Name:     c.Name,
				Value:    c.Value,
				Domain:   storedDomain,
				Path:     p,
				Expires:  float64(expires),
				Secure:   c.Secure,
				HTTPOnly: c.HttpOnly,
				SameSite: formatSameSite(c.SameSite),
			}
		}
		s.revision++
	}
}

// Snapshot returns the current jar revision and a deterministic list of valid cookies.
func (s *SessionJar) Snapshot() (uint64, []StoredCookie) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := float64(time.Now().Unix())
	list := make([]StoredCookie, 0, len(s.stored))
	for _, c := range s.stored {
		if c.Expires <= 0 || c.Expires > now {
			list = append(list, c)
		}
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.Domain != b.Domain {
			return a.Domain < b.Domain
		}
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		return a.Name < b.Name
	})
	return s.revision, list
}

// cloneWithBaseline returns an isolated copy of this jar along with the exact
// baseline map captured at clone time for transactional delta commits.
func (s *SessionJar) cloneWithBaseline() (*SessionJar, map[string]StoredCookie) {
	s.mu.Lock()
	baseline := maps.Clone(s.stored)
	now := float64(time.Now().Unix())
	saved := make([]StoredCookie, 0, len(s.stored))
	for k, c := range s.stored {
		if c.Expires > 0 && c.Expires <= now {
			delete(baseline, k)
			continue
		}
		saved = append(saved, c)
	}
	s.mu.Unlock()
	return NewJar(saved), baseline
}

// Clone returns an independent SessionJar initialized with all unexpired cookies.
func (s *SessionJar) Clone() *SessionJar {
	cloned, _ := s.cloneWithBaseline()
	return cloned
}

// applyStagedDelta commits cookies modified in staged (relative to baseline)
// into this live SessionJar, preserving concurrent updates to unrelated keys.
func (s *SessionJar) applyStagedDelta(baseline map[string]StoredCookie, staged *SessionJar) (CookieDiff, bool) {
	staged.mu.Lock()
	stagedMap := maps.Clone(staged.stored)
	staged.mu.Unlock()

	s.mu.Lock()
	defer s.mu.Unlock()

	var diff CookieDiff
	mutated := false

	// Sort keys for deterministic diff ordering.
	stagedKeys := make([]string, 0, len(stagedMap))
	for k := range stagedMap {
		stagedKeys = append(stagedKeys, k)
	}
	sort.Strings(stagedKeys)

	for _, k := range stagedKeys {
		next := stagedMap[k]
		base, hadBase := baseline[k]
		if hadBase && base.Value == next.Value && int64(base.Expires) == int64(next.Expires) && base.Domain == next.Domain {
			continue
		}
		hc, host, ok := toHTTPCookie(next)
		if !ok {
			continue
		}
		u := &url.URL{Scheme: "https", Host: host, Path: next.Path}
		prevLive, hadLive := s.stored[k]
		label := next.Name + "@" + next.Domain
		s.jar.SetCookies(u, []*http.Cookie{hc})
		s.stored[k] = next
		mutated = true
		switch {
		case !hadLive:
			diff.Added = append(diff.Added, label)
		case prevLive.Value != next.Value:
			diff.Changed = append(diff.Changed, label)
		case int64(prevLive.Expires) != int64(next.Expires):
			diff.Extended = append(diff.Extended, label)
		}
	}

	baseKeys := make([]string, 0, len(baseline))
	for k := range baseline {
		baseKeys = append(baseKeys, k)
	}
	sort.Strings(baseKeys)

	for _, k := range baseKeys {
		if _, ok := stagedMap[k]; ok {
			continue
		}
		old := baseline[k]
		live, hasLive := s.stored[k]
		if !hasLive || live.Value != old.Value {
			continue
		}
		host := trimCookieDomain(old.Domain)
		u := &url.URL{Scheme: "https", Host: host, Path: old.Path}
		del := &http.Cookie{Name: old.Name, Path: old.Path, MaxAge: -1}
		if strings.HasPrefix(old.Domain, ".") {
			del.Domain = host
		}
		s.jar.SetCookies(u, []*http.Cookie{del})
		delete(s.stored, k)
		diff.Removed = append(diff.Removed, old.Name+"@"+old.Domain)
		mutated = true
	}

	if mutated {
		s.revision++
	}
	return diff, mutated
}

// WbpsessExpiresAt returns the Unix expiration timestamp of WBPSESS@weibo.com,
// or 0 if not present or session-scoped.
func (s *SessionJar) WbpsessExpiresAt() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.stored {
		if c.Name == "WBPSESS" && trimCookieDomain(c.Domain) == "weibo.com" {
			if c.Expires > 0 {
				return int64(c.Expires)
			}
			return 0
		}
	}
	return 0
}

func isCookieUnexpiredAt(c StoredCookie, now float64) bool {
	return c.Expires <= 0 || c.Expires > now
}

// HasSSOCookies reports whether the jar holds unexpired Sina SSO credentials
// (ALC on login.sina.com.cn or SUB on sina.com.cn) capable of silently renewing
// expired weibo.com SUB/SUBP cookies.
func (s *SessionJar) HasSSOCookies() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := float64(time.Now().Unix())
	for _, c := range s.stored {
		if !isCookieUnexpiredAt(c, now) || c.Value == "" {
			continue
		}
		dom := trimCookieDomain(c.Domain)
		if (c.Name == "ALC" && dom == "login.sina.com.cn") || (c.Name == "SUB" && dom == "sina.com.cn") {
			return true
		}
	}
	return false
}

// SinaSubpExpiresAt returns the Unix expiration timestamp of SUBP@sina.com.cn,
// or 0 if not present, expired, or session-scoped.
func (s *SessionJar) SinaSubpExpiresAt() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := float64(time.Now().Unix())
	for _, c := range s.stored {
		if c.Name == "SUBP" && trimCookieDomain(c.Domain) == "sina.com.cn" && c.Expires > now {
			return int64(c.Expires)
		}
	}
	return 0
}

// WeiboAlfExpiresAt returns the Unix expiration timestamp of ALF@weibo.com
// (falling back to ALF@sina.com.cn or ALF's Unix-epoch value when stored as a
// session cookie due to non-standard Expires headers), or 0 if unavailable.
func (s *SessionJar) WeiboAlfExpiresAt() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := float64(time.Now().Unix())
	var fallback int64
	for _, c := range s.stored {
		dom := trimCookieDomain(c.Domain)
		if c.Name != "ALF" || (dom != "weibo.com" && dom != "sina.com.cn") {
			continue
		}
		if c.Expires > now {
			if dom == "weibo.com" {
				return int64(c.Expires)
			}
			fallback = int64(c.Expires)
			continue
		}
		if c.Expires <= 0 && fallback == 0 {
			if parsed, err := strconv.ParseInt(strings.TrimSpace(c.Value), 10, 64); err == nil && parsed > int64(now) {
				fallback = parsed
			}
		}
	}
	return fallback
}

// ShouldProactivelyRenewSSO reports whether periodic refresh should proactively
// run the Sina SSO gateway renewal before the 7-day SUB/SUBP window lapses.
func (s *SessionJar) ShouldProactivelyRenewSSO(now time.Time) bool {
	if !s.HasSSOCookies() {
		return false
	}
	if subpExp := s.SinaSubpExpiresAt(); subpExp > 0 {
		return subpExp <= now.Add(24*time.Hour).Unix()
	}
	if alfExp := s.WeiboAlfExpiresAt(); alfExp > 0 {
		return alfExp <= now.Add(24*24*time.Hour).Unix()
	}
	return false
}

func (s *SessionJar) hasMutatedSSO(baseline map[string]StoredCookie) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, c := range s.stored {
		dom := trimCookieDomain(c.Domain)
		isSSOKey := (c.Name == "ALC" && dom == "login.sina.com.cn") ||
			(c.Name == "SUB" && (dom == "sina.com.cn" || dom == "weibo.com"))
		if !isSSOKey {
			continue
		}
		base, ok := baseline[k]
		if !ok || base.Value != c.Value {
			return true
		}
	}
	return false
}

// CookieHeaderFor builds a Cookie request header for target from stored cookies,
// respecting host/domain matching, expiration, Secure flag, partition keys, and
// longest-path ordering without mutating the input slice.
func CookieHeaderFor(cookies []StoredCookie, target *url.URL) string {
	if target == nil || len(cookies) == 0 {
		return ""
	}
	ordered := make([]StoredCookie, len(cookies))
	copy(ordered, cookies)
	sort.SliceStable(ordered, func(i, j int) bool {
		pi, pj := ordered[i].Path, ordered[j].Path
		if pi == "" {
			pi = "/"
		}
		if pj == "" {
			pj = "/"
		}
		return len(pi) > len(pj)
	})
	now := float64(time.Now().Unix())
	host := strings.ToLower(target.Hostname())
	reqPath := target.Path
	if reqPath == "" {
		reqPath = "/"
	}
	var parts []string
	for _, c := range ordered {
		if c.PartitionKey != nil || c.Name == "" || c.Domain == "" {
			continue
		}
		if c.Expires > 0 && c.Expires < now {
			continue
		}
		if c.Secure && target.Scheme != "https" {
			continue
		}
		domain := strings.ToLower(strings.TrimPrefix(c.Domain, "."))
		if domain == "" || (host != domain && !(strings.HasPrefix(c.Domain, ".") && strings.HasSuffix(host, "."+domain))) {
			continue
		}
		cPath := c.Path
		if cPath == "" {
			cPath = "/"
		}
		if reqPath != cPath && !strings.HasPrefix(reqPath, strings.TrimSuffix(cPath, "/")+"/") {
			continue
		}
		parts = append(parts, c.Name+"="+c.Value)
	}
	return strings.Join(parts, "; ")
}

// CookieHeaderFromJSON parses a serialized StoredCookie array and returns CookieHeaderFor.
func CookieHeaderFromJSON(raw string, target *url.URL) string {
	if raw == "" || target == nil {
		return ""
	}
	var cookies []StoredCookie
	if json.Unmarshal([]byte(raw), &cookies) != nil {
		return ""
	}
	return CookieHeaderFor(cookies, target)
}
