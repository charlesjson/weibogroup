package weiboclient

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/weiboclient/certs"
)

const (
	defaultWebIMServerName = "web.im.weibo.com"
	maxAIACertBytes        = 16 << 10
	aiaCacheTTL            = 24 * time.Hour
	maxAIACacheEntries     = 16
	maxAIAURLsPerCert      = 3
)

type cachedAIACert struct {
	cert      *x509.Certificate
	fetchedAt time.Time
}

var (
	globalAIACacheMu sync.Mutex
	globalAIACache   = make(map[string]cachedAIACert)
)

func isDefaultAIAHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return h == "cacerts.digicert.com" || h == "crt.digicert.com"
}

// WebIMTLSConfig returns a TLS config for Weibo WebIM endpoints that verifies
// peer certificates against system roots + embedded certs.WebIM, and lazily
// recovers missing DigiCert AIA intermediates without ever trusting new roots.
func WebIMTLSConfig(ctx context.Context, aiaClient *http.Client) (*tls.Config, error) {
	systemRoots, err := x509.SystemCertPool()
	if err != nil || systemRoots == nil {
		return nil, ErrNetwork
	}
	return newWebIMTLSConfig(defaultWebIMServerName, systemRoots, [][]byte{certs.WebIM}, aiaClient, isDefaultAIAHost, time.Now), nil
}

func newWebIMTLSConfig(
	serverName string,
	systemRoots *x509.CertPool,
	embeddedPEMs [][]byte,
	aiaClient *http.Client,
	allowHost func(string) bool,
	nowFn func() time.Time,
) *tls.Config {
	initialRoots := systemRoots.Clone()
	for _, pemBytes := range embeddedPEMs {
		if len(pemBytes) > 0 {
			initialRoots.AppendCertsFromPEM(pemBytes)
		}
	}
	if aiaClient == nil {
		aiaClient = &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	if allowHost == nil {
		allowHost = isDefaultAIAHost
	}
	if nowFn == nil {
		nowFn = time.Now
	}

	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		MaxVersion: tls.VersionTLS12,
		ServerName: serverName,
		// Standard verification cannot invoke custom AIA fallback before failing
		// the handshake, so we enforce full hostname, time, EKU, and chain checks
		// explicitly inside VerifyPeerCertificate.
		InsecureSkipVerify: true,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			return verifyWebIMPeerChain(rawCerts, serverName, systemRoots, initialRoots, aiaClient, allowHost, nowFn)
		},
	}
}

func verifyWebIMPeerChain(
	rawCerts [][]byte,
	serverName string,
	systemRoots *x509.CertPool,
	initialRoots *x509.CertPool,
	aiaClient *http.Client,
	allowHost func(string) bool,
	nowFn func() time.Time,
) error {
	if len(rawCerts) == 0 {
		return errors.New("tls: server presented no certificates")
	}
	certsList := make([]*x509.Certificate, 0, len(rawCerts))
	for _, raw := range rawCerts {
		c, err := x509.ParseCertificate(raw)
		if err != nil {
			return err
		}
		certsList = append(certsList, c)
	}
	leaf := certsList[0]
	intermediates := x509.NewCertPool()
	for _, c := range certsList[1:] {
		intermediates.AddCert(c)
	}
	for _, c := range cachedAIACerts(nowFn()) {
		intermediates.AddCert(c)
	}

	opts := x509.VerifyOptions{
		DNSName:       serverName,
		Intermediates: intermediates,
		Roots:         initialRoots,
		CurrentTime:   nowFn(),
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if _, err := leaf.Verify(opts); err == nil {
		return nil
	} else {
		var unknownErr x509.UnknownAuthorityError
		if !errors.As(err, &unknownErr) {
			return err
		}
		// Fast path failed with UnknownAuthorityError: try bounded AIA recovery
		// against strict systemRoots (never adding fetched certs to Roots).
		fetchedAny := false
		tried := 0
		for _, rawURL := range leaf.IssuingCertificateURL {
			if tried >= maxAIAURLsPerCert {
				break
			}
			u, parseErr := url.Parse(strings.TrimSpace(rawURL))
			if parseErr != nil || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || !allowHost(u.Hostname()) {
				continue
			}
			tried++
			issuerCert, fetchErr := fetchAIAIntermediate(u.String(), aiaClient, nowFn())
			if fetchErr != nil {
				continue
			}
			intermediates.AddCert(issuerCert)
			fetchedAny = true
		}
		if !fetchedAny {
			return err
		}
		strictOpts := x509.VerifyOptions{
			DNSName:       serverName,
			Intermediates: intermediates,
			Roots:         systemRoots,
			CurrentTime:   nowFn(),
			KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
		_, strictErr := leaf.Verify(strictOpts)
		return strictErr
	}
}

func cachedAIACerts(now time.Time) []*x509.Certificate {
	globalAIACacheMu.Lock()
	defer globalAIACacheMu.Unlock()
	var out []*x509.Certificate
	for k, entry := range globalAIACache {
		if now.Sub(entry.fetchedAt) > aiaCacheTTL || now.After(entry.cert.NotAfter) {
			delete(globalAIACache, k)
			continue
		}
		out = append(out, entry.cert)
	}
	return out
}

func fetchAIAIntermediate(rawURL string, client *http.Client, now time.Time) (*x509.Certificate, error) {
	globalAIACacheMu.Lock()
	if entry, ok := globalAIACache[rawURL]; ok && now.Sub(entry.fetchedAt) <= aiaCacheTTL && !now.After(entry.cert.NotAfter) {
		globalAIACacheMu.Unlock()
		return entry.cert, nil
	}
	globalAIACacheMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", BrowserUserAgent())
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, errors.New("aia: upstream returned non-200 status")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAIACertBytes+1))
	if err != nil || len(body) > maxAIACertBytes || len(body) == 0 {
		return nil, errors.New("aia: invalid certificate body size")
	}

	cert, err := parseIntermediateCertificate(body)
	if err != nil {
		return nil, err
	}
	// Reject non-CA or self-signed roots (intermediates only).
	if !cert.BasicConstraintsValid || !cert.IsCA || bytes.Equal(cert.RawSubject, cert.RawIssuer) {
		return nil, errors.New("aia: fetched certificate is not a valid intermediate CA")
	}

	globalAIACacheMu.Lock()
	if len(globalAIACache) >= maxAIACacheEntries {
		for k := range globalAIACache {
			delete(globalAIACache, k)
			break
		}
	}
	globalAIACache[rawURL] = cachedAIACert{cert: cert, fetchedAt: now}
	globalAIACacheMu.Unlock()
	return cert, nil
}

func parseIntermediateCertificate(raw []byte) (*x509.Certificate, error) {
	if cert, err := x509.ParseCertificate(raw); err == nil {
		return cert, nil
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("aia: invalid DER/PEM certificate")
	}
	return x509.ParseCertificate(block.Bytes)
}
