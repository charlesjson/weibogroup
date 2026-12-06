package browserlogin

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultSignInURL = "https://passport.weibo.com/sso/signin"
	DefaultWidth     = 960
	DefaultHeight    = 720
)

// ErrBrowserUnavailable is returned when no Chromium or Edge binary can be located.
var ErrBrowserUnavailable = errors.New("no local Chromium or Edge browser binary found")

// LaunchOptions configures an ephemeral headless browser login session.
type LaunchOptions struct {
	Binary   string
	StartURL string
	Width    int
	Height   int
	OnFrame  func(Frame)
}

// Session owns an isolated ephemeral browser process and its DevTools client.
type Session struct {
	cmd       *exec.Cmd
	tempDir   string
	cdp       *CDPClient
	waitDone  chan struct{}
	closeOnce sync.Once
}

// CDP returns the active DevTools Protocol client for this session.
func (s *Session) CDP() *CDPClient { return s.cdp }

var devToolsListeningPattern = regexp.MustCompile(`DevTools listening on ws://127\.0\.0\.1:(\d+)/`)

// Launch starts an isolated headless Chromium/Edge process with a fresh temporary
// profile directory, connects over CDP, begins JPEG screencasting, and navigates
// to opts.StartURL (DefaultSignInURL when empty).
func Launch(ctx context.Context, opts LaunchOptions) (*Session, error) {
	binary := strings.TrimSpace(opts.Binary)
	if binary == "" {
		binary = FindBrowserBinary()
	}
	if binary == "" {
		return nil, ErrBrowserUnavailable
	}

	width := opts.Width
	if width <= 0 {
		width = DefaultWidth
	}
	height := opts.Height
	if height <= 0 {
		height = DefaultHeight
	}
	startURL := strings.TrimSpace(opts.StartURL)
	if startURL == "" {
		startURL = DefaultSignInURL
	}

	sessionRoot, err := os.MkdirTemp("", "weibogroup-login-*")
	if err != nil {
		return nil, fmt.Errorf("create browser profile dir: %w", err)
	}
	profileDir := filepath.Join(sessionRoot, "profile")
	tmpSubdir := filepath.Join(sessionRoot, "tmp")
	homeSubdir := filepath.Join(sessionRoot, "home")
	for _, d := range []string{profileDir, tmpSubdir, homeSubdir} {
		if mkErr := os.MkdirAll(d, 0o700); mkErr != nil {
			_ = os.RemoveAll(sessionRoot)
			return nil, fmt.Errorf("prepare browser dirs: %w", mkErr)
		}
	}

	args := []string{
		"--headless=new",
		"--remote-debugging-address=127.0.0.1",
		"--remote-debugging-port=0",
		"--user-data-dir=" + profileDir,
		fmt.Sprintf("--window-size=%d,%d", width, height),
		"--lang=zh-CN",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-networking",
		"--disable-sync",
		"--disable-extensions",
		"--disable-default-apps",
		"--mute-audio",
		"--disable-gpu",
		"--disable-dev-shm-usage",
	}
	if runtime.GOOS == "linux" {
		args = append(args, "--no-sandbox", "--disable-setuid-sandbox")
	}
	args = append(args, "about:blank")

	cmd := exec.Command(binary, args...)
	cmd.Env = isolatedBrowserEnv(os.Environ(), tmpSubdir, homeSubdir)
	configureProcAttr(cmd)
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = os.RemoveAll(sessionRoot)
		return nil, fmt.Errorf("attach stderr pipe: %w", err)
	}
	cmd.Stdout = io.Discard

	if err := cmd.Start(); err != nil {
		_ = os.RemoveAll(sessionRoot)
		return nil, fmt.Errorf("start browser %s: %w", binary, err)
	}

	waitDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(waitDone)
	}()

	cleanup := func() {
		killProcessTree(cmd)
		select {
		case <-waitDone:
		case <-time.After(3 * time.Second):
		}
		_ = os.RemoveAll(sessionRoot)
	}

	portCtx, cancelPort := context.WithTimeout(ctx, 15*time.Second)
	defer cancelPort()

	port, err := discoverDevToolsPort(portCtx, stderrPipe, profileDir, waitDone)
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("discover devtools port: %w", err)
	}

	pageWSURL, err := discoverPageTargetWSURL(portCtx, port)
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("discover devtools page target: %w", err)
	}

	cdp, err := DialPage(portCtx, pageWSURL, width, height, opts.OnFrame)
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("dial devtools page: %w", err)
	}

	if err := cdp.Navigate(ctx, startURL); err != nil {
		_ = cdp.Close()
		cleanup()
		return nil, fmt.Errorf("navigate to sign-in page: %w", err)
	}

	return &Session{
		cmd:      cmd,
		tempDir:  sessionRoot,
		cdp:      cdp,
		waitDone: waitDone,
	}, nil
}

