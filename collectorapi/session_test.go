package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"github.com/gorilla/websocket"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// Only the test executable can substitute an upstream. Requests are built
// against the real logical origins so the jar sees their actual scope.
type localTransport struct{ addr string }

func (l localTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	rr := r.Clone(r.Context())
	rr.Host = r.URL.Host
	rr.URL.Host = l.addr
	rr.URL.Scheme = "http"
	return http.DefaultTransport.RoundTrip(rr)
}
func TestMain(m *testing.M) {
	if addr := os.Getenv("WEIBOGROUP_TEST_UPSTREAM"); strings.HasPrefix(addr, "127.0.0.1:") {
		s := newSession(localTransport{addr}, nil)
		s.live.dialer = &websocket.Dialer{NetDialTLSContext: func(ctx context.Context, network, unused string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, addr)
		}}
		serve(s, os.Stdin, os.Stdout)
		return
	}
	os.Exit(m.Run())
}
func nonce() string { var r [16]byte; _, _ = rand.Read(r[:]); return hex.EncodeToString(r[:]) }
func TestLoginPhasesAndOrigin(t *testing.T) {
	token := nonce()
	id := nonce()
	state := "50114001"
	callback := "https://passport.weibo.com/finish"
	uid := "9123456789012345678"
	checks := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sso/v2/qrcode/image":
			json.NewEncoder(w).Encode(obj{"retcode": 20000000, "data": obj{"image": "//v2.qr.weibo.cn/inf/gen", "qrid": id}})
		case "/inf/gen":
			w.Write([]byte("\x89PNG\r\n\x1a\n"))
		case "/sso/v2/qrcode/check":
			if r.URL.Query().Get("qrid") != id {
				t.Error("wrong QR attempt")
			}
			json.NewEncoder(w).Encode(obj{"retcode": state, "data": obj{"url": callback}})
		case "/finish":
			if r.Host != "passport.weibo.com" {
				t.Error("unexpected callback")
			}
			http.SetCookie(w, &http.Cookie{Name: "session", Value: token, Domain: ".weibo.com", Path: "/", Secure: true, HttpOnly: true, MaxAge: 3600})
			http.Redirect(w, r, chatURL, 302)
		case "/chat":
		case "/webim/query_primary_info.json":
			checks++
			c, e := r.Cookie("session")
			if e != nil || c.Value != token {
				http.Error(w, "denied", 401)
				return
			}
			w.Write([]byte(`{"profile":{"id":` + uid + `}}`))
		default:
			t.Error("unexpected route")
		}
	}))
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")
	s := newSession(localTransport{addr}, nil)
	ctx := context.Background()
	start := func() {
		v, e := s.qr(ctx, true)
		if e != nil || object(v)["state"] != "awaiting_scan" {
			t.Fatal("could not start QR")
		}
	}
	phase := func(code, want string) {
		state = code
		v, e := s.qr(ctx, false)
		if e != nil || object(v)["state"] != want {
			t.Fatalf("transition %s: %v", want, e)
		}
	}
	start()
	phase("50114001", "awaiting_scan")
	phase("50114002", "awaiting_confirm")
	phase("50114003", "expired")
	if _, e := s.qr(ctx, false); e == nil {
		t.Fatal("expired QR reused")
	}
	start()
	callback = "https://unrelated.invalid/finish"
	state = "20000000"
	if _, e := s.qr(ctx, false); e != risk {
		t.Fatal("unexpected callback allowed")
	}
	start()
	callback = "https://passport.weibo.com/finish"
	phase("20000000", "confirmed")
	_, saved := s.jar.snapshot()
	if len(saved) != 1 || !saved[0].HTTPOnly || !saved[0].Secure || saved[0].Expires <= float64(time.Now().Unix()) {
		t.Fatal("incomplete saved scope")
	}
	resumed := newSession(localTransport{addr}, saved)
	if _, e := resumed.verify(ctx, uid); e != nil {
		t.Fatal("could not restore")
	}
	if _, e := resumed.verify(ctx, "222"); e != auth {
		t.Fatal("UID mismatch accepted")
	}
	other := newSession(localTransport{addr}, nil)
	if _, e := other.verify(ctx, uid); e != auth {
		t.Fatal("cross-account session")
	}
	if checks != 4 {
		t.Fatal("unexpected identity check count")
	}
}
func TestScopedRotation(t *testing.T) {
	s := newJar(nil)
	u, _ := url.Parse("https://api.weibo.com/webim/group/list")
	val := nonce()
	s.SetCookies(u, []*http.Cookie{{Name: "a", Value: val, Secure: true, HttpOnly: true}, {Name: "bad", Value: val, Domain: "sina.com.cn"}})
	_, stored := s.snapshot()
	if len(stored) != 1 || stored[0].Path != "/webim/group" || stored[0].Domain != "api.weibo.com" {
		t.Fatal("incorrect cookie scope")
	}
	restored := newJar(stored)
	for _, raw := range []string{"https://other.weibo.com/webim/group", "https://sub.api.weibo.com/webim/group", "https://api.weibo.com/webim/group2", "http://api.weibo.com/webim/group"} {
		url, _ := url.Parse(raw)
		if len(restored.Cookies(url)) != 0 {
			t.Fatal("cookie escaped scope")
		}
	}
	updated := nonce()
	restored.SetCookies(u, []*http.Cookie{{Name: "a", Value: updated, Secure: true, MaxAge: 30}})
	_, stored = restored.snapshot()
	again := newJar(stored)
	if list := again.Cookies(u); len(list) != 1 || list[0].Value != updated {
		t.Fatal("rotation lost")
	}
	again.SetCookies(u, []*http.Cookie{{Name: "a", MaxAge: -1}})
	_, stored = again.snapshot()
	if len(stored) != 0 {
		t.Fatal("deleted cookie restored")
	}
}

