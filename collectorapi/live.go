package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/gorilla/websocket"
	"weibogroup/src/weibo/certs"
)

type liveStream struct {
	conn     *websocket.Conn
	dialer   *websocket.Dialer
	client   string
	number   int
	pending  []any
	poll     *http.Client
	requests []obj
}

func (l *liveStream) close() {
	if l.conn != nil {
		l.conn.Close()
		l.conn = nil
	}
	l.pending = nil
	if l.poll != nil {
		l.poll.CloseIdleConnections()
		l.poll = nil
	}
	l.requests = nil
}
func (l *liveStream) send(channel string, fields obj) error {
	l.number++
	fields["channel"] = channel
	fields["id"] = seq(l.number)
	if l.client != "" {
		fields["clientId"] = l.client
	}
	if l.poll != nil {
		l.requests = append(l.requests, fields)
		return nil
	}
	l.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if e := l.conn.WriteJSON([]obj{fields}); e != nil {
		return network
	}
	return nil
}
func (l *liveStream) read(ctx context.Context, timeout time.Duration) ([]any, error) {
	var raw []byte
	if l.poll != nil {
		if len(l.requests) == 0 {
			return nil, malformed
		}
		frame := l.requests[0]
		l.requests = l.requests[1:]
		suffix := ""
		switch frame["channel"] {
		case "/meta/handshake":
			suffix = "handshake"
		case "/meta/connect":
			suffix = "connect"
		}
		body, e := json.Marshal([]obj{frame})
		if e != nil {
			return nil, malformed
		}
		bounded, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		req, e := http.NewRequestWithContext(bounded, "POST", "https://web.im.weibo.com/im/"+suffix, bytes.NewReader(body))
		if e != nil {
			return nil, malformed
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://api.weibo.com")
		req.Header.Set("Referer", chatURL)
		req.Header.Set("User-Agent", agent)
		res, e := l.poll.Do(req)
		if e != nil {
			return nil, network
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case 401:
			return nil, auth
		case 403:
			return nil, risk
		case 429:
			return nil, failure("rate-limit")
		}
		if res.StatusCode != 200 {
			return nil, network
		}
		raw, e = io.ReadAll(io.LimitReader(res.Body, (4<<20)+1))
		if e != nil || len(raw) > 4<<20 {
			return nil, network
		}
	} else {
		deadline := time.Now().Add(timeout)
		if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
			deadline = end
		}
		l.conn.SetReadDeadline(deadline)
		var e error
		_, raw, e = l.conn.ReadMessage()
		if e != nil {
			return nil, network
		}
	}
	v, e := parse(raw)
	frames, ok := v.([]any)
	if e != nil || !ok || len(frames) == 0 {
		return nil, malformed
	}
	return frames, nil
}
func (s *session) report(ctx context.Context, data obj) error {
	b, _ := json.Marshal(data)
	raw, r, e := s.call(ctx, "POST", "https://api.weibo.com/webim/report.json", url.Values{"data": {string(b)}, "source": {"209678993"}}.Encode())
	if e != nil {
		return e
	}
	if r.StatusCode != 200 {
		return network
	}
	v, e := parse(raw)
	if e != nil {
		return e
	}
	if object(v) == nil {
		return malformed
	}
	return upstreamError(object(v))
}
func (s *session) connect(ctx context.Context) error {
	l := &s.live
	if _, err := s.verify(ctx, s.uid); err != nil {
		return err
	}
	roots, e := x509.SystemCertPool()
	if e != nil {
		return network
	}
	roots.AppendCertsFromPEM(certs.WebIM)
	d := websocket.Dialer{Jar: s.jar, HandshakeTimeout: 15 * time.Second, Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}
	if l.dialer != nil {
		d = *l.dialer
		d.Jar = s.jar
	}
	conn, r, e := d.DialContext(ctx, "wss://web.im.weibo.com/im", http.Header{"Origin": {"https://api.weibo.com"}, "User-Agent": {agent}})
	transport := "websocket"
	if e != nil {
		if r != nil {
			switch r.StatusCode {
			case 401:
				return auth
			case 403:
				return risk
			case 429:
				return failure("rate-limit")
			}
		}
		transport = "long-polling"
		client := *s.client
		client.Timeout = 200 * time.Second
		if client.Transport == nil {
			tr := http.DefaultTransport.(*http.Transport).Clone()
			tr.TLSClientConfig = d.TLSClientConfig
			client.Transport = tr
		}
		l.poll = &client
	} else {
		l.conn = conn
		l.conn.SetReadLimit(4 << 20)
	}
	previousClient := l.client
	l.client = ""
	l.number = 0
	if e = l.send("/meta/handshake", obj{"version": "1.0", "minimumVersion": "1.0", "supportedConnectionTypes": []string{transport}, "advice": obj{"timeout": 60000, "interval": 0}}); e != nil {
		return e
	}
	frames, e := l.read(ctx, 20*time.Second)
	if e != nil {
		return e
	}
	for _, f := range frames {
		m := object(f)
		if m["channel"] == "/meta/handshake" && m["successful"] == true {
			l.client, _ = m["clientId"].(string)
		}
	}
	if l.client == "" {
		return network
	}
	var bytes [8]byte
	if _, e = rand.Read(bytes[:]); e != nil {
		return network
	}
	sid := hex.EncodeToString(bytes[:])[:15]
	if e = s.report(ctx, obj{"sid": sid, "type": 1, "browser": "weibogroup", "source_from": ""}); e != nil {
		return e
	}
	if e = s.report(ctx, obj{"sid": sid, "type": 3, "client_id": l.client, "client_id_old": previousClient}); e != nil {
		return e
	}
	channel := "/im/" + s.uid
	if e = l.send("/meta/subscribe", obj{"subscription": channel}); e != nil {
		return e
	}
	if e = l.send("/meta/connect", obj{"connectionType": transport, "advice": obj{"timeout": 0}}); e != nil {
		return e
	}
	for {
		frames, e = l.read(ctx, 20*time.Second)
		if e != nil {
			return e
		}
		subscribed := false
		for _, f := range frames {
			m := object(f)
			if m["channel"] == "/meta/subscribe" {
				if m["successful"] != true || m["subscription"] != channel {
					return network
				}
				subscribed = true
				continue
			}
			if len(l.pending) >= 2048 {
				return network
			}
			l.pending = append(l.pending, f)
		}
		if subscribed {
			return nil
		}
	}
}
func (s *session) next(ctx context.Context) (result any, err error) {
	l := &s.live
	defer func() {
		if err != nil {
			l.close()
		}
	}()
	if l.conn == nil && l.poll == nil {
		if e := s.connect(ctx); e != nil {
			return nil, e
		}
		return obj{"connected": true}, nil
	}
	frames := l.pending
	l.pending = nil
	if len(frames) == 0 {
		var e error
		frames, e = l.read(ctx, 200*time.Second)
		if e != nil {
			return nil, e
		}
	}
	events := make([]any, 0)
	for _, f := range frames {
		m := object(f)
		switch m["channel"] {
		case "/meta/connect":
			advice := object(m["advice"])
			if m["successful"] != true || advice["reconnect"] == "handshake" || advice["reconnect"] == "none" {
				return nil, network
			}
			if n, ok := advice["interval"].(json.Number); ok {
				ms, e := n.Int64()
				if e != nil || ms < 0 || ms > 180000 {
					return nil, malformed
				}
				time.Sleep(time.Duration(ms) * time.Millisecond)
			}
			transport := "websocket"
			if l.poll != nil {
				transport = "long-polling"
			}
			if e := l.send("/meta/connect", obj{"connectionType": transport}); e != nil {
				return nil, e
			}
		case "/im/" + s.uid:
			data := object(m["data"])
			if data["type"] == "groupchat" {
				events = append(events, data)
			}
		}
	}
	return obj{"events": events}, nil
}
