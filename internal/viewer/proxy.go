package viewer

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

func queryData(raw string) string { return strings.ReplaceAll(raw, ";", "%3B") }

func viewerQuery(u *url.URL) url.Values {
	values, _ := url.ParseQuery(queryData(u.RawQuery))
	return values
}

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
