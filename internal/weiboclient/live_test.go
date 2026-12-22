package weiboclient

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestCometDHandshakeRetryAndGroupchat(t *testing.T) {
	var gotBrowser string
	var gotSupported []any
	var connectAttempts int

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/query_primary_info.json":
			json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "11"}})
		case "/webim/report.json":
			_ = r.ParseForm()
			parsed, _ := ParseJSON([]byte(r.FormValue("data")))
			data := Object(parsed)
			if AsID(data["type"]) == "1" {
				gotBrowser, _ = data["browser"].(string)
			}
			json.NewEncoder(w).Encode(Obj{"result": true})
		case "/im":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var frames []Obj
				if err := conn.ReadJSON(&frames); err != nil {
					return
				}
				for _, m := range frames {
					ch, _ := m["channel"].(string)
					switch ch {
					case "/meta/handshake":
						gotSupported, _ = m["supportedConnectionTypes"].([]any)
						_ = conn.WriteJSON([]Obj{{
							"id":                       m["id"],
							"channel":                  "/meta/handshake",
							"successful":               true,
							"clientId":                 "ws-client-1",
							"supportedConnectionTypes": []string{"websocket", "long-polling"},
							"advice":                   Obj{"timeout": 170000, "interval": 0},
						}})
					case "/meta/subscribe":
						_ = conn.WriteJSON([]Obj{{
							"id":           m["id"],
							"channel":      "/meta/subscribe",
							"successful":   true,
							"subscription": m["subscription"],
						}})
					case "/meta/connect":
						connectAttempts++
						switch connectAttempts {
						case 1:
							// Simulate transient retry on initial connect loop without tearing down socket.
							_ = conn.WriteJSON([]Obj{{
								"id":         m["id"],
								"channel":    "/meta/connect",
								"successful": false,
								"advice":     Obj{"reconnect": "retry", "timeout": 170000},
							}})
						case 2:
							// Deliver groupchat message alongside successful connect.
							_ = conn.WriteJSON([]Obj{
								{
									"channel": "/im/11",
									"data": Obj{
										"type":     "groupchat",
										"sub_type": 321,
										"info":     Obj{"id": "9001", "gid": "555", "content": "hi"},
									},
								},
								{
									"id":         m["id"],
									"channel":    "/meta/connect",
									"successful": true,
									"advice":     Obj{"timeout": 170000, "interval": 0},
								},
							})
						default:
							_ = conn.WriteJSON([]Obj{{
								"id":         m["id"],
								"channel":    "/meta/connect",
								"successful": false,
								"advice":     Obj{"reconnect": "handshake"},
							}})
							return
						}
					}
				}
			}
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	s := NewSession(localRoundTripper{addr}, nil)
	s.SetUID("11")
	defer s.CloseLive()
	s.SetDialer(&websocket.Dialer{
		NetDialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, addr)
		},
	})

	ctx := context.Background()
	res, err := s.Next(ctx)
	if err != nil || Object(res)["connected"] != true {
		t.Fatalf("expected connected=true, got res=%v err=%v", res, err)
	}
	if gotBrowser != "chrome" {
		t.Fatalf("expected Chrome report browser field, got %q", gotBrowser)
	}
	if len(gotSupported) < 3 {
		t.Fatalf("expected multi-transport supportedConnectionTypes, got %v", gotSupported)
	}

	// First read receives transient unsuccessful connect (advice=retry): must NOT fail or drop socket!
	res, err = s.Next(ctx)
	if err != nil {
		t.Fatalf("transient retry should not fail Next(): %v", err)
	}
	if len(Object(res)["events"].([]any)) != 0 {
		t.Fatalf("expected 0 events on transient retry, got %v", res)
	}

	// Second read receives the actual groupchat event over the same socket!
	res, err = s.Next(ctx)
	if err != nil {
		t.Fatalf("expected groupchat batch after retry, got %v", err)
	}
	events := Object(res)["events"].([]any)
	if len(events) != 1 {
		t.Fatalf("expected 1 groupchat event, got %v", events)
	}

	// Third read sees advice.reconnect=handshake and closes cleanly with ErrNetwork.
	_, err = s.Next(ctx)
	if err != ErrNetwork {
		t.Fatalf("expected ErrNetwork on advice=handshake, got %v", err)
	}
}

func TestSleepCtxCancelAndQueryJoinGroupsAllowlist(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if SleepContext(ctx, 5*time.Second) {
		t.Fatal("expected SleepContext to abort on cancelled context")
	}

	// Verify /webim/groupchat/query_join_groups.json is allowlisted in Get.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/webim/groupchat/query_join_groups.json" {
			json.NewEncoder(w).Encode(Obj{"total": 1, "join_groups": []Obj{{"id": "123", "name": "G"}}})
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	s := NewSession(localRoundTripper{strings.TrimPrefix(srv.URL, "http://")}, nil)
	v, err := s.Get(context.Background(), "https://api.weibo.com/webim/groupchat/query_join_groups.json?source=209678993")
	if err != nil || Object(v)["total"].(json.Number).String() != "1" {
		t.Fatalf("query_join_groups.json failed: v=%v err=%v", v, err)
	}
	_ = url.Values{}
}

