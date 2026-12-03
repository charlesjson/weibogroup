package viewer

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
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
func legacyProxy(target *url.URL, ingress string) (http.Handler, error) {
	trusted := map[netip.Addr]bool{}
	if ingress != "" {
		for _, raw := range strings.Split(ingress, ",") {
			ip, err := netip.ParseAddr(strings.TrimSpace(raw))
			if err != nil {
				return nil, fmt.Errorf("invalid trusted ingress IP %q", raw)
			}
			trusted[ip.Unmap()] = true
		}
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.Host = p.In.Host
		p.SetXForwarded()
		peer, _, _ := net.SplitHostPort(p.In.RemoteAddr)
		ip, _ := netip.ParseAddr(peer)
		p.Out.Header.Del("X-Forwarded-Port")
		if !trusted[ip.Unmap()] {
			return
		}
		chain := strings.Split(strings.Join(p.In.Header.Values("X-Forwarded-For"), ","), ",")
		if client, err := netip.ParseAddr(strings.TrimSpace(chain[len(chain)-1])); err == nil {
			p.Out.Header.Set("X-Forwarded-For", client.String())
		}
		for _, name := range []string{"X-Forwarded-Proto", "X-Forwarded-Host", "X-Forwarded-Port"} {
			if v := p.In.Header.Get(name); v != "" {
				p.Out.Header.Set(name, v)
			}
		}
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Normalize this delimiter before the standard proxy cleans the
		// query, retaining its handling of invalid escapes and parameter limits.
		if raw := r.URL.RawQuery; strings.Contains(raw, ";") {
			r = r.Clone(r.Context())
			r.URL.RawQuery = queryData(raw)
		}
		proxy.ServeHTTP(w, r)
	}), nil
}
