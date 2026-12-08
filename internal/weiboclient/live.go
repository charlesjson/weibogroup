package weiboclient

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	defaultAdviceTimeout = 170 * time.Second
	minDeadFrameWatchdog = 240 * time.Second
	maxDeadFrameWatchdog = 260 * time.Second
	maxTransientRetries  = 2
	transientRetryDelay  = 500 * time.Millisecond
)

type liveStream struct {
	connMu         sync.Mutex
	conn           *websocket.Conn
	dialer         *websocket.Dialer
	client         string
	number         int
	pending        []any
	poll           *http.Client
	requests       []Obj
	adviceTimeout  time.Duration
	connectRetries int
}

func (l *liveStream) snapshotTransport() (*websocket.Conn, *http.Client) {
	l.connMu.Lock()
	conn := l.conn
	poll := l.poll
	l.connMu.Unlock()
	return conn, poll
}

func (l *liveStream) isConnected() bool {
	conn, poll := l.snapshotTransport()
	return conn != nil || poll != nil
}

func (l *liveStream) isPolling() bool {
	_, poll := l.snapshotTransport()
	return poll != nil
}

func (l *liveStream) closeTransport() {
	l.connMu.Lock()
	conn := l.conn
	poll := l.poll
	l.conn = nil
	l.poll = nil
	l.connMu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
	if poll != nil {
		poll.CloseIdleConnections()
	}
}

func (l *liveStream) close() {
	l.closeTransport()
	l.pending = nil
	l.requests = nil
	l.adviceTimeout = 0
	l.connectRetries = 0
}

func (l *liveStream) send(channel string, fields Obj) error {
	l.number++
	fields["channel"] = channel
	fields["id"] = seq(l.number)
	if l.client != "" {
		fields["clientId"] = l.client
	}
	conn, poll := l.snapshotTransport()
	if poll != nil {
		l.requests = append(l.requests, fields)
		return nil
	}
	if conn == nil {
		return ErrNetwork
	}
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if e := conn.WriteJSON([]Obj{fields}); e != nil {
		return ErrNetwork
	}
	return nil
}