func TestConnectClosesRejectedUpgradeResponseBody(t *testing.T) {
	srv401 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/webim/query_primary_info.json" {
			_, _ = w.Write([]byte(`{"profile":{"id":"11"}}`))
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("denied"))
	}))
	defer srv401.Close()

	addr := strings.TrimPrefix(srv401.URL, "http://")
	s := NewSession(localRoundTripper{addr}, nil)
	s.SetUID("11")
	s.SetDialer(&websocket.Dialer{
		NetDialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, addr)
		},
	})
	if _, err := s.Next(context.Background()); err != ErrAuth {
		t.Fatalf("expected ErrAuth on 401 upgrade, got %v", err)
	}
}

func TestWebSocketKeepaliveDetectsBlackholeAndStaysAliveWithPong(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	t.Run("stays alive while server responds to pings", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/webim/query_primary_info.json":
				json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "11"}})
			case "/webim/report.json":
				json.NewEncoder(w).Encode(Obj{"result": true})
			case "/im":
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				for {
					var frames []Obj
					if err := conn.ReadJSON(&frames); err != nil {
						return
					}
					for _, m := range frames {
						switch m["channel"] {
						case "/meta/handshake":
							_ = conn.WriteJSON([]Obj{{"id": m["id"], "channel": "/meta/handshake", "successful": true, "clientId": "ws-ka-ok"}})
						case "/meta/subscribe":
							_ = conn.WriteJSON([]Obj{{"id": m["id"], "channel": "/meta/subscribe", "successful": true, "subscription": m["subscription"]}})
						case "/meta/connect":
							// Delay reply across multiple ping/pong cycles while ReadJSON serves Pongs.
							go func(id any) {
								time.Sleep(110 * time.Millisecond)
								_ = conn.WriteJSON([]Obj{
									{"channel": "/im/11", "data": Obj{"type": "groupchat", "sub_type": 321, "info": Obj{"id": "9002", "gid": "555", "content": "alive"}}},
									{"id": id, "channel": "/meta/connect", "successful": true},
								})
							}(m["id"])
						}
					}
				}
			default:
				w.WriteHeader(404)
			}
		}))
		defer srv.Close()

		addr := strings.TrimPrefix(srv.URL, "http://")
		s := NewSession(localRoundTripper{addr}, nil)
		s.SetUID("11")
		s.SetKeepalive(25*time.Millisecond, 50*time.Millisecond)
		defer s.CloseLive()
		s.SetDialer(&websocket.Dialer{
			NetDialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, addr)
			},
		})

		if res, err := s.Next(context.Background()); err != nil || Object(res)["connected"] != true {
			t.Fatalf("connect failed: res=%v err=%v", res, err)
		}
		res, err := s.Next(context.Background())
		if err != nil {
			t.Fatalf("expected healthy WS connection to survive ping/pong cycles, got err=%v", err)
		}
		if len(Object(res)["events"].([]any)) != 1 {
			t.Fatalf("expected 1 event after keepalive cycles, got %v", res)
		}
	})

	t.Run("closes half-open socket quickly when pong never arrives", func(t *testing.T) {
		stopServer := make(chan struct{})
		defer close(stopServer)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/webim/query_primary_info.json":
				json.NewEncoder(w).Encode(Obj{"profile": Obj{"id": "11"}})
			case "/webim/report.json":
				json.NewEncoder(w).Encode(Obj{"result": true})
			case "/im":
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				// Complete handshake + subscribe, then stop reading (blackhole: no Pongs sent).
				for i := 0; i < 3; i++ {
					var frames []Obj
					if err := conn.ReadJSON(&frames); err != nil {
						return
					}
					for _, m := range frames {
						switch m["channel"] {
						case "/meta/handshake":
							_ = conn.WriteJSON([]Obj{{"id": m["id"], "channel": "/meta/handshake", "successful": true, "clientId": "ws-ka-dead"}})
						case "/meta/subscribe":
							_ = conn.WriteJSON([]Obj{{"id": m["id"], "channel": "/meta/subscribe", "successful": true, "subscription": m["subscription"]}})
						}
					}
				}
				<-stopServer
			default:
				w.WriteHeader(404)
			}
		}))
		defer srv.Close()

		addr := strings.TrimPrefix(srv.URL, "http://")
		s := NewSession(localRoundTripper{addr}, nil)
		s.SetUID("11")
		s.SetKeepalive(25*time.Millisecond, 35*time.Millisecond)
		defer s.CloseLive()
		s.SetDialer(&websocket.Dialer{
			NetDialTLSContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, addr)
			},
		})

		if res, err := s.Next(context.Background()); err != nil || Object(res)["connected"] != true {
			t.Fatalf("connect failed: res=%v err=%v", res, err)
		}
		start := time.Now()
		_, err := s.Next(context.Background())
		elapsed := time.Since(start)
		if err != ErrNetwork {
			t.Fatalf("expected ErrNetwork on blackhole WS, got %v", err)
		}
		if elapsed > time.Second {
			t.Fatalf("expected fast dead-socket detection via ping/pong, took %v", elapsed)
		}
	})
}
