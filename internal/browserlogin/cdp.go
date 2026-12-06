package browserlogin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"weibogroup/internal/weiboclient"
)

// Frame is one JPEG screencast frame emitted by CDP Page.screencastFrame.
type Frame struct {
	Data      string
	Width     int
	Height    int
	SessionID int
}

// MouseInput describes a remote pointer action to forward via CDP.
type MouseInput struct {
	Action     string  `json:"action"`
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	Button     string  `json:"button,omitempty"`
	ClickCount int     `json:"clickCount,omitempty"`
}

// WheelInput describes a remote mouse wheel event to forward via CDP.
type WheelInput struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	DeltaX float64 `json:"deltaX"`
	DeltaY float64 `json:"deltaY"`
}

// KeyInput describes a remote keyboard press or release event.
type KeyInput struct {
	Action    string `json:"action"`
	Key       string `json:"key"`
	Code      string `json:"code,omitempty"`
	KeyCode   int    `json:"keyCode,omitempty"`
	Modifiers int    `json:"modifiers,omitempty"`
	Text      string `json:"text,omitempty"`
}

type cdpRequest struct {
	ID     int64          `json:"id"`
	Method string         `json:"method"`
	Params map[string]any `json:"params,omitempty"`
}

type cdpEnvelope struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *cdpError       `json:"error"`
}

type cdpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *cdpError) Error() string {
	return fmt.Sprintf("cdp error %d: %s", e.Code, e.Message)
}

type cdpReply struct {
	result json.RawMessage
	err    error
}

// CDPClient is a minimal Chrome DevTools Protocol client over WebSocket.
type CDPClient struct {
	ws        *websocket.Conn
	width     int
	height    int
	onFrame   func(Frame)
	writeMu   sync.Mutex
	pendingMu sync.Mutex
	pending   map[int64]chan cdpReply
	nextID    atomic.Int64
	closed    chan struct{}
	closeOnce sync.Once
}

// DialPage connects to a page target's DevTools WebSocket URL and begins JPEG screencasting.
func DialPage(ctx context.Context, wsURL string, width, height int, onFrame func(Frame)) (*CDPClient, error) {
	if width <= 0 {
		width = DefaultWidth
	}
	if height <= 0 {
		height = DefaultHeight
	}
	dialer := websocket.Dialer{Proxy: http.ProxyFromEnvironment}
	ws, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return nil, err
	}
	c := &CDPClient{
		ws:      ws,
		width:   width,
		height:  height,
		onFrame: onFrame,
		pending: make(map[int64]chan cdpReply),
		closed:  make(chan struct{}),
	}
	go c.readLoop()

	initCalls := []struct {
		method string
		params map[string]any
	}{
		{method: "Page.enable"},
		{method: "Network.enable"},
		{
			method: "Emulation.setDeviceMetricsOverride",
			params: map[string]any{
				"width":             width,
				"height":            height,
				"deviceScaleFactor": 1,
				"mobile":            false,
			},
		},
		{
			method: "Network.setUserAgentOverride",
			params: map[string]any{
				"userAgent":      weiboclient.BrowserUserAgent(),
				"acceptLanguage": "zh-CN,zh;q=0.9,en;q=0.8",
			},
		},
		{
			method: "Page.startScreencast",
			params: map[string]any{
				"format":        "jpeg",
				"quality":       75,
				"maxWidth":      width,
				"maxHeight":     height,
				"everyNthFrame": 1,
			},
		},
	}
	for _, call := range initCalls {
		if err := c.call(ctx, call.method, call.params, nil); err != nil {
			_ = c.Close()
			return nil, fmt.Errorf("%s: %w", call.method, err)
		}
	}
	return c, nil
}

func (c *CDPClient) readLoop() {
	defer c.Close()
	c.ws.SetReadLimit(16 << 20)
	for {
		var msg cdpEnvelope
		if err := c.ws.ReadJSON(&msg); err != nil {
			return
		}
		if msg.ID != 0 {
			c.pendingMu.Lock()
			ch := c.pending[msg.ID]
			delete(c.pending, msg.ID)
			c.pendingMu.Unlock()
			if ch != nil {
				var err error
				if msg.Error != nil {
					err = msg.Error
				}
				ch <- cdpReply{result: msg.Result, err: err}
			}
			continue
		}
		if msg.Method == "Page.screencastFrame" {
			c.handleScreencastFrame(msg.Params)
		}
	}
}

