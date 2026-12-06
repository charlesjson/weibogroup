package browserlogin

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestFindBrowserBinaryHonorsEnv(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "mock-chrome")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	got := findBrowserBinaryFor(
		"linux",
		func(k string) string {
			if k == "WEIBO_BROWSER_BIN" {
				return bin
			}
			return ""
		},
		os.Stat,
		func(string) (string, error) { return "/usr/bin/should-not-pick", nil },
	)
	if got != bin {
		t.Fatalf("got %q, want %q", got, bin)
	}
}

func TestCDPClientScreencastInputAndCookies(t *testing.T) {
	type recordedCall struct {
		ID     int64          `json:"id"`
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}

	var mu sync.Mutex
	var calls []recordedCall
	ackDone := make(chan int, 1)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()

		var writeMu sync.Mutex
		sendJSON := func(v any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = ws.WriteJSON(v)
		}

		for {
			var req recordedCall
			if err := ws.ReadJSON(&req); err != nil {
				return
			}
			mu.Lock()
			calls = append(calls, req)
			mu.Unlock()

			switch req.Method {
			case "Page.startScreencast":
				sendJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				sendJSON(map[string]any{
					"method": "Page.screencastFrame",
					"params": map[string]any{
						"data":      "ZmFrZS1qcGVn",
						"sessionId": 42,
						"metadata": map[string]any{
							"deviceWidth":  960,
							"deviceHeight": 720,
						},
					},
				})
			case "Page.screencastFrameAck":
				sendJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				if sid, ok := req.Params["sessionId"].(float64); ok {
					select {
					case ackDone <- int(sid):
					default:
					}
				}
			case "Network.getAllCookies":
				sendJSON(map[string]any{
					"id": req.ID,
					"result": map[string]any{
						"cookies": []map[string]any{
							{
								"name":     "SUB",
								"value":    "test-sub",
								"domain":   ".weibo.com",
								"path":     "/",
								"expires":  -1,
								"session":  true,
								"httpOnly": true,
								"secure":   true,
								"sameSite": "None",
							},
							{
								"name":   "OTHER",
								"value":  "skip-me",
								"domain": ".example.com",
								"path":   "/",
							},
						},
					},
				})
			default:
				sendJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	frames := make(chan Frame, 2)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cdp, err := DialPage(ctx, wsURL, 960, 720, func(f Frame) {
		frames <- f
	})
	if err != nil {
		t.Fatalf("DialPage failed: %v", err)
	}
	defer cdp.Close()

	select {
	case f := <-frames:
		if f.Data != "ZmFrZS1qcGVn" || f.Width != 960 || f.Height != 720 || f.SessionID != 42 {
			t.Fatalf("unexpected frame: %+v", f)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for screencast frame")
	}

	select {
	case sid := <-ackDone:
		if sid != 42 {
			t.Fatalf("unexpected ack sessionId: %d", sid)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for screencastFrameAck")
	}

	if err := cdp.Navigate(ctx, DefaultSignInURL); err != nil {
		t.Fatalf("Navigate: %v", err)
	}
	if err := cdp.Reload(ctx); err != nil {
		t.Fatalf("Reload: %v", err)
	}
	if err := cdp.DispatchMouse(ctx, MouseInput{Action: "down", X: 1200, Y: -10}); err != nil {
		t.Fatalf("DispatchMouse: %v", err)
	}
	if err := cdp.DispatchWheel(ctx, WheelInput{X: 100, Y: 200, DeltaY: 120}); err != nil {
		t.Fatalf("DispatchWheel: %v", err)
	}
	if err := cdp.DispatchKey(ctx, KeyInput{Action: "down", Key: "Enter", Code: "Enter", KeyCode: 13}); err != nil {
		t.Fatalf("DispatchKey: %v", err)
	}
	if err := cdp.InsertText(ctx, "13800138000"); err != nil {
		t.Fatalf("InsertText: %v", err)
	}

	cookies, err := cdp.GetWeiboCookies(ctx)
	if err != nil {
		t.Fatalf("GetWeiboCookies: %v", err)
	}
	if len(cookies) != 1 || cookies[0].Name != "SUB" || cookies[0].Domain != ".weibo.com" {
		t.Fatalf("unexpected filtered cookies: %+v", cookies)
	}

	var methods []string
	var foundClampedMouse, foundWheel bool
	mu.Lock()
	for _, c := range calls {
		methods = append(methods, c.Method)
		if c.Method == "Input.dispatchMouseEvent" && c.Params["type"] == "mousePressed" {
			if c.Params["x"] == float64(960) && c.Params["y"] == float64(0) && c.Params["button"] == "left" {
				foundClampedMouse = true
			}
		}
		if c.Method == "Input.dispatchMouseEvent" && c.Params["type"] == "mouseWheel" {
			foundWheel = true
		}
	}
	mu.Unlock()

	if !foundClampedMouse || !foundWheel {
		t.Fatalf("expected mousePressed and mouseWheel calls (mouse=%v wheel=%v)", foundClampedMouse, foundWheel)
	}
	for _, want := range []string{
		"Page.enable",
		"Network.enable",
		"Emulation.setDeviceMetricsOverride",
		"Network.setUserAgentOverride",
		"Page.startScreencast",
		"Page.navigate",
		"Page.reload",
		"Input.dispatchKeyEvent",
		"Input.insertText",
	} {
		var seen bool
		for _, m := range methods {
			if m == want {
				seen = true
				break
			}
		}
		if !seen {
			t.Fatalf("missing CDP method %s in %v", want, methods)
		}
	}
}

func TestLiveBrowserLaunchAndScreencast(t *testing.T) {
	if os.Getenv("WEIBO_LIVE_BROWSER_TEST") != "1" {
		t.Skip("set WEIBO_LIVE_BROWSER_TEST=1 to run live headless browser screencast test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var frameCount atomic.Int64
	gotFrame := make(chan struct{}, 1)

	sess, err := Launch(ctx, LaunchOptions{
		Width:    DefaultWidth,
		Height:   DefaultHeight,
		StartURL: DefaultSignInURL,
		OnFrame: func(f Frame) {
			frameCount.Add(1)
			raw, err := base64.StdEncoding.DecodeString(f.Data)
			if err == nil && len(raw) > 5000 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff {
				select {
				case gotFrame <- struct{}{}:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("Launch failed: %v", err)
	}
	defer sess.Close()

	select {
	case <-gotFrame:
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for JPEG frame (callbacks=%d)", frameCount.Load())
	}

	if err := sess.CDP().DispatchMouse(ctx, MouseInput{Action: "move", X: 480, Y: 360}); err != nil {
		t.Fatalf("DispatchMouse: %v", err)
	}
	if err := sess.CDP().Reload(ctx); err != nil {
		t.Fatalf("Reload: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)

	if _, err := sess.CDP().GetWeiboCookies(ctx); err != nil {
		t.Fatalf("GetWeiboCookies: %v", err)
	}
	if err := sess.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	t.Logf("live screencast verified: totalFrames=%d", frameCount.Load())
}