func TestLongPollWhenUpgradeUnavailable(t *testing.T) {
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(obj{"profile": obj{"id": "11"}})
		case "/webim/report.json":
			json.NewEncoder(w).Encode(obj{"result": true})
		default:
			if r.Header.Get("Content-Type") != "application/json" {
				t.Error("unexpected Bayeux content type")
			}
			var frames []obj
			if e := json.NewDecoder(r.Body).Decode(&frames); e != nil || len(frames) != 1 {
				t.Error("invalid Bayeux request")
				return
			}
			m := frames[0]
			ch, _ := m["channel"].(string)
			calls = append(calls, ch)
			response := obj{"channel": ch, "successful": true}
			switch ch {
			case "/meta/handshake":
				response["clientId"] = "test-client"
			case "/meta/subscribe":
				response["subscription"] = m["subscription"]
			case "/meta/connect":
				if m["connectionType"] != "long-polling" {
					t.Error("incorrect negotiated transport")
				}
				json.NewEncoder(w).Encode([]obj{response, {"channel": "/im/11", "data": obj{"type": "groupchat", "info": obj{"gid": 22}}}})
				return
			}
			json.NewEncoder(w).Encode([]obj{response})
		}
	}))
	defer srv.Close()
	s := newSession(localTransport{strings.TrimPrefix(srv.URL, "http://")}, nil)
	s.uid = "11"
	defer s.live.close()
	s.live.dialer = &websocket.Dialer{NetDialTLSContext: func(context.Context, string, string) (net.Conn, error) { return nil, network }}
	if v, e := s.next(context.Background()); e != nil || object(v)["connected"] != true {
		t.Fatalf("long poll setup failed: %v", e)
	}
	v, e := s.next(context.Background())
	if e != nil {
		t.Fatal(e)
	}
	events := object(v)["events"].([]any)
	if len(events) != 1 || strings.Join(calls, ",") != "/meta/handshake,/meta/subscribe,/meta/connect" {
		t.Fatal("missing publication or incorrect frame sequence")
	}
}

func TestDenialsAndMalformedData(t *testing.T) {
	for _, tc := range []struct {
		body string
		want error
	}{
		{`{"error_code":21301,"messages":[]}`, auth}, {`{"error_code":10023}`, failure("rate-limit")},
		{`{"result":false,"msg":"安全验证"}`, risk}, {`{"result":false,"messages":[]}`, network},
	} {
		body, e := parse([]byte(tc.body))
		if e != nil || upstreamError(object(body)) != tc.want {
			t.Error("incorrect failure classification")
		}
	}
	for _, bad := range []string{"{} {}", "truncated", "[1,"} {
		if _, e := parse([]byte(bad)); e == nil {
			t.Error("malformed body accepted")
		}
	}
}

func TestIdentityRefusalsRemainDistinct(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   error
	}{
		{403, `{"error":"login required","error_code":100002,"msg":"请先登录"}`, auth},
		{403, "login required", auth},
		{403, `{"ok":0,"msg":"系统检测到您的帐号存在异常，请完成安全验证"}`, risk},
		{403, `{"error":"rate limit exceeded","error_code":10023}`, failure("rate-limit")},
		{429, "retry", failure("rate-limit")},
		{403, "forbidden", failure("permission")},
		{502, "upstream unavailable", network},
	}
	for _, tc := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(tc.status); w.Write([]byte(tc.body)) }))
		s := newSession(localTransport{strings.TrimPrefix(srv.URL, "http://")}, nil)
		_, e := s.verify(context.Background(), "123")
		srv.Close()
		if e != tc.want {
			t.Fatalf("HTTP %d: got %v expected %v", tc.status, e, tc.want)
		}
	}
}