func (c *CDPClient) handleScreencastFrame(raw json.RawMessage) {
	var payload struct {
		Data      string `json:"data"`
		SessionID int    `json:"sessionId"`
		Metadata  struct {
			DeviceWidth  int `json:"deviceWidth"`
			DeviceHeight int `json:"deviceHeight"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return
	}
	// Acknowledge immediately so Chromium keeps producing subsequent frames.
	_ = c.sendAsync("Page.screencastFrameAck", map[string]any{"sessionId": payload.SessionID})

	if c.onFrame == nil || payload.Data == "" {
		return
	}
	w := payload.Metadata.DeviceWidth
	if w <= 0 {
		w = c.width
	}
	h := payload.Metadata.DeviceHeight
	if h <= 0 {
		h = c.height
	}
	c.onFrame(Frame{
		Data:      payload.Data,
		Width:     w,
		Height:    h,
		SessionID: payload.SessionID,
	})
}

func (c *CDPClient) sendAsync(method string, params map[string]any) error {
	id := c.nextID.Add(1)
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	select {
	case <-c.closed:
		return errors.New("cdp connection closed")
	default:
	}
	return c.ws.WriteJSON(cdpRequest{ID: id, Method: method, Params: params})
}

func (c *CDPClient) call(ctx context.Context, method string, params map[string]any, out any) error {
	id := c.nextID.Add(1)
	ch := make(chan cdpReply, 1)

	c.pendingMu.Lock()
	select {
	case <-c.closed:
		c.pendingMu.Unlock()
		return errors.New("cdp connection closed")
	default:
	}
	c.pending[id] = ch
	c.pendingMu.Unlock()

	c.writeMu.Lock()
	err := c.ws.WriteJSON(cdpRequest{ID: id, Method: method, Params: params})
	c.writeMu.Unlock()
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return err
	}

	select {
	case reply := <-ch:
		if reply.err != nil {
			return reply.err
		}
		if out != nil && len(reply.result) > 0 {
			return json.Unmarshal(reply.result, out)
		}
		return nil
	case <-c.closed:
		return errors.New("cdp connection closed")
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return ctx.Err()
	}
}

// Navigate instructs the browser page to load rawURL.
func (c *CDPClient) Navigate(ctx context.Context, rawURL string) error {
	return c.call(ctx, "Page.navigate", map[string]any{"url": rawURL}, nil)
}

// Reload reloads the active page.
func (c *CDPClient) Reload(ctx context.Context) error {
	return c.call(ctx, "Page.reload", nil, nil)
}

// DispatchMouse sends a mouse press, release, or move event clamped to the viewport.
func (c *CDPClient) DispatchMouse(ctx context.Context, m MouseInput) error {
	var cdpType string
	switch m.Action {
	case "down":
		cdpType = "mousePressed"
	case "up":
		cdpType = "mouseReleased"
	case "move":
		cdpType = "mouseMoved"
	default:
		return fmt.Errorf("invalid mouse action %q", m.Action)
	}

	button := m.Button
	switch button {
	case "left", "right", "middle", "none":
	default:
		if m.Action == "move" {
			button = "none"
		} else {
			button = "left"
		}
	}

	x := clampFloat(m.X, 0, float64(c.width))
	y := clampFloat(m.Y, 0, float64(c.height))
	params := map[string]any{
		"type":   cdpType,
		"x":      x,
		"y":      y,
		"button": button,
	}
	if m.Action == "down" || m.Action == "up" {
		count := m.ClickCount
		if count <= 0 {
			count = 1
		}
		params["clickCount"] = count
	}
	return c.call(ctx, "Input.dispatchMouseEvent", params, nil)
}

// DispatchWheel sends a mouse wheel scroll event.
func (c *CDPClient) DispatchWheel(ctx context.Context, w WheelInput) error {
	params := map[string]any{
		"type":   "mouseWheel",
		"x":      clampFloat(w.X, 0, float64(c.width)),
		"y":      clampFloat(w.Y, 0, float64(c.height)),
		"deltaX": clampFloat(w.DeltaX, -2000, 2000),
		"deltaY": clampFloat(w.DeltaY, -2000, 2000),
	}
	return c.call(ctx, "Input.dispatchMouseEvent", params, nil)
}

// DispatchKey sends a key down or key up event.
func (c *CDPClient) DispatchKey(ctx context.Context, k KeyInput) error {
	var cdpType string
	switch k.Action {
	case "down":
		if k.Text != "" {
			cdpType = "keyDown"
		} else {
			cdpType = "rawKeyDown"
		}
	case "up":
		cdpType = "keyUp"
	default:
		return fmt.Errorf("invalid key action %q", k.Action)
	}
	params := map[string]any{
		"type": cdpType,
	}
	if k.Key != "" {
		params["key"] = k.Key
	}
	if k.Code != "" {
		params["code"] = k.Code
	}
	if k.KeyCode != 0 {
		params["windowsVirtualKeyCode"] = k.KeyCode
		params["nativeVirtualKeyCode"] = k.KeyCode
	}
	if k.Modifiers != 0 {
		params["modifiers"] = k.Modifiers
	}
	if k.Action == "down" && k.Text != "" {
		params["text"] = k.Text
		params["unmodifiedText"] = k.Text
	}
	return c.call(ctx, "Input.dispatchKeyEvent", params, nil)
}

// InsertText inserts arbitrary text (e.g. phone numbers, SMS codes, IME strings).
func (c *CDPClient) InsertText(ctx context.Context, text string) error {
	if text == "" {
		return nil
	}
	if utf8.RuneCountInString(text) > 256 {
		return errors.New("text too long")
	}
	return c.call(ctx, "Input.insertText", map[string]any{"text": text}, nil)
}

// GetWeiboCookies retrieves browser cookies via CDP and filters them strictly
// through weiboclient.NewJar to retain only valid Weibo/Sina domains.
func (c *CDPClient) GetWeiboCookies(ctx context.Context) ([]weiboclient.StoredCookie, error) {
	var res struct {
		Cookies []struct {
			Name     string  `json:"name"`
			Value    string  `json:"value"`
			Domain   string  `json:"domain"`
			Path     string  `json:"path"`
			Expires  float64 `json:"expires"`
			HTTPOnly bool    `json:"httpOnly"`
			Secure   bool    `json:"secure"`
			Session  bool    `json:"session"`
			SameSite string  `json:"sameSite"`
		} `json:"cookies"`
	}
	if err := c.call(ctx, "Network.getAllCookies", nil, &res); err != nil {
		if err2 := c.call(ctx, "Storage.getCookies", nil, &res); err2 != nil {
			return nil, err
		}
	}
	converted := make([]weiboclient.StoredCookie, 0, len(res.Cookies))
	for _, ck := range res.Cookies {
		exp := ck.Expires
		if ck.Session || exp < 0 {
			exp = 0
		}
		sameSite := ""
		switch strings.ToLower(ck.SameSite) {
		case "strict":
			sameSite = "Strict"
		case "lax":
			sameSite = "Lax"
		case "none":
			sameSite = "None"
		}
		converted = append(converted, weiboclient.StoredCookie{
			Name:     ck.Name,
			Value:    ck.Value,
			Domain:   ck.Domain,
			Path:     ck.Path,
			Expires:  exp,
			Secure:   ck.Secure,
			HTTPOnly: ck.HTTPOnly,
			SameSite: sameSite,
		})
	}
	_, stored := weiboclient.NewJar(converted).Snapshot()
	return stored, nil
}

// Close closes the underlying DevTools WebSocket and unblocks any pending calls.
func (c *CDPClient) Close() error {
	var err error
	c.closeOnce.Do(func() {
		close(c.closed)
		err = c.ws.Close()
		c.pendingMu.Lock()
		for id, ch := range c.pending {
			ch <- cdpReply{err: errors.New("cdp connection closed")}
			delete(c.pending, id)
		}
		c.pendingMu.Unlock()
	})
	return err
}

func clampFloat(v, minVal, maxVal float64) float64 {
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}
