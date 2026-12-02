package main

import (
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/publicsuffix"
)

// StoredCookie uses the existing Playwright/PG representation. A leading dot
// denotes Domain cookies; a bare hostname denotes host-only cookies.
type StoredCookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	Path     string  `json:"path"`
	Expires  float64 `json:"expires"`
	Secure   bool    `json:"secure"`
	HTTPOnly bool    `json:"httpOnly"`
	SameSite string  `json:"sameSite,omitempty"`
}
type sessionJar struct {
	mu       sync.Mutex
	jar      *cookiejar.Jar
	stored   map[string]StoredCookie
	revision uint64
}

func cookieDomain(d string) bool {
	for _, parent := range []string{"weibo.com", "weibo.cn", "sina.com.cn"} {
		if d == parent || strings.HasSuffix(d, "."+parent) {
			return true
		}
	}
	return false
}
func newJar(saved []StoredCookie) *sessionJar {
	j, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List})
	s := &sessionJar{jar: j, stored: make(map[string]StoredCookie)}
	for _, c := range saved {
		host := strings.TrimPrefix(strings.ToLower(c.Domain), ".")
		if !cookieDomain(host) || c.Name == "" || (c.Expires > 0 && c.Expires <= float64(time.Now().Unix())) {
			continue
		}
		if !strings.HasPrefix(c.Path, "/") {
			c.Path = "/"
		}
		hc := &http.Cookie{Name: c.Name, Value: c.Value, Path: c.Path, Secure: c.Secure, HttpOnly: c.HTTPOnly}
		if strings.HasPrefix(c.Domain, ".") {
			hc.Domain = host
		}
		if c.Expires > 0 {
			hc.Expires = time.Unix(int64(c.Expires), 0)
		}
		if hc.Valid() != nil {
			continue
		}
		u := &url.URL{Scheme: "https", Host: host, Path: c.Path}
		j.SetCookies(u, []*http.Cookie{hc})
		s.stored[host+"\n"+c.Path+"\n"+c.Name] = c
	}
	return s
}
func (s *sessionJar) Cookies(u *url.URL) []*http.Cookie { return s.jar.Cookies(u) }
func (s *sessionJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range cookies {
		host := strings.ToLower(u.Hostname())
		domain := strings.TrimPrefix(strings.ToLower(c.Domain), ".")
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
		expires := int64(-1)
		if !c.Expires.IsZero() {
			expires = c.Expires.Unix()
		}
		if c.MaxAge > 0 {
			expires = time.Now().Unix() + int64(c.MaxAge)
		}
		s.jar.SetCookies(u, []*http.Cookie{c})
		if c.MaxAge < 0 || expires != -1 && expires <= time.Now().Unix() {
			delete(s.stored, key)
		} else {
			ss := map[http.SameSite]string{http.SameSiteStrictMode: "Strict", http.SameSiteLaxMode: "Lax", http.SameSiteNoneMode: "None"}[c.SameSite]
			s.stored[key] = StoredCookie{c.Name, c.Value, storedDomain, p, float64(expires), c.Secure, c.HttpOnly, ss}
		}
		s.revision++
	}
}
func (s *sessionJar) snapshot() (uint64, []StoredCookie) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := make([]StoredCookie, 0, len(s.stored))
	for _, c := range s.stored {
		if c.Expires <= 0 || c.Expires > float64(time.Now().Unix()) {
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