func isolatedBrowserEnv(base []string, tmpSubdir, homeSubdir string) []string {
	overrides := map[string]string{
		"TMPDIR": tmpSubdir,
		"TEMP":   tmpSubdir,
		"TMP":    tmpSubdir,
	}
	if runtime.GOOS != "windows" {
		overrides["HOME"] = homeSubdir
		overrides["XDG_CONFIG_HOME"] = filepath.Join(homeSubdir, ".config")
		overrides["XDG_CACHE_HOME"] = filepath.Join(homeSubdir, ".cache")
	}
	env := make([]string, 0, len(base)+len(overrides))
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		keyCompare := k
		if runtime.GOOS == "windows" {
			keyCompare = strings.ToUpper(k)
		}
		if _, replaced := overrides[keyCompare]; replaced {
			continue
		}
		env = append(env, kv)
	}
	for k, v := range overrides {
		env = append(env, k+"="+v)
	}
	return env
}

// Close closes the CDP client, terminates the browser process tree, and deletes
// the ephemeral profile directory.
func (s *Session) Close() error {
	s.closeOnce.Do(func() {
		if s.cdp != nil {
			_ = s.cdp.Close()
		}
		killProcessTree(s.cmd)
		if s.waitDone != nil {
			select {
			case <-s.waitDone:
			case <-time.After(3 * time.Second):
			}
		}
		if s.tempDir != "" {
			_ = os.RemoveAll(s.tempDir)
		}
	})
	return nil
}

func discoverDevToolsPort(ctx context.Context, stderr io.Reader, tempDir string, waitDone <-chan struct{}) (int, error) {
	found := make(chan int, 1)

	go func() {
		scanner := bufio.NewScanner(stderr)
		for scanner.Scan() {
			line := scanner.Text()
			if m := devToolsListeningPattern.FindStringSubmatch(line); len(m) == 2 {
				if p, err := strconv.Atoi(m[1]); err == nil && p > 0 {
					select {
					case found <- p:
					default:
					}
					return
				}
			}
		}
	}()

	activePortPath := filepath.Join(tempDir, "DevToolsActivePort")
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()

	for {
		if data, err := os.ReadFile(activePortPath); err == nil {
			firstLine := strings.TrimSpace(strings.SplitN(string(data), "\n", 2)[0])
			if p, err := strconv.Atoi(firstLine); err == nil && p > 0 {
				return p, nil
			}
		}
		select {
		case p := <-found:
			return p, nil
		case <-waitDone:
			return 0, errors.New("browser exited before opening DevTools")
		case <-ctx.Done():
			return 0, ctx.Err()
		case <-ticker.C:
		}
	}
}

func discoverPageTargetWSURL(ctx context.Context, port int) (string, error) {
	client := &http.Client{Timeout: 2 * time.Second}
	listURL := fmt.Sprintf("http://127.0.0.1:%d/json/list", port)
	newURL := fmt.Sprintf("http://127.0.0.1:%d/json/new?about:blank", port)

	deadline := time.Now().Add(5 * time.Second)
	for {
		if ws := fetchPageWS(ctx, client, listURL); ws != "" {
			return ws, nil
		}
		if ws := createPageWS(ctx, client, newURL); ws != "" {
			return ws, nil
		}
		if time.Now().After(deadline) {
			return "", errors.New("no DevTools page target found")
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
}

type devToolsTarget struct {
	Type                 string `json:"type"`
	WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
}

func fetchPageWS(ctx context.Context, client *http.Client, rawURL string) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return ""
	}
	resp, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var targets []devToolsTarget
	if err := json.NewDecoder(resp.Body).Decode(&targets); err != nil {
		return ""
	}
	for _, t := range targets {
		if t.Type == "page" && t.WebSocketDebuggerURL != "" {
			return t.WebSocketDebuggerURL
		}
	}
	return ""
}

func createPageWS(ctx context.Context, client *http.Client, rawURL string) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, rawURL, nil)
	if err != nil {
		return ""
	}
	resp, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var t devToolsTarget
	if err := json.NewDecoder(resp.Body).Decode(&t); err != nil {
		return ""
	}
	return t.WebSocketDebuggerURL
}
