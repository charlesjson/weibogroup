package viewer

import (
	"fmt"
	"net"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
)

// The old Viewer trusts precisely one proxy hop. Nginx appends its actual
// client to XFF. Collapse that last hop only when the immediate TCP peer is
// an explicitly configured ingress; otherwise forward the socket peer.
func legacyProxy(target *url.URL, ingress string) (*httputil.ReverseProxy, error) {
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
	return &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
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
	}}, nil
}
