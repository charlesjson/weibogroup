package weiboclient

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type localRoundTripper struct{ addr string }

func (l localRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	rr := r.Clone(r.Context())
	rr.Host = r.URL.Host
	rr.URL.Host = l.addr
	rr.URL.Scheme = "http"
	return http.DefaultTransport.RoundTrip(rr)
}

func makeTestCertChain(t *testing.T, aiaURL string) (rootCert *x509.Certificate, interDER []byte, leafTLS tls.Certificate) {
	t.Helper()
	now := time.Now().Add(-time.Hour)
	exp := time.Now().Add(24 * time.Hour)

	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	rootTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Test Weibo Root CA"},
		NotBefore:             now,
		NotAfter:              exp,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	rootCert, err = x509.ParseCertificate(rootDER)
	if err != nil {
		t.Fatal(err)
	}

	interKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	interTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               pkix.Name{CommonName: "Test DigiCert Intermediate"},
		NotBefore:             now,
		NotAfter:              exp,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	interDER, err = x509.CreateCertificate(rand.Reader, interTmpl, rootCert, &interKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	interCert, err := x509.ParseCertificate(interDER)
	if err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(3),
		Subject:               pkix.Name{CommonName: defaultWebIMServerName},
		DNSNames:              []string{defaultWebIMServerName},
		NotBefore:             now,
		NotAfter:              exp,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	if aiaURL != "" {
		leafTmpl.IssuingCertificateURL = []string{aiaURL}
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, interCert, &leafKey.PublicKey, interKey)
	if err != nil {
		t.Fatal(err)
	}
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	keyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	leafTLS, err = tls.X509KeyPair(leafPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	return rootCert, interDER, leafTLS
}

func resetAIACacheForTest() {
	globalAIACacheMu.Lock()
	globalAIACache = make(map[string]cachedAIACert)
	globalAIACacheMu.Unlock()
}

func TestWebIMTLSChainAndAIARecovery(t *testing.T) {
	resetAIACacheForTest()

	var fetchCount atomic.Int32
	var interPayload []byte
	aiaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount.Add(1)
		w.Write(interPayload)
	}))
	defer aiaSrv.Close()

	aiaURL := "http://cacerts.digicert.com/TestInter.crt"
	rootCert, interDER, leafOnly := makeTestCertChain(t, aiaURL)
	interPayload = interDER

	systemRoots := x509.NewCertPool()
	systemRoots.AddCert(rootCert)
	aiaClient := &http.Client{Transport: localRoundTripper{strings.TrimPrefix(aiaSrv.URL, "http://")}}

	// 1. Leaf only without AIA allowed -> UnknownAuthorityError fails.
	cfgNoAllow := newWebIMTLSConfig(defaultWebIMServerName, systemRoots, nil, aiaClient, func(string) bool { return false }, time.Now)
	if err := cfgNoAllow.VerifyPeerCertificate(leafOnly.Certificate, nil); err == nil {
		t.Fatal("expected failure when intermediate is missing and AIA host is disallowed")
	}
	if fetchCount.Load() != 0 {
		t.Fatal("disallowed AIA host must not be contacted")
	}

	// 2. Allow DigiCert AIA host -> fetches intermediate, verifies against systemRoots, and caches!
	cfg := newWebIMTLSConfig(defaultWebIMServerName, systemRoots, nil, aiaClient, isDefaultAIAHost, time.Now)
	if err := cfg.VerifyPeerCertificate(leafOnly.Certificate, nil); err != nil {
		t.Fatalf("expected AIA intermediate recovery to succeed, got %v", err)
	}
	if fetchCount.Load() != 1 {
		t.Fatalf("expected 1 AIA fetch, got %d", fetchCount.Load())
	}
	if err := cfg.VerifyPeerCertificate(leafOnly.Certificate, nil); err != nil {
		t.Fatalf("expected cached intermediate verification to succeed, got %v", err)
	}
	if fetchCount.Load() != 1 {
		t.Fatalf("expected cached AIA fetch count to remain 1, got %d", fetchCount.Load())
	}

	// 3. Untrusted self-signed rogue CA served over AIA must NEVER validate the chain.
	resetAIACacheForTest()
	rogueRoot, _, rogueLeaf := makeTestCertChain(t, "http://cacerts.digicert.com/RogueRoot.crt")
	interPayload = rogueRoot.Raw
	if err := cfg.VerifyPeerCertificate(rogueLeaf.Certificate, nil); err == nil {
		t.Fatal("rogue untrusted CA must never pass verification")
	}

	// 4. Embedded PEM intermediate fast path works without AIA fetch.
	resetAIACacheForTest()
	beforeEmbedded := fetchCount.Load()
	interPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: interDER})
	cfgEmbedded := newWebIMTLSConfig(defaultWebIMServerName, systemRoots, [][]byte{interPEM}, aiaClient, isDefaultAIAHost, time.Now)
	if err := cfgEmbedded.VerifyPeerCertificate(leafOnly.Certificate, nil); err != nil {
		t.Fatalf("embedded intermediate verification failed: %v", err)
	}
	if fetchCount.Load() != beforeEmbedded {
		t.Fatal("embedded intermediate path should not fetch AIA")
	}

	// 5. Real TLS handshake over net.Pipe / httptest.NewUnstartedServer.
	interPayload = interDER
	tlsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	}))
	tlsSrv.TLS = &tls.Config{Certificates: []tls.Certificate{leafOnly}}
	tlsSrv.StartTLS()
	defer tlsSrv.Close()

	resetAIACacheForTest()
	hc := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: newWebIMTLSConfig(defaultWebIMServerName, systemRoots, nil, aiaClient, isDefaultAIAHost, time.Now),
		},
	}
	resp, err := hc.Get(tlsSrv.URL)
	if err != nil {
		t.Fatalf("real TLS handshake with AIA recovery failed: %v", err)
	}
	resp.Body.Close()

	// Sanity check exported constructor.
	if prodCfg, err := WebIMTLSConfig(context.Background(), nil); err != nil || prodCfg == nil {
		t.Fatalf("WebIMTLSConfig failed: %v", err)
	}
}