func (l *liveStream) read(ctx context.Context, timeout time.Duration) ([]any, error) {
	var raw []byte
	conn, poll := l.snapshotTransport()
	if poll != nil {
		if len(l.requests) == 0 {
			return nil, ErrMalformed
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
		body, e := json.Marshal([]Obj{frame})
		if e != nil {
			return nil, ErrMalformed
		}
		bounded, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		req, e := http.NewRequestWithContext(bounded, http.MethodPost, "https://web.im.weibo.com/im/"+suffix, bytes.NewReader(body))
		if e != nil {
			return nil, ErrMalformed
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://api.weibo.com")
		req.Header.Set("Referer", ChatURL)
		req.Header.Set("User-Agent", BrowserUserAgent())
		res, e := poll.Do(req)
		if e != nil {
			return nil, ErrNetwork
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case 401:
			return nil, ErrAuth
		case 403:
			return nil, ErrRisk
		case 429:
			return nil, ErrRateLimit
		}
		if res.StatusCode != http.StatusOK {
			return nil, ErrNetwork
		}
		raw, e = io.ReadAll(io.LimitReader(res.Body, (4<<20)+1))
		if e != nil || len(raw) > 4<<20 {
			return nil, ErrNetwork
		}
	} else {
		if conn == nil {
			return nil, ErrNetwork
		}
		deadline := time.Now().Add(timeout)
		if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
			deadline = end
		}
		_ = conn.SetReadDeadline(deadline)
		var e error
		_, raw, e = conn.ReadMessage()
		if e != nil {
			return nil, ErrNetwork
		}
	}
	v, e := ParseJSON(raw)
	frames, ok := v.([]any)
	if e != nil || !ok || len(frames) == 0 {
		return nil, ErrMalformed
	}
	return frames, nil
}

// Report posts CometD session metadata (type 1 client info or type 3 clientId binding).
func (s *Session) Report(ctx context.Context, data Obj) error {
	b, _ := json.Marshal(data)
	raw, r, e := s.Call(ctx, http.MethodPost, "https://api.weibo.com/webim/report.json", url.Values{
		"data":   {string(b)},
		"source": {WeiboSource},
	}.Encode())
	if e != nil {
		return e
	}
	if r.StatusCode != http.StatusOK {
		return ErrNetwork
	}
	v, e := ParseJSON(raw)
	if e != nil {
		return e
	}
	if Object(v) == nil {
		return ErrMalformed
	}
	return UpstreamError(Object(v))
}

func (l *liveStream) updateAdviceTimeout(m Obj) {
	advice := Object(m["advice"])
	if advice == nil {
		return
	}
	n, ok := advice["timeout"].(json.Number)
	if !ok {
		return
	}
	ms, err := n.Int64()
	if err != nil || ms <= 0 {
		return
	}
	d := time.Duration(ms) * time.Millisecond
	if d < 30*time.Second {
		d = 30 * time.Second
	}
	if d > 240*time.Second {
		d = 240 * time.Second
	}
	l.adviceTimeout = d
}

func (l *liveStream) readWatchdogTimeout() time.Duration {
	base := l.adviceTimeout
	if base <= 0 {
		base = defaultAdviceTimeout
	}
	w := base + 70*time.Second
	if w < minDeadFrameWatchdog {
		w = minDeadFrameWatchdog
	}
	if w > maxDeadFrameWatchdog {
		w = maxDeadFrameWatchdog
	}
	return w
}

func (s *Session) connect(ctx context.Context) error {
	l := &s.live
	if _, err := s.Verify(ctx, s.uid); err != nil {
		return err
	}
	var d websocket.Dialer
	if l.dialer != nil {
		d = *l.dialer
		d.Jar = s.jar
	} else {
		tlsCfg, err := WebIMTLSConfig(ctx, nil)
		if err != nil {
			return err
		}
		d = websocket.Dialer{
			Jar:              s.jar,
			HandshakeTimeout: 15 * time.Second,
			Proxy:            http.ProxyFromEnvironment,
			TLSClientConfig:  tlsCfg,
		}
	}
	conn, r, e := d.DialContext(ctx, "wss://web.im.weibo.com/im", http.Header{
		"Origin":     {"https://api.weibo.com"},
		"User-Agent": {BrowserUserAgent()},
	})
	transport := "websocket"
	supportedTypes := []string{"websocket", "long-polling", "callback-polling"}
	if e != nil {
		if r != nil {
			if r.Body != nil {
				_ = r.Body.Close()
			}
			switch r.StatusCode {
			case 401:
				return ErrAuth
			case 403:
				return ErrRisk
			case 429:
				return ErrRateLimit
			}
		}
		transport = "long-polling"
		supportedTypes = []string{"long-polling", "callback-polling"}
		client := *s.client
		client.Timeout = 265 * time.Second
		if l.dialer == nil {
			tr := NewWeiboHTTPTransport()
			tr.TLSClientConfig = d.TLSClientConfig
			client.Transport = tr
		}
		if ctx.Err() != nil {
			return ErrTimeout
		}
		l.connMu.Lock()
		l.poll = &client
		l.connMu.Unlock()
	} else {
		if ctx.Err() != nil {
			_ = conn.Close()
			return ErrTimeout
		}
		conn.SetReadLimit(4 << 20)
		l.connMu.Lock()
		l.conn = conn
		l.connMu.Unlock()
	}
	previousClient := l.client
	l.client = ""
	l.number = 0
	l.pending = nil
	l.requests = nil
	l.adviceTimeout = defaultAdviceTimeout
	l.connectRetries = 0
	if e = l.send("/meta/handshake", Obj{
		"version":                  "1.0",
		"minimumVersion":           "1.0",
		"supportedConnectionTypes": supportedTypes,
		"advice":                   Obj{"timeout": 60000, "interval": 0},
	}); e != nil {
		return e
	}
	frames, e := l.read(ctx, 20*time.Second)
	if e != nil {
		return e
	}
	for _, f := range frames {
		m := Object(f)
		if m["channel"] == "/meta/handshake" && m["successful"] == true {
			l.client, _ = m["clientId"].(string)
			l.updateAdviceTimeout(m)
		}
	}
	if l.client == "" {
		return ErrNetwork
	}
	var rnd [8]byte
	if _, e = rand.Read(rnd[:]); e != nil {
		return ErrNetwork
	}
	sid := hex.EncodeToString(rnd[:])[:15]
	if e = s.Report(ctx, Obj{
		"sid":         sid,
		"type":        1,
		"browser":     "chrome",
		"browser_ver": "131.0.0.0",
		"screen":      "1920*1080",
		"os":          "linux",
		"source_from": "",
	}); e != nil {
		return e
	}
	if e = s.Report(ctx, Obj{
		"sid":           sid,
		"type":          3,
		"client_id":     l.client,
		"client_id_old": previousClient,
	}); e != nil {
		return e
	}
	channel := "/im/" + s.uid
	if e = l.send("/meta/subscribe", Obj{"subscription": channel}); e != nil {
		return e
	}
	if e = l.send("/meta/connect", Obj{"connectionType": transport, "advice": Obj{"timeout": 0}}); e != nil {
		return e
	}
	for {
		frames, e = l.read(ctx, 20*time.Second)
		if e != nil {
			return e
		}
		subscribed := false
		for _, f := range frames {
			m := Object(f)
			if m["channel"] == "/meta/subscribe" {
				if m["successful"] != true || m["subscription"] != channel {
					return ErrNetwork
				}
				subscribed = true
				continue
			}
			if m["channel"] == "/meta/connect" {
				l.updateAdviceTimeout(m)
			}
			if len(l.pending) >= 2048 {
				return ErrNetwork
			}
			l.pending = append(l.pending, f)
		}
		if subscribed {
			return nil
		}
	}
}

// Next connects WebIM if disconnected, otherwise reads the next CometD batch
// and maintains the /meta/connect heartbeat loop.
func (s *Session) Next(ctx context.Context) (result any, err error) {
	l := &s.live
	defer func() {
		if err != nil {
			l.close()
		}
	}()
	if !l.isConnected() {
		if e := s.connect(ctx); e != nil {
			return nil, e
		}
		return Obj{"connected": true}, nil
	}
	frames := l.pending
	l.pending = nil
	if len(frames) == 0 {
		var e error
		frames, e = l.read(ctx, l.readWatchdogTimeout())
		if e != nil {
			return nil, e
		}
	}
	events := make([]any, 0)
	for _, f := range frames {
		m := Object(f)
		switch m["channel"] {
		case "/meta/connect":
			advice := Object(m["advice"])
			reconnect, _ := advice["reconnect"].(string)
			if reconnect == "handshake" || reconnect == "none" {
				return nil, ErrNetwork
			}
			l.updateAdviceTimeout(m)
			if m["successful"] != true {
				if (reconnect == "retry" || reconnect == "") && l.connectRetries < maxTransientRetries {
					l.connectRetries++
					if !SleepContext(ctx, transientRetryDelay) {
						return nil, ErrTimeout
					}
				} else {
					return nil, ErrNetwork
				}
			} else {
				l.connectRetries = 0
			}
			if n, ok := advice["interval"].(json.Number); ok {
				ms, e := n.Int64()
				if e != nil || ms < 0 || ms > 180000 {
					return nil, ErrMalformed
				}
				if ms > 0 && !SleepContext(ctx, time.Duration(ms)*time.Millisecond) {
					return nil, ErrTimeout
				}
			}
			transport := "websocket"
			if l.isPolling() {
				transport = "long-polling"
			}
			if e := l.send("/meta/connect", Obj{"connectionType": transport}); e != nil {
				return nil, e
			}
		case "/im/" + s.uid:
			data := Object(m["data"])
			if data["type"] == "groupchat" {
				events = append(events, data)
			}
		}
	}
	return Obj{"events": events}, nil
}

// SleepContext waits for d or returns false immediately if ctx is canceled.
func SleepContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
