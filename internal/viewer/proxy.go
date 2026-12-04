package viewer

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"path"
	"strings"
)

// Fastify treats a literal semicolon as query data. Canonicalize it before
// net/url parses native parameters or ReverseProxy sanitizes a forwarded query.
func queryData(raw string) string { return strings.ReplaceAll(raw, ";", "%3B") }

func viewerQuery(u *url.URL) url.Values {
	values, _ := url.ParseQuery(queryData(u.RawQuery))
	return values
}

// The old Viewer trusts precisely one proxy hop. Nginx appends its actual
// client to XFF. Collapse that last hop only when the immediate TCP peer is
// an explicitly configured ingress; otherwise forward the socket peer.
type ingressPeers map[netip.Addr]bool

func parseIngress(ingress string) (ingressPeers, error) {
	trusted := ingressPeers{}
	if ingress != "" {
		for _, raw := range strings.Split(ingress, ",") {
			ip, err := netip.ParseAddr(strings.TrimSpace(raw))
			if err != nil {
				return nil, fmt.Errorf("invalid trusted ingress IP %q", raw)
			}
			trusted[ip.Unmap()] = true
		}
	}
	return trusted, nil
}
func (t ingressPeers) client(r *http.Request) (string, bool) {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip, _ := netip.ParseAddr(host)
	if !t[ip.Unmap()] {
		return host, false
	}
	chain := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	if client, err := netip.ParseAddr(strings.TrimSpace(chain[len(chain)-1])); err == nil {
		return client.String(), true
	}
	return host, true
}

// Classify the destination (including an optional upstream base path) before
// forwarding. Account IDs occupy one escaped route segment.
func legacyAccountPurge(base, request *url.URL) bool {
	p := path.Join("/", base.EscapedPath(), request.EscapedPath())
	parts := strings.Split(strings.Trim(p, "/"), "/")
	if len(parts) != 4 {
		return false
	}
	for i, want := range []string{"api", "admin", "accounts"} {
		part, err := url.PathUnescape(parts[i])
		if err != nil || part != want {
			return false
		}
	}
	return true
}

func legacyProxy(target *url.URL, ingress string) (http.Handler, error) {
	trusted, err := parseIngress(ingress)
	if err != nil {
		return nil, err
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.Host = p.In.Host
		p.SetXForwarded()
		client, confirmed := trusted.client(p.In)
		p.Out.Header.Del("X-Forwarded-Port")
		if !confirmed {
			return
		}
		p.Out.Header.Set("X-Forwarded-For", client)
		for _, name := range []string{"X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-Port"} {
			if v := p.In.Header.Get(name); v != "" {
				p.Out.Header.Set(name, v)
			}
		}
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && legacyAccountPurge(target, r.URL) {
			w.Header().Set("Cache-Control", "no-store")
			send(w, 503, object{"code": "ACCOUNT_PURGE_UNAVAILABLE", "error": "Permanent account deletion is unavailable during handback"})
			return
		}
		// Normalize this delimiter before the standard proxy cleans the
		// query, retaining its handling of invalid escapes and parameter limits.
		if raw := r.URL.RawQuery; strings.Contains(raw, ";") {
			r = r.Clone(r.Context())
			r.URL.RawQuery = queryData(raw)
		}
		proxy.ServeHTTP(w, r)
	}), nil
}
